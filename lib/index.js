'use strict'

const { createHash } = require('node:crypto')
const { Schema, h } = require('koishi')
const { StructuredTool } = require('@langchain/core/tools')
const { z } = require('zod')
const { createScenes, GUIDE } = require('./chat-scene')
const { checkCodex } = require('./codex')
const { createChatGuard, HINT, SKIP } = require('./chat-guard')
const { draw, listModels, listReferences, pickReference } = require('./draw')

const PLUGIN_NAME = 'chatluna-foxy-draw'
const DEFAULT_TOOL = 'foxy_draw'
const REF_CACHE_MS = 60000

const DEFAULT_STYLES = {
  drawing: '插画风格，干净的线条与上色，动画设定集的质感。',
  photo: '照片风格，真实光线与浅景深，像随手拍下的日常照片。',
  note: '手写便条的质感，纸张纹理与自然的笔触，允许少量手写文字。',
}

// 同会话同提示词的防重窗口：模型偶尔会连调两次工具，第二次直接拦掉
const DUPLICATE_WINDOW = 20000

const BAN_TEXT_RULE = '画面中不要出现任何文字、字母、水印、签名、logo。'
/** 有参考图时追加：人物长相交给参考图，避免文字描述把角色改掉 */
const REFERENCE_LOCK =
  'The people in the picture must be exactly the people in the reference images — same gender, same face, same hairstyle, same outfit. Do not replace, add, or restyle anyone.'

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
    protocol: Schema.union(['openai', 'sd', 'codex'])
      .description('openai 使用兼容接口，sd 使用 Stable Diffusion WebUI，codex 调用本机 Codex CLI 并消耗 ChatGPT 账户的 Codex 额度。')
      .default('openai'),
    baseUrl: Schema.string()
      .description('接口地址。openai 填到 /v1 为止（例：https://api.openai.com/v1）；sd 填 WebUI 根地址（例：http://127.0.0.1:7860）。')
      .default(''),
    apiKey: Schema.string()
      .role('secret')
      .description('openai 协议的密钥；sd 一般留空。')
      .default(''),
    model: Schema.string()
      .description('模型名。openai 协议必填（例：gpt-image-2）；sd 和 codex 忽略。')
      .default('gpt-image-2'),
    size: Schema.string()
      .description('出图尺寸，格式 宽x高。Codex 会尽量遵循，实际像素可能不同。')
      .default('1024x1024'),
  }).description('接口'),
  Schema.object({
    codexPath: Schema.string().default('')
      .description('留空时每次自动查找桌面版和 PATH，结果见启动日志，配置框保持空白。也可填写 codex.exe 或 codex 的绝对路径。'),
    codexHome: Schema.string().default('')
      .description('Codex 用户目录的绝对路径，通常包含 generated_images。留空使用当前系统账户的 Codex 目录。'),
    codexProxy: Schema.string().default('')
      .description('仅用于 Codex 子进程的本地 HTTP 代理，例如 http://127.0.0.1:8080。留空沿用环境变量。'),
    codexTimeout: Schema.number().min(30).max(900).step(1).default(300)
      .description('单次 Codex 生图的超时秒数。每次只运行一个任务，失败不转发给其他后端。'),
  }).description('本机 Codex（仅 codex）'),
  Schema.object({
    codexChatMode: Schema.union([
      Schema.const('admins').description('仅管理员'),
      Schema.const('guarded').description('自主绘图，普通用户需审核并限额'),
    ]).description('Codex 聊天绘图权限。手动绘图指令仍限管理员，Daily 独立运行。').default('admins'),
    codexGuardModel: Schema.dynamic('model').default('')
      .description('审核普通用户绘图意图的 ChatLuna 文本模型。留空跟随默认模型。审核失败时只回复文字。'),
    codexUserHourly: Schema.number().min(1).max(100).step(1).default(2)
      .description('每位普通用户在最近 1 小时内最多提交几次绘图，跨群和私聊合并。'),
    codexSharedDaily: Schema.number().min(1).max(1000).step(1).default(6)
      .description('所有普通用户在最近 24 小时内合计最多提交几次绘图，不含管理员和 Daily。'),
  }).description('Codex 聊天绘图保护'),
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
    enableReference: Schema.boolean()
      .description('开启后把参考图目录暴露给模型，模型可以按文件名挑一张作为参考。')
      .default(true),
    referenceDir: Schema.string()
      .description('参考图目录的绝对路径，例如 F:\\kunfox\\Foxy\\参考图。只认 png/jpg/jpeg/webp。')
      .default(''),
    autoFoxyReference: Schema.boolean().default(true)
      .description('聊天和指令画 Foxy 本人时，自动补选参考目录中的 foxy立绘.png。不会自动选择其他人的照片。'),
    enableSceneContext: Schema.boolean().default(true)
      .description('允许聊天模型传入画面摘要，明确续画时沿用本人在本会话最近 15 分钟的画面描述。'),
    referenceHint: Schema.string()
      .role('textarea')
      .description('告诉模型什么时候该用参考图的说明，会拼进工具描述。')
      .default(
        '如果这张图需要保持某个固定形象（比如你自己的样子、对方的样子、某件固定的物品），就从参考图列表里挑最接近的文件名作为参考；不需要参考时留空。',
      ),
    img2imgStrength: Schema.number()
      .min(0.1)
      .max(1)
      .description('sd 协议参考图的重绘幅度，越小越贴近参考图。')
      .default(0.55),
    maxReferences: Schema.number()
      .min(1)
      .max(10)
      .step(1)
      .description('一次最多允许几张参考图。给上限，具体用几张由模型决定。')
      .default(3),
  }).description('参考图'),
  Schema.object({
    enableStyleKinds: Schema.boolean()
      .description('开启后模型可以自己选「插画 / 照片 / 便条」三种呈现方式。')
      .default(true),
    drawingStyle: Schema.string()
      .description('「插画」用的风格提示词。')
      .default(DEFAULT_STYLES.drawing),
    photoStyle: Schema.string()
      .description('「照片」用的风格提示词。')
      .default(DEFAULT_STYLES.photo),
    noteStyle: Schema.string()
      .description('「便条」用的风格提示词。便条不套用「禁止出现文字」。')
      .default(DEFAULT_STYLES.note),
    banText: Schema.boolean()
      .description('给插画与照片追加一条「画面中不要出现任何文字、水印」。便条不受影响。')
      .default(true),
  }).description('风格'),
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
      .description('手动绘图管理员 ID。名单内用户免 Codex 聊天审核与普通用户限额。Codex 模式下留空将禁止手动绘图，其他协议留空不限制。')
      .default([]),
  }).description('指令'),
])

