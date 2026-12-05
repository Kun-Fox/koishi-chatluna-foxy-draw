'use strict'

const { Schema, h } = require('koishi')
const { StructuredTool } = require('@langchain/core/tools')
const { z } = require('zod')
const { draw, listModels } = require('./draw')

const PLUGIN_NAME = 'chatluna-foxy-draw'
const DEFAULT_TOOL = 'foxy_draw'

/** 按会话统计调用次数，用于频率上限 */
class RateLimiter {
  constructor(limitPerHour) {
    this.limit = Number(limitPerHour) || 0
    this.hits = new Map()
  }

  /** 返回 true 表示放行 */
  take(key) {
    if (this.limit <= 0) return true
    const now = Date.now()
    const windowStart = now - 3600 * 1000
    const list = (this.hits.get(key) || []).filter((t) => t > windowStart)
    if (list.length >= this.limit) {
      this.hits.set(key, list)
      return false
    }
    list.push(now)
    this.hits.set(key, list)
    if (this.hits.size > 5000) this.hits.clear()
    return true
  }

  remaining(key) {
    if (this.limit <= 0) return -1
    const windowStart = Date.now() - 3600 * 1000
    const list = (this.hits.get(key) || []).filter((t) => t > windowStart)
    return Math.max(0, this.limit - list.length)
  }
}

const Config = Schema.intersect([
  Schema.object({
    protocol: Schema.union(['openai', 'sd'])
      .description('接口协议。`openai` 走 /images/generations；`sd` 走 Stable Diffusion WebUI 的 /sdapi/v1/txt2img。')
      .default('openai'),
    baseUrl: Schema.string()
      .description('接口地址。openai 填到 /v1 为止（例：https://api.openai.com/v1）；sd 填 WebUI 根地址（例：http://127.0.0.1:7860）。')
      .default(''),
    apiKey: Schema.string()
      .role('secret')
      .description('openai 协议的密钥；sd 一般留空。')
      .default(''),
    model: Schema.string()
      .description('模型名。openai 协议必填（例：gpt-image-2）；sd 协议忽略。')
      .default('gpt-image-2'),
    size: Schema.string()
      .description('出图尺寸，格式 宽x高。')
      .default('1024x1024'),
  }).description('接口'),
  Schema.object({
    negativePrompt: Schema.string()
      .description('sd 协议的反向提示词。')
      .default('lowres, bad anatomy, extra fingers, watermark, text'),
    steps: Schema.number()
      .min(1)
      .max(150)
      .description('sd 协议采样步数。')
      .default(28),
    cfgScale: Schema.number()
      .min(1)
      .max(30)
      .description('sd 协议 CFG。')
      .default(6),
    sampler: Schema.string()
      .description('sd 协议采样器。')
      .default('Euler a'),
  }).description('采样（仅 sd）'),
  Schema.object({
    limitPerHour: Schema.number()
      .min(0)
      .description('同一会话每小时最多画多少张。0 表示不限制。')
      .default(0),
    promptHint: Schema.string()
      .role('textarea')
      .description('让模型判断「何时该画图」的说明，会随工具描述一起交给模型。')
      .default('当对方明确要你画一张图、或你想用自己的画回应时调用。描述要具体：主体、动作、场景、风格。'),
  }).description('行为'),
  Schema.object({
    enableCommand: Schema.boolean()
      .description('注册 draw.foxy 指令，方便手动试跑接口是否配置正确。')
      .default(true),
    adminUserIds: Schema.array(Schema.string())
      .role('table')
      .description('允许使用指令的用户 ID；留空则不限制。')
      .default([]),
  }).description('指令'),
])

function pickSize(config) {
  return config.size || '1024x1024'
}

