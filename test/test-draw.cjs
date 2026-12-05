const fs = require('node:fs')
const path = require('node:path')

let ok = 0
let fail = 0

function check(label, condition, detail) {
  if (condition) {
    ok += 1
    console.log(`  ok   ${label}${detail ? '  ' + detail : ''}`)
  } else {
    fail += 1
    console.log(`  FAIL ${label}${detail ? '  ' + detail : ''}`)
  }
}

async function main() {
  const dir = path.resolve(__dirname, '..')
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  console.log('package.json')
  check('包名', pkg.name === 'koishi-plugin-chatluna-foxy-draw', pkg.name)
  check('版本', /^0\.1\.\d+$/.test(pkg.version), pkg.version)
  check('type commonjs', pkg.type === 'commonjs')
  check('main 指向 lib/index.js', pkg.main === 'lib/index.js')
  check('files 含 lib', Array.isArray(pkg.files) && pkg.files.includes('lib'))
  check('category ai', pkg.koishi && pkg.koishi.category === 'ai')
  check('publishConfig 官方源', pkg.publishConfig && pkg.publishConfig.registry === 'https://registry.npmjs.org/')
  check('peer koishi', !!(pkg.peerDependencies && pkg.peerDependencies.koishi))
  check('langchain 与 zod 在 dependencies', !!(pkg.dependencies && pkg.dependencies['@langchain/core'] && pkg.dependencies.zod))

  const plugin = require(path.join(dir, 'lib/index.js'))
  console.log('lib/index.js')
  check('导出 name/Config/apply', plugin.name === 'chatluna-foxy-draw' && typeof plugin.apply === 'function')
  check('导出 createDrawTool', typeof plugin.createDrawTool === 'function')

  const { RateLimiter } = plugin
  const rl = new RateLimiter(2)
  check('限流：前两次放行', rl.take('a') && rl.take('a'))
  check('限流：第三次拒绝', rl.take('a') === false)
  check('限流：另一会话独立', rl.take('b') === true)
  check('限流：0 表示不限', new RateLimiter(0).take('x') && new RateLimiter(0).take('x'))

  const tool = plugin.createDrawTool(
    { baseUrl: 'http://127.0.0.1:1', model: 'm', size: '512x512', promptHint: 'hint' },
    { warn() {}, info() {}, error() {} },
    new RateLimiter(0),
  )
  const instance = new tool()
  check('工具名', instance.name === 'foxy_draw', instance.name)
  check('工具描述取 promptHint', instance.description === 'hint')
  check('schema 有 prompt 字段', !!instance.schema.shape.prompt)
  check('schema 有可选 size 字段', !!instance.schema.shape.size)

  console.log('lib/draw.js')
  const drawLib = require(path.join(dir, 'lib/draw.js'))
  check('parseSize 正常值', JSON.stringify(drawLib.parseSize('1024x1536')) === '[1024,1536]')
  check('parseSize 非法回落', JSON.stringify(drawLib.parseSize('bad', '512x768')) === '[512,768]')
  check('openai 请求体构造', (() => {
    const body = drawLib.buildOpenAIBody({ model: 'gpt-image-2' }, { prompt: 'cat', size: '512x512' })
    return body.model === 'gpt-image-2' && body.prompt === 'cat' && body.size === '512x512' && body.n === 1
  })())
  check('sd 请求体构造', (() => {
    const body = drawLib.buildSDBody(
      { steps: 30, cfgScale: 7, sampler: 'DPM++ 2M' },
      { prompt: 'cat', negative: 'bad', size: '640x960' },
    )
    return body.width === 640 && body.height === 960 && body.steps === 30 && body.cfg_scale === 7 && body.negative_prompt === 'bad'
  })())
  check('openai 模型过滤', (() => {
    const list = drawLib.filterImageModels(['gpt-image-2', 'gpt-4o', 'flux-1.1-pro', 'text-embedding-3-small'])
    return list.join(',') === 'gpt-image-2,flux-1.1-pro'
  })())

  console.log(`\n${ok} 通过, ${fail} 失败`)
  process.exit(fail === 0 ? 0 : 1)
}

main()