function configured(config) {
  return config.protocol === 'codex' || Boolean(config.baseUrl)
}

function isAdmin(config, session) {
  return !!session?.userId && (config.adminUserIds || []).some(id => String(id) === String(session.userId))
}

function guarded(config) {
  return config.protocol === 'codex' && config.codexChatMode === 'guarded'
}

function mayDraw(config, session) {
  return config.protocol !== 'codex' || isAdmin(config, session) || (guarded(config) && !!session?.userId)
}

function pickSize(config) {
  return config.size || '1024x1024'
}

function styleFor(config, kind) {
  if (config.enableStyleKinds === false) return ''
  if (kind === 'note') return String(config.noteStyle || DEFAULT_STYLES.note)
  if (kind === 'photo') return String(config.photoStyle || DEFAULT_STYLES.photo)
  if (kind === 'drawing') return String(config.drawingStyle || DEFAULT_STYLES.drawing)
  return ''
}

/** 把主体的描述、风格词、禁文字规则拼成最终提示词 */
function composePrompt(config, request) {
  const base = String(request.prompt || '').trim()
  const kind = request.kind || (config.enableStyleKinds === false ? '' : 'drawing')
  const hasReference = Array.isArray(request.references) && request.references.length > 0
  const parts = [base]
  // 有参考图时把人物特征交给图，文字只负责场景与动作
  if (hasReference) parts.push(REFERENCE_LOCK)
  const style = styleFor(config, kind)
  if (style) parts.push(style)
  if (config.banText !== false && kind !== 'note') parts.push(BAN_TEXT_RULE)
  return parts.filter(Boolean).join(' ')
}