function apply(ctx, config) {
  const logger = ctx.logger(PLUGIN_NAME)
  const limiter = new RateLimiter(config.limitPerHour)
  const admins = new Set((config.adminUserIds || []).map(String))

  async function render(prompt, session) {
    const key = String(session?.channelId || session?.userId || 'global')
    if (!limiter.take(key)) {
      const left = limiter.remaining(key)
      return { ok: false, message: `这个会话这一小时已经画满 ${config.limitPerHour} 张了，${left} 张额度。` }
    }
    const startedAt = Date.now()
    const result = await draw(config, { prompt, negative: config.negativePrompt, size: pickSize(config) })
    logger.info('出图完成 %dms  %s', Date.now() - startedAt, prompt.slice(0, 40))
    return { ok: true, result }
  }

  // 暴露给同实例内的其它插件（foxy-daily 的配图会用它）
  ctx.set('foxyDraw', {
    get available() {
      return Boolean(config.baseUrl)
    },
    draw: (request) => draw(config, request),
    listModels: () => listModels(config),
  })

  if (config.enableCommand) {
    ctx.command('draw.foxy <prompt:text>', '让 Foxy 画一张图')
      .action(async ({ session }, prompt) => {
        const text = String(prompt || '').trim()
        if (!text) return '要给一个描述，比如：draw.foxy 一只在雨里等车的狐耳少女'
        if (admins.size > 0 && !admins.has(String(session.userId))) return '只有管理员可以用这个指令。'
        if (!config.baseUrl) return '还没配置接口地址，先去插件设置里填 baseUrl。'
        try {
          const out = await render(text, session)
          if (!out.ok) return out.message
          return h.image(Buffer.from(out.result.base64, 'base64'), out.result.mime)
        } catch (error) {
          logger.warn('出图失败：%s', error?.message || error)
          return `出图失败：${error?.message || error}`
        }
      })

    ctx.command('draw.models', '列出当前接口可用的模型')
      .action(async () => {
        const models = await listModels(config)
        if (models.length === 0) return '没读到模型列表，检查 baseUrl 与密钥。'
        return models.slice(0, 40).join('\n')
      })
  }

  ctx.on('ready', () => {
    if (!config.baseUrl) {
      logger.warn('baseUrl 还是空的，画图功能不可用')
      return
    }
    logger.info('绘图后端 %s  %s', config.protocol, config.baseUrl)
    if (config.protocol === 'openai' && !config.apiKey) logger.warn('openai 协议没填 apiKey')
  })

  ctx.inject(['chatluna'], (ctx) => {
    const platform = ctx.chatluna?.platform
    if (!platform?.registerTool) {
      logger.warn('ChatLuna platform.registerTool 不可用，画图不接模型')
      return
    }
    const ToolClass = createDrawTool(config, logger, limiter)
    try {
      const dispose = platform.registerTool(DEFAULT_TOOL, {
        selector: () => true,
        authorization: (session) => !!session,
        description: config.promptHint || '画一张图并发给当前会话。',
        createTool: () => new ToolClass(),
        meta: {
          source: 'extension',
          group: 'foxy',
          tags: ['draw', 'image', 'foxy', 'picture'],
          defaultAvailability: { enabled: true, main: true, chatluna: true, characterScope: 'all' },
        },
      })
      if (typeof dispose === 'function') {
        if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
        else ctx.on('dispose', dispose)
      }
      logger.info('registered tool %s', DEFAULT_TOOL)
    } catch (error) {
      logger.error('register tool failed: %s', error?.message || error)
    }
  })
}

function sessionOf(runnable, manager) {
  return (
    manager?.configurable?.session ||
    runnable?.configurable?.session ||
    manager?.metadata?.session ||
    null
  )
}

function createDrawTool(config, logger, limiter) {
  return class FoxyDrawTool extends StructuredTool {
    constructor() {
      super()
      this.name = DEFAULT_TOOL
      this.description =
        config.promptHint ||
        '画一张图并发给当前会话。只有对方明确要图、或你主动想用画表达时才调用；普通聊天不要调用。一次回复最多调用一次。'
      this.schema = z.object({
        prompt: z
          .string()
          .min(1)
          .max(600)
          .describe('画面描述：主体、动作、场景、构图、风格。用英文写通常更准。'),
        size: z
          .string()
          .optional()
          .describe('可选尺寸，格式 宽x高，例如 1024x1536；不填用插件配置里的尺寸。'),
      })
    }

    async _call(input, manager, runnable) {
      const session = sessionOf(runnable, manager)
      if (!session || typeof session.send !== 'function') return '画图失败：当前会话不可用'
      if (!config.baseUrl) return '画图失败：插件还没配置接口地址'
      const key = String(session.channelId || session.userId || 'global')
      if (!limiter.take(key)) return '画图失败：这个会话的额度已经用完了'

      try {
        const result = await draw(config, {
          prompt: input.prompt,
          negative: config.negativePrompt,
          size: input.size || pickSize(config),
        })
        await session.send(h.image(Buffer.from(result.base64, 'base64'), result.mime))
        return '图已经画好并发给对面了，不必再复述提示词。'
      } catch (error) {
        logger.warn('tool draw failed: %s', error?.message || error)
        return `画图失败：${error?.message || error}`
      }
    }
  }
}

module.exports = { name: PLUGIN_NAME, Config, apply, RateLimiter, createDrawTool }
