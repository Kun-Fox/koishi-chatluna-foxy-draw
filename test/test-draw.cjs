const fs = require('node:fs')
const os = require('node:os')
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

/** 造一个临时参考图目录：两张真图 + 一个非图片 + 一个子目录 */
function makeRefDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxy-draw-ref-'))
  fs.writeFileSync(path.join(dir, 'self.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  fs.writeFileSync(path.join(dir, 'owner.JPG'), Buffer.from('ffd8ff', 'hex'))
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore me')
  fs.mkdirSync(path.join(dir, 'nested.png'))
  return dir
}

async function main() {
  const dir = path.resolve(__dirname, '..')
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  console.log('package.json')
  check('包名', pkg.name === 'koishi-plugin-chatluna-foxy-draw', pkg.name)
  check('版本', /^0\.\d+\.\d+$/.test(pkg.version), pkg.version)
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
  check('导出 composePrompt', typeof plugin.composePrompt === 'function')
  check('三种默认风格齐备', ['drawing', 'photo', 'note'].every((k) => !!plugin.DEFAULT_STYLES[k]))

  const { RateLimiter } = plugin
  const rl = new RateLimiter(2)
  check('限流：前两次放行', rl.take('a') && rl.take('a'))
  check('限流：第三次拒绝', rl.take('a') === false)
  check('限流：另一会话独立', rl.take('b') === true)
  check('限流：0 表示不限', new RateLimiter(0).take('x') && new RateLimiter(0).take('x'))

  console.log('风格与提示词')
  const styleCfg = {
    enableStyleKinds: true,
    banText: true,
    drawingStyle: '插画风格。',
    photoStyle: '照片风格。',
    noteStyle: '便条风格。',
  }
  const drawing = plugin.composePrompt(styleCfg, { prompt: '一只猫', kind: 'drawing' })
  const photo = plugin.composePrompt(styleCfg, { prompt: '一只猫', kind: 'photo' })
  const note = plugin.composePrompt(styleCfg, { prompt: '一只猫', kind: 'note' })
  const bare = plugin.composePrompt(styleCfg, { prompt: '一只猫' })
  check('drawing 拼上插画风格', drawing === '一只猫 插画风格。 画面中不要出现任何文字、字母、水印、签名、logo。', drawing)
  check('photo 拼上照片风格', photo.includes('照片风格。') && photo.includes('不要出现任何文字'))
  check('note 拼上便条风格且不禁文字', note === '一只猫 便条风格。', note)
  check('不传 kind 默认按插画', bare === drawing, bare)
  const offCfg = Object.assign({}, styleCfg, { enableStyleKinds: false })
  check('关掉风格只留禁文字', plugin.composePrompt(offCfg, { prompt: '一只猫', kind: 'photo' }).includes('插画风格。') === false)
  const noBan = Object.assign({}, styleCfg, { banText: false })
  check('关掉禁文字不追加规则', plugin.composePrompt(noBan, { prompt: '一只猫' }) === '一只猫 插画风格。')

  console.log('参考图')
  const refDir = makeRefDir()
  const drawLib = require(path.join(dir, 'lib/draw.js'))
  const listed = drawLib.listReferences(refDir)
  check('只列出图片文件', listed.map((x) => x.name).sort().join(',') === 'owner.JPG,self.png', listed.map((x) => x.name).join(','))
  check('列表项带绝对路径与大小', listed.every((x) => path.isAbsolute(x.path) && typeof x.size === 'number'))
  check('列表上限生效', drawLib.listReferences(refDir, 1).length === 1)
  check('空目录返回空', drawLib.listReferences('').length === 0)
  check('不存在的目录返回空', drawLib.listReferences(path.join(refDir, 'nope')).length === 0)
  const good = drawLib.pickReference(refDir, 'self.png')
  check('按文件名取到参考图', !!good && good.name === 'self.png' && /^[A-Za-z0-9+/=]+$/.test(good.base64))
  check('大小写不敏感', !!drawLib.pickReference(refDir, 'SELF.PNG'))
  check('越界路径被拒', drawLib.pickReference(refDir, '../../../Windows/win.ini') === null)
  check('不存在的文件返回 null', drawLib.pickReference(refDir, 'ghost.png') === null)
  fs.rmSync(refDir, { recursive: true, force: true })

  console.log('lib/draw.js')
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
  check('sd 图生图请求体带 init_images 与强度', (() => {
    const body = drawLib.buildSDImg2ImgBody(
      { steps: 28, cfgScale: 6, sampler: 'Euler a' },
      {
        prompt: 'cat',
        negative: 'bad',
        size: '640x960',
        reference: { base64: 'QUJD', mime: 'image/png' },
        strength: 0.55,
      },
    )
    return body.init_images[0] === 'QUJD' && body.denoising_strength === 0.55 && body.width === 640
  })())
  check('openai 模型过滤', (() => {
    const list = drawLib.filterImageModels(['gpt-image-2', 'gpt-4o', 'flux-1.1-pro', 'text-embedding-3-small'])
    return list.join(',') === 'gpt-image-2,flux-1.1-pro'
  })())

  console.log('工具 schema')
  const tool = plugin.createDrawTool(
    { baseUrl: 'http://127.0.0.1:1', model: 'm', size: '512x512', promptHint: 'hint', enableStyleKinds: true, enableReference: true },
    { warn() {}, info() {}, error() {} },
    new RateLimiter(0),
    { references: () => [{ name: 'self.png' }], readReference: () => null },
  )
  const instance = new tool()
  check('工具名', instance.name === 'foxy_draw', instance.name)
  check('工具描述含 promptHint 与参考图文件名', instance.description.includes('hint') && instance.description.includes('self.png'), instance.description.slice(0, 60))
  check('schema 有 prompt 字段', !!instance.schema.shape.prompt)
  check('schema 有可选 size 字段', !!instance.schema.shape.size)
  check('schema 有 kind 枚举', !!instance.schema.shape.kind)
  check('schema 有 reference 字段', !!instance.schema.shape.reference)

  const toolNoRef = plugin.createDrawTool(
    { baseUrl: 'http://127.0.0.1:1', model: 'm', size: '512x512', promptHint: 'hint', enableStyleKinds: false, enableReference: false },
    { warn() {}, info() {}, error() {} },
    new RateLimiter(0),
  )
  const inst2 = new toolNoRef()
  check('关掉参考图时 schema 仍接受 reference（不再用 z.never）', inst2.schema.safeParse({ prompt: 'cat', reference: 'a.png' }).success === true)
  check('关掉参考图时 schema 仍接受 references（不再用 z.never）', inst2.schema.safeParse({ prompt: 'cat', references: ['a.png'] }).success === true)
check('关掉参考图时 references 描述说明未启用', /未启用参考图/.test(String(inst2.schema.shape.references.description || '')))
  check('关掉风格时说明里不提 kind', !inst2.description.includes('drawing=插画'))

  console.log('多张参考图')
  const refDir2 = makeRefDir()
  const toolMulti = plugin.createDrawTool(
    {
      baseUrl: 'http://127.0.0.1:1',
      model: 'm',
      size: '512x512',
      enableStyleKinds: true,
      enableReference: true,
      referenceDir: refDir2,
      maxReferences: 2,
    },
    { warn() {}, info() {}, error() {} },
    new RateLimiter(0),
    {
      references: () => drawLib.listReferences(refDir2, 20),
      readReference: (name) => drawLib.pickReference(refDir2, name),
      readReferences: (names) => (names || []).map((n) => drawLib.pickReference(refDir2, n)).filter(Boolean),
    },
  )
  const instMulti = new toolMulti()
  check('schema 有 references 数组字段', !!instMulti.schema.shape.references)
  check('references 接受多个文件名', instMulti.schema.safeParse({ prompt: 'cat', references: ['self.png', 'owner.JPG'] }).success === true)
  check('references 接受空数组', instMulti.schema.safeParse({ prompt: 'cat', references: [] }).success === true)
  fs.rmSync(refDir2, { recursive: true, force: true })
  check('工具描述提到上限', instMulti.description.includes('最多 2 张') || instMulti.description.includes('2 张'), instMulti.description.slice(-60))

  console.log('多图请求体')
  check('referencesOf 兼容单张 reference', (() => {
    const body = drawLib.referencesOf ? drawLib.referencesOf({ reference: { name: 'a' } }) : []
    return body.length === 1
  })())
  check('referencesOf 优先 references 数组', (() => {
    const body = drawLib.referencesOf ? drawLib.referencesOf({ references: [{ name: 'a' }, { name: 'b' }] }) : []
    return body.length === 2
  })())
  check('referencesOf 数组为空时退回单张', (() => {
    const body = drawLib.referencesOf ? drawLib.referencesOf({ references: [], reference: { name: 'x' } }) : []
    return body.length === 1 && body[0].name === 'x'
  })())

  console.log(`\n${ok} 通过, ${fail} 失败`)
  process.exit(fail === 0 ? 0 : 1)
}

main()