function apply(ctx, config) {
  const logger = ctx.logger(PLUGIN_NAME)
  const limiter = new RateLimiter(config.limitPerHour)
  const controller = new AbortController()
  const hasAdmins = !!config.adminUserIds?.length

  let refCache = { dir: '', at: 0, list: [] }

  /** 参考图列表按 60 秒缓存，目录变了立刻失效 */
  function references() {
    if (config.enableReference === false) return []
    const dir = String(config.referenceDir || '').trim()
    const now = Date.now()
    if (refCache.dir === dir && now - refCache.at < REF_CACHE_MS) return refCache.list
    refCache = { dir, at: now, list: listReferences(dir, 50) }
    return refCache.list
  }

  function readReference(name) {
    if (config.enableReference === false) return null
    return pickReference(config.referenceDir, name)
  }

  /** 按文件名取多张参考图；顺序保留、去重，最多 maxReferences 张 */
  function readReferences(names) {
    const limit = Math.max(1, Number(config.maxReferences) || 1)
    const list = (Array.isArray(names) ? names : [names]).map((item) => String(item || '').trim()).filter(Boolean)
    const seen = new Set()
    const picked = []
    for (const name of list) {
      if (picked.length >= limit) break
      const hit = readReference(name)
      if (!hit) continue
      if (seen.has(hit.name)) continue
      seen.add(hit.name)
      picked.push(hit)
    }
    if (list.length > 0 && picked.length === 0) {
      logger.warn('请求的 %d 张参考图均未读取到，请检查文件名和目录权限。', list.length)
    }
    return picked
  }

  const scenes = createScenes(config, references, readReferences)
  ctx.on('dispose', () => { controller.abort(); scenes.dispose() })

  async function render(request, session) {
    const key = String(session?.channelId || session?.userId || 'global')
    if (!limiter.take(key)) {
      const left = limiter.remaining(key)
      return { ok: false, message: `这个会话这一小时已经画满 ${config.limitPerHour} 张了，${left} 张额度。` }
    }
    const scene = scenes.prepare(request, session)
    const { references } = scene
    const prompt = composePrompt(config, { ...request, prompt: scene.prompt, references })
    const startedAt = Date.now()
    const result = await draw(config, {
      prompt,
      negative: config.negativePrompt,
      size: request.size || pickSize(config),
      references,
      strength: config.img2imgStrength,
      signal: controller.signal,
    })
    logger.info('指令出图完成 %dms %s', Date.now() - startedAt, scenes.finish(scene, result))
    return { ok: true, result, prompt, references }
  }

  // 暴露给同实例内的其它插件（foxy-daily 的配图会用它）
  ctx.set('foxyDraw', {
    get available() {
      return configured(config)
    },
    get referenceEnabled() {
      return config.enableReference !== false
    },
    references: () => references().map((item) => item.name),
    draw: async (request) => {
      const references = readReferences(request.references || request.reference)
      const prompt = composePrompt(config, { ...request, references })
      const startedAt = Date.now()
      const result = await draw(config, {
        prompt,
        negative: config.negativePrompt,
        size: request.size || pickSize(config),
        references,
        strength: config.img2imgStrength,
        signal: controller.signal,
      })
      // 供其它插件（如 foxy-daily 的配图）排查参考图到底有没有生效
      logger.info(
        '外部调用出图 %dms 参考图=%s 回退=%s %s',
        Date.now() - startedAt,
        references.length > 0 ? references.map((item) => item.name).join('、') : '无',
        result.fellBack ? '是' : '否',
        prompt.slice(0, 40),
      )
      return Object.assign(result, {
        prompt,
        referenceName: references.length > 0 ? references.map((item) => item.name).join('、') : '',
      })
    },
    listModels: () => listModels(config),
  })

  if (config.enableCommand) {
    ctx.command('draw.foxy <prompt:text>', '让 Foxy 画一张图')
      .action(async ({ session }, prompt) => {
        const text = String(prompt || '').trim()
        if (!text) return '要给一个描述，比如：draw.foxy 一只在雨里等车的狐耳少女'
        if ((config.protocol === 'codex' || hasAdmins) && !isAdmin(config, session)) return '只有管理员可以用这个指令。'
        if (!configured(config)) return '还没配置接口地址，先去插件设置里填 baseUrl。'
        try {
          const out = await render({ prompt: text }, session)
          if (!out.ok) return out.message
          return h.image(Buffer.from(out.result.base64, 'base64'), out.result.mime)
        } catch (error) {
          logger.warn('出图失败：%s', error?.message || error)
          return `出图失败：${error?.message || error}`
        }
      })

    ctx.command('draw.last', '查看本会话中自己上一次绘图的参考图和场景信息')
      .action(({ session }) => scenes.last(session))

    ctx.command('draw.models', '列出当前接口可用的模型')
      .action(async () => {
        const models = await listModels(config)
        if (models.length === 0) return '没读到模型列表，检查 baseUrl 与密钥。'
        return models.slice(0, 40).join('\n')
      })

    ctx.command('draw.refs', '列出参考图目录里的图片')
      .action(async () => {
        if (config.enableReference === false) return '参考图功能没开，先去插件设置里打开。'
        const list = references()
        if (list.length === 0) return `目录里没有图片：${config.referenceDir || '(未填)'}`
        return list.map((item) => item.name).join('\n')
      })
  }

  ctx.on('ready', () => {
    if (config.protocol === 'codex') {
      const files = references()
      logger.info('绘图参考库：列出 %d 张，Foxy 立绘%s', files.length, files.some(item => /^foxy立绘\.png$/iu.test(item.name)) ? '已找到' : '未找到')
      checkCodex(config, controller.signal).then(source => {
        logger.info('Codex 自检通过，%s，ChatGPT 已登录（插件 %s）', source, require('../package.json').version)
      }).catch(error => {
        if (!controller.signal.aborted) logger.warn('Codex 自检失败：%s', error.message)
      })
      if (guarded(config)) {
        logger.info('Codex 自主绘图已启用，审核模型 %s，每人 %d 次/小时，共享 %d 次/24 小时',
          config.codexGuardModel || 'ChatLuna 默认模型', config.codexUserHourly, config.codexSharedDaily)
      } else if (!hasAdmins) logger.warn('未设置 adminUserIds，Codex 仅允许实例内插件调用')
    } else {
      if (!config.baseUrl) {
        logger.warn('baseUrl 还是空的，画图功能不可用')
        return
      }
      logger.info('绘图后端 %s  %s', config.protocol, config.baseUrl)
    }
    if (config.protocol === 'openai' && !config.apiKey) logger.warn('openai 协议没填 apiKey')
    if (config.enableReference !== false && !String(config.referenceDir || '').trim()) {
      logger.warn('开了参考图但没填 referenceDir')
    }
  })

  ctx.inject(['chatluna'], (ctx) => {
    const platform = ctx.chatluna?.platform
    if (!platform?.registerTool) {
      logger.warn('ChatLuna platform.registerTool 不可用，画图不接模型')
      return
    }
    if (ctx.schema && ctx.effect) {
      try {
        require('koishi-plugin-chatluna/utils/schema').modelSchema(ctx)
      } catch {
        logger.warn('无法注册 ChatLuna 模型下拉列表')
      }
    }
    const guard = guarded(config) ? createChatGuard(ctx, config, logger, controller.signal) : null
    const ToolClass = createDrawTool(config, logger, limiter, {
      references, readReference, readReferences, guard, scenes, signal: controller.signal,
    })
    try {
      const dispose = platform.registerTool(DEFAULT_TOOL, {
        selector: () => true,
        authorization: (session) => !!session && mayDraw(config, session),
        description: [config.promptHint || '画一张图并发给当前会话。', guard && HINT, GUIDE].filter(Boolean).join(' '),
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

function createDrawTool(config, logger, limiter, deps) {
  const recentDraws = new Map()
  return class FoxyDrawTool extends StructuredTool {
    constructor() {
      super()
      this.name = DEFAULT_TOOL
      const names = (deps?.references?.() || []).map((item) => item.name)
      const maxRefs = Math.max(1, Number(config.maxReferences) || 1)
      const refHint =
        config.enableReference === false
          ? ''
          : names.length > 0
            ? `参考图可选文件名：${names.join('、')}。一次最多 ${maxRefs} 张，用几张由你决定。` +
              `对方要求画他自己、画你和他（或加上别人）的合影、或画面里会出现你们本人时，先从上面挑对应的参考图，不要只凭文字想象长相。` +
              `用了参考图时，prompt 只写场景、动作、构图、光线，不要写人物长相、性别、发型、服装，这些由参考图决定；references 留空时才允许写外貌描述。` +
              `${config.referenceHint || ''}`
            : '参考图目录里暂时没有图片，references 留空。'
      this.description = [
        config.promptHint ||
          '画一张图并发给当前会话。只有对方明确要图、或你主动想用画表达时才调用；普通聊天不要调用。一次回复最多调用一次。',
        guarded(config) ? HINT : '',
        GUIDE,
        config.enableStyleKinds === false
          ? ''
          : 'kind 决定呈现方式：drawing=插画、photo=照片、note=手写便条；拿不准就 drawing。',
        refHint,
      ]
        .filter(Boolean)
        .join(' ')
      this.schema = z.object({
        subject: z.enum(['foxy', 'other']).optional().describe('画面包含你自己选 foxy，只画他人、静物或风景选 other。'),
        noReference: z.boolean().optional().describe('对方要求纯文字生成、不要参考图时为 true。'),
        sceneContext: z.string().max(300).optional().describe('从当前对话提炼的相关视觉细节，如地点、手上的物品和刚约定的动作。只写画面信息，禁止复制原话和隐私。'),
        continuePrevious: z.boolean().optional().describe('对方要求修改或延续本会话上一幅时为 true。新题材用 false。'),
        prompt: z
          .string()
          .min(1)
          .max(600)
          .describe('画面描述：主体、动作、场景、构图、风格。用英文写通常更准。'),
        kind: z
          .enum(['drawing', 'photo', 'note'])
          .optional()
          .describe(
            config.enableStyleKinds === false
              ? '未启用呈现方式，填了会被忽略。'
              : '呈现方式：drawing 插画、photo 照片、note 手写便条。不填按插画处理。',
          ),
        references: z
          .array(z.string())
          .optional()
          .describe(
            config.enableReference === false
              ? '未启用参考图，留空即可。'
              : `参考图文件名数组，必须来自上面列出的可选文件名；最多 ${Math.max(1, Number(config.maxReferences) || 1)} 张，用几张由你决定；不需要参考就留空。`,
          ),
        reference: z
          .string()
          .optional()
          .describe(
            config.enableReference === false
              ? '未启用参考图，留空即可。'
              : '单张参考图文件名（旧字段，等价于 references 只有一项）。',
          ),
        size: z
          .string()
          .optional()
          .describe('可选尺寸，格式 宽x高，例如 1024x1536；不填用插件配置里的尺寸。'),
      })
    }

    async _call(input, manager, runnable) {
      const session = sessionOf(runnable, manager)
      if (!session || typeof session.send !== 'function') return '画图失败：当前会话不可用'
      if (!mayDraw(config, session)) return '画图失败：仅允许已授权用户调用本机 Codex'
      if (!configured(config)) return '画图失败：插件还没配置接口地址'
      const key = String(session.channelId || session.userId || 'global')
      try {
        const scene = deps.scenes.prepare(input, session)
        const { references } = scene
        const prompt = composePrompt(config, { ...input, prompt: scene.prompt, references })
        const signature = createHash('sha256').update(JSON.stringify([scene.key || key, prompt, references.map(r => r.name)])).digest('hex')
        for (const [digest, time] of recentDraws) if (Date.now() - time >= DUPLICATE_WINDOW) recentDraws.delete(digest)
        const last = recentDraws.get(signature)
        if (last && Date.now() - last < DUPLICATE_WINDOW) {
          return '刚刚已经画过同一张图并发给对方了，这次不用再画。'
        }
        const needsReview = guarded(config) && !isAdmin(config, session)
        let beforeGenerate
        if (needsReview) {
          if (limiter.remaining(key) === 0) return SKIP
          beforeGenerate = await deps.guard?.(session, { ...input, prompt: scene.prompt })
          if (!beforeGenerate) return SKIP
        }
        if (!limiter.take(key)) return '画图失败：这个会话的额度已经用完了'
        const result = await draw(config, {
          beforeGenerate,
          prompt,
          negative: config.negativePrompt,
          size: needsReview ? pickSize(config) : input.size || pickSize(config),
          references,
          strength: config.img2imgStrength,
          signal: deps.signal,
        })
        recentDraws.set(signature, Date.now())
        await session.send(h.image(Buffer.from(result.base64, 'base64'), result.mime))
        const report = deps.scenes.finish(scene, result)
        logger.info('聊天出图完成 %s', report)
        return '图已经画好并发给对面了（' + report + '）。对方询问时可以说明这些信息，不必复述提示词。'
      } catch (error) {
        if (error?.message === SKIP) return SKIP
        logger.warn('tool draw failed: %s', error?.message || error)
        return `画图失败：${error?.message || error}`
      }
    }
  }
}

module.exports = {
  name: PLUGIN_NAME,
  Config,
  apply,
  RateLimiter,
  createDrawTool,
  composePrompt,
  styleFor,
  DEFAULT_STYLES,
  BAN_TEXT_RULE,
}
