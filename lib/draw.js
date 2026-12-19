'use strict'

/** 出图协议层：OpenAI 兼容、Stable Diffusion WebUI 和本机 Codex，支持带参考图 */

const fs = require('node:fs')
const path = require('node:path')
const { drawCodex } = require('./codex')

const IMAGE_MODEL_PATTERN =
  /image|dall|flux|sdxl|stable-?diffusion|imagen|seedream|seededit|seedance|qwen-?image|kolors|grok.*image|wanx|jimeng|doubao|playground-v|ideogram|recraft|kandinsky|pixart|kolors/i

const IMAGE_EXT_PATTERN = /\.(png|jpe?g|webp)$/i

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

/** sd 的图生图请求体：在文生图基础上挂 init_images 与重绘幅度 */
function buildSDImg2ImgBody(config, request) {
  const body = buildSDBody(config, request)
  body.init_images = [request.reference.base64]
  body.denoising_strength = Number(request.strength) || 0.55
  return body
}

/** 列出参考图目录里的图片（只认 png/jpg/jpeg/webp，最多 limit 张） */
function listReferences(dir, limit = 50) {
  const root = String(dir || '').trim()
  if (!root) return []
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!IMAGE_EXT_PATTERN.test(entry.name)) continue
    const full = path.join(root, entry.name)
    let stat
    try {
      stat = fs.statSync(full)
    } catch {
      continue
    }
    files.push({ name: entry.name, path: full, size: stat.size, mtime: stat.mtimeMs })
  }
  files.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  return files.slice(0, limit)
}

/** 只取文件名：允许传「完整路径」或「文件名」，避免填了绝对路径就静默失效 */
function normalizeRefName(name) {
  const raw = String(name || '').trim().replace(/^["']+|["']+$/g, '')
  if (!raw) return ''
  return raw.split(/[\\/]/).pop() || ''
}

/** 按文件名取一张参考图；只允许目录内的文件，挡掉 ../ 这类越界 */
function pickReference(dir, name) {
  const root = String(dir || '').trim()
  const file = normalizeRefName(name)
  if (!root || !file) return null
  const hit = listReferences(root, 500).find(
    (item) => item.name === file || item.name.toLowerCase() === file.toLowerCase(),
  )
  if (!hit) return null
  const rootResolved = path.resolve(root)
  const fileResolved = path.resolve(hit.path)
  if (path.dirname(fileResolved) !== rootResolved) return null
  try {
    const buffer = fs.readFileSync(fileResolved)
    return { name: hit.name, buffer, base64: buffer.toString('base64'), mime: mimeOf(hit.name) }
  } catch {
    return null
  }
}

/** 统一 request 里的参考图：references 是数组，reference 是单张（兼容旧用法） */
function referencesOf(request) {
  const list = Array.isArray(request?.references) ? request.references.filter(Boolean) : []
  if (list.length > 0) return list
  return request?.reference ? [request.reference] : []
}

function mimeOf(name) {  const lower = String(name || '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  return 'image/jpeg'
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

/** openai 的图生图（multipart /images/edits），返回 { base64, mime } */
async function editOpenAI(config, request) {
  const base = trimBase(config.baseUrl)
  const [width, height] = parseSize(request.size, config.size)
  const form = new FormData()
  form.append('model', config.model)
  form.append('prompt', request.prompt)
  form.append('n', '1')
  form.append('size', `${width}x${height}`)
  for (const item of referencesOf(request)) {
    form.append('image', new Blob([item.buffer], { type: item.mime }), item.name)
  }
  const headers = {}
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`
  const response = await fetch(`${base}/images/edits`, {
    method: 'POST',
    headers,
    body: form,
    signal: withSignal(180000),
  })
  const data = await readBody(response)
  if (!response.ok) {
    const error = new Error(`接口图生图失败 HTTP ${response.status} ${JSON.stringify(data).slice(0, 200)}`)
    error.status = response.status
    throw error
  }
  const first = (data.data || [])[0]
  if (!first) throw new Error('接口没有返回图片')
  if (first.b64_json) return { base64: first.b64_json, mime: 'image/png' }
  if (first.url) return downloadAsBase64(first.url)
  throw new Error('接口返回既没有 b64_json 也没有 url')
}

/** 调接口出图；request.reference 存在时优先图生图，失败按 allowFallback 退回文生图 */
async function draw(config, request) {
  if (!request.prompt) throw new Error('缺少画面描述')
  const protocol = String(config.protocol || 'openai').toLowerCase()
  const references = referencesOf(request)
  if (protocol === 'codex') {
    return drawCodex(config, {
      prompt: request.prompt,
      references,
      size: parseSize(request.size, config.size).join('x'),
      signal: request.signal,
      beforeGenerate: request.beforeGenerate,
    })
  }
  const base = trimBase(config.baseUrl)
  if (!base) throw new Error('没有配置接口地址')
  const reference = references[0] || null

  if (protocol === 'sd') {
    const endpoint = reference ? '/sdapi/v1/img2img' : '/sdapi/v1/txt2img'
    const body = reference ? buildSDImg2ImgBody(config, request) : buildSDBody(config, request)
    const response = await fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: withSignal(180000),
    })
    const data = await readBody(response)
    if (!response.ok) {
      if (reference && request.allowFallback !== false) {
        const fallback = await draw(config, Object.assign({}, request, { reference: null, references: [], allowFallback: false }))
        return Object.assign(fallback, { usedReference: false, fellBack: true })
      }
      throw new Error(`sd 出图失败 HTTP ${response.status} ${JSON.stringify(data).slice(0, 200)}`)
    }
    const images = data.images || []
    if (images.length === 0) throw new Error('sd 没有返回图片')
    return { base64: images[0], mime: 'image/png', usedReference: references.length > 0, fellBack: false }
  }

  const headers = { 'content-type': 'application/json' }
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`

  if (reference) {
    try {
      const result = await editOpenAI(config, request)
      return Object.assign(result, { usedReference: true, fellBack: false, referenceCount: references.length })
    } catch (error) {
      const recoverable = error?.status === 400 || error?.status === 404 || error?.status === 405 || error?.status === 501
      if (!recoverable || request.allowFallback === false) throw error
      const fallback = await draw(config, Object.assign({}, request, { reference: null, references: [], allowFallback: false }))
      return Object.assign(fallback, { usedReference: false, fellBack: true })
    }
  }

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
  if (first.b64_json) return { base64: first.b64_json, mime: 'image/png', usedReference: false, fellBack: false }
  if (first.url) {
    const result = await downloadAsBase64(first.url)
    return Object.assign(result, { usedReference: false, fellBack: false })
  }
  throw new Error('接口返回既没有 b64_json 也没有 url')
}

/** 读接口模型列表（失败抛错，由调用方决定怎么提示） */
async function listModels(config) {
  if (config.protocol === 'codex') return ['Codex 内置生图（由本机 CLI 自动选择）']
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
  buildSDImg2ImgBody,
  listReferences,
  pickReference,
  referencesOf,
  mimeOf,
  filterImageModels,
  trimBase,
}
