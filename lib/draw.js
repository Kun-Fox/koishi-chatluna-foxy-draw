'use strict'

/** 出图协议层：openai 兼容与 Stable Diffusion WebUI 两套 */

const IMAGE_MODEL_PATTERN =
  /image|dall|flux|sdxl|stable-?diffusion|imagen|seedream|seededit|seedance|qwen-?image|kolors|grok.*image|wanx|jimeng|doubao|playground-v|ideogram|recraft|kandinsky|pixart|kolors/i

function trimBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '')
}

/** 解析 "宽x高"，非法或为空时回落到 fallback */
function parseSize(size, fallback) {
  const pick = (value) => {
    const match = String(value || '')
      .trim()
      .toLowerCase()
      .match(/^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/)
    if (!match) return null
    const width = Number(match[1])
    const height = Number(match[2])
    if (!width || !height) return null
    return [width, height]
  }
  return pick(size) || pick(fallback) || [1024, 1024]
}

function buildOpenAIBody(config, request) {
  const [width, height] = parseSize(request.size, config.size)
  return {
    model: config.model,
    prompt: request.prompt,
    n: 1,
    size: `${width}x${height}`,
  }
}

function buildSDBody(config, request) {
  const [width, height] = parseSize(request.size, config.size)
  return {
    prompt: request.prompt,
    negative_prompt: request.negative || '',
    width,
    height,
    steps: Number(config.steps) || 28,
    cfg_scale: Number(config.cfgScale) || 6,
    sampler_name: config.sampler || 'Euler a',
  }
}

function filterImageModels(names) {
  return (names || []).filter((name) => IMAGE_MODEL_PATTERN.test(String(name)))
}

function withSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms)
  }
  return undefined
}

async function readBody(response) {
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text }
  }
}

async function downloadAsBase64(url) {
  const response = await fetch(url, { signal: withSignal(120000) })
  if (!response.ok) throw new Error(`下载图片失败 HTTP ${response.status}`)
  const buffer = Buffer.from(await response.arrayBuffer())
  return { base64: buffer.toString('base64'), mime: response.headers.get('content-type') || 'image/png' }
}

/** 调接口出图，返回 { base64, mime } */
async function draw(config, request) {
  const base = trimBase(config.baseUrl)
  if (!base) throw new Error('没有配置接口地址')
  if (!request.prompt) throw new Error('缺少画面描述')
  const protocol = String(config.protocol || 'openai').toLowerCase()

  if (protocol === 'sd') {
    const response = await fetch(`${base}/sdapi/v1/txt2img`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildSDBody(config, request)),
      signal: withSignal(180000),
    })
    const data = await readBody(response)
    if (!response.ok) throw new Error(`sd 出图失败 HTTP ${response.status} ${JSON.stringify(data).slice(0, 200)}`)
    const images = data.images || []
    if (images.length === 0) throw new Error('sd 没有返回图片')
    return { base64: images[0], mime: 'image/png' }
  }

  const headers = { 'content-type': 'application/json' }
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`
  const response = await fetch(`${base}/images/generations`, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildOpenAIBody(config, request)),
    signal: withSignal(180000),
  })
  const data = await readBody(response)
  if (!response.ok) throw new Error(`接口出图失败 HTTP ${response.status} ${JSON.stringify(data).slice(0, 200)}`)
  const first = (data.data || [])[0]
  if (!first) throw new Error('接口没有返回图片')
  if (first.b64_json) return { base64: first.b64_json, mime: 'image/png' }
  if (first.url) return downloadAsBase64(first.url)
  throw new Error('接口返回既没有 b64_json 也没有 url')
}

/** 读接口模型列表（失败抛错，由调用方决定怎么提示） */
async function listModels(config) {
  const base = trimBase(config.baseUrl)
  if (!base) throw new Error('没有配置接口地址')
  const protocol = String(config.protocol || 'openai').toLowerCase()

  if (protocol === 'sd') {
    const response = await fetch(`${base}/sdapi/v1/sd-models`, { signal: withSignal(30000) })
    const data = await readBody(response)
    if (!response.ok) throw new Error(`读 sd 模型失败 HTTP ${response.status}`)
    return (data || []).map((item) => item.title || item.model_name).filter(Boolean)
  }

  const headers = {}
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`
  const response = await fetch(`${base}/models`, { headers, signal: withSignal(30000) })
  const data = await readBody(response)
  if (!response.ok) throw new Error(`读模型失败 HTTP ${response.status}`)
  const names = (data.data || []).map((item) => item.id).filter(Boolean)
  const images = filterImageModels(names)
  return images.length > 0 ? images : names
}

module.exports = {
  draw,
  listModels,
  parseSize,
  buildOpenAIBody,
  buildSDBody,
  filterImageModels,
  trimBase,
}
