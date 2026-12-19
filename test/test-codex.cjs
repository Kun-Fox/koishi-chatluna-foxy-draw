'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const cp = require('node:child_process')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { draw, listModels } = require('../lib/draw')
const { readImage } = require('../lib/codex')
const { apply, Config } = require('../lib')

const ID = '00000000-0000-4000-a000-000000000000'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64')
const REF = { buffer: PNG, mime: 'image/png', name: '../bad,name.png' }

function fixture(t, mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foxy-mock-'))
  const bin = path.join(home, process.platform === 'win32' ? 'codex.exe' : 'codex')
  fs.writeFileSync(bin, '')
  const folder = path.join(home, 'generated_images', ID)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, 'exec-sample.png'), PNG)
  const env = { CODEX_HOME: process.env.CODEX_HOME, OPENAI_API_KEY: process.env.OPENAI_API_KEY }
  process.env.CODEX_HOME = home
  process.env.OPENAI_API_KEY = 'dummy'
  const original = cp.spawn
  const calls = []
  let running
  const started = new Promise(resolve => { running = resolve })
  cp.spawn = (file, args, options) => {
    const proc = new EventEmitter()
    const call = { file, args, options, text: '', proc }
    calls.push(call)
    for (const stream of ['stdout', 'stderr', 'stdin']) proc[stream] = new PassThrough()
    proc.stdin.on('data', chunk => { call.text += chunk })
    const emit = data => proc.stdout.write(JSON.stringify(data) + '\n')
    proc.kill = () => { call.killed = true; proc.emit('close', null) }
    proc.stdin.on('finish', () => {
      if (args[0] === 'login') {
        proc.stderr.write(mode === 'key' ? 'Logged in using an API key' : 'Logged in using ChatGPT')
        return proc.emit('close', 0)
      }
      running(call)
      if (mode === 'hang') return
      if (mode === 'limit') {
        emit({ type: 'turn.failed', error: { message: 'usage limit secret-value' } })
        return proc.emit('close', 1)
      }
      emit({ type: 'thread.started', thread_id: mode === 'invalid' ? '../private' : ID })
      emit({ type: 'item.completed', item: { type: 'agent_message', text: 'C:/fake.png' } })
      call.pictures = args.flatMap((arg, i) => arg === '--image' ? [fs.readFileSync(args[i+1])] : [])
      emit({ type: 'turn.completed' })
      proc.emit('close', 0)
    })
    return proc
  }
  t.after(() => {
    cp.spawn = original
    for (const [k,v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(home, { recursive: true, force: true })
  })
  return { home, bin, calls, folder, started, config: { protocol: 'codex', codexPath: bin, codexProxy: 'http://127.0.0.1:8080' } }
}

function host(config) {
  const commands = {}
  const events = {}
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    set(name, service) { this[name] = service },
    command(name) { return { action: fn => { commands[name] = fn } } },
    on(name, fn) { events[name] = fn },
    inject(names, fn) { fn(this) },
    chatluna: { platform: { registerTool(name, registration) { ctx.tool = registration } } },
  }
  apply(ctx, Config(config))
  return { service: ctx.foxyDraw, commands, events, tool: ctx.tool }
}

test('preserves all three protocols and never needs an API endpoint for Codex', async () => {
  assert.equal(Config({}).protocol, 'openai')
  for (const protocol of ['openai','sd','codex']) assert.equal(Config({ protocol }).protocol, protocol)
  assert.match((await listModels({ protocol: 'codex' }))[0], /Codex/)
  for (const protocol of ['openai','sd']) await assert.rejects(draw({ protocol }, { prompt: 'fox' }), /接口地址/)
})

test('prompt through stdin, isolated environment, multiple staged references and cleanup', async t => {
  const { calls, bin, config } = fixture(t)
  const prompt = '画狐狸"; --model unwanted & $(test)'
  const result = await draw({ ...config, apiKey: 'dummy' }, { prompt, references: [REF,REF], size: '900x600' })
  const call = calls[1]
  assert.equal(call.file, bin)
  assert.equal(call.options.shell, false)
  assert.equal(call.options.windowsHide, true)
  assert.equal(call.options.env.OPENAI_API_KEY, undefined)
  assert.equal(call.options.env.HTTPS_PROXY, config.codexProxy)
  assert.equal(call.args.includes('read-only'), true)
  assert.equal(call.args.includes('--ignore-user-config'), true)
  assert.equal(call.args.join(' ').includes('unwanted'), false)
  assert.equal(call.args.join(' ').includes('bad,name'), false)
  assert.match(call.text, /900x600/)
  assert.match(call.text, /unwanted/)
  assert.deepEqual(call.pictures, [PNG,PNG])
  assert.equal(fs.existsSync(call.options.cwd), false)
  assert.deepEqual(result, { mime: 'image/png', base64: PNG.toString('base64'), referenceCount: 2, usedReference: true, fellBack: false })
})

test('Codex blocks API key login, including when an old API endpoint remains configured', async t => {
  const { calls, config } = fixture(t, 'key')
  await assert.rejects(draw({ ...config, baseUrl: 'http://localhost:1' }, { prompt: 'fox' }), /ChatGPT/)
  assert.equal(calls.length, 1)
  assert.equal(fs.existsSync(calls[0].options.cwd), false)
})

test('reports usage limits without secrets or retries', async t => {
  const { config, calls } = fixture(t, 'limit')
  await assert.rejects(draw(config, { prompt: 'fox' }), err => /额度/.test(err.message) && !/secret/.test(err.message))
  assert.equal(calls.length, 2)
})

test('untrusted ids, missing session, ambiguous files and invalid bytes fail closed', async t => {
  const { config, home, folder } = fixture(t, 'invalid')
  await assert.rejects(draw(config, { prompt: 'fox' }))
  await assert.rejects(readImage(home, '../private'))
  await assert.rejects(readImage(home, ID.replace('a', 'b')))
  const bad = path.join(folder, 'misc.jpg')
  fs.writeFileSync(bad, 'bad')
  await assert.rejects(readImage(home, ID), /唯一/)
  fs.unlinkSync(path.join(folder, 'exec-sample.png'))
  await assert.rejects(readImage(home, ID), /格式/)
})

test('only local proxy and trusted executable format accepted', async t => {
  const { config, calls } = fixture(t)
  for (const codexProxy of ['http://example.org:80','http://127.0.0.1:99999','http://localhost:0']) {
    await assert.rejects(draw({ ...config, codexProxy }, { prompt: 'fox' }), /codexProxy/)
  }
  await assert.rejects(draw({ ...config, codexPath: 'other.exe --flag' }, { prompt: 'fox' }), /codexPath/)
  assert.equal(calls.length, 0)
})

test('Daily can draw with references even with no baseUrl or chat whitelist', async t => {
  const { config, home } = fixture(t)
  fs.writeFileSync(path.join(home, 'fox.png'), PNG)
  const { service, tool } = host({ ...config, referenceDir: home })
  assert.equal(service.available, true)
  assert.equal(tool.authorization({ userId: 'owner' }), false)
  const out = await service.draw({ prompt: '冬夜', references: ['fox.png'] })
  assert.equal(out.referenceCount, 1)
  assert.equal(out.referenceName, 'fox.png')
  assert.match(out.prompt, /reference images/)
})

test('chat command and model tool both require the configured owner', async t => {
  const { config, calls } = fixture(t)
  const { commands, tool } = host({ ...config, adminUserIds: ['owner'] })
  const sent = []
  const session = { userId: 'stranger', send: x => sent.push(x) }
  const command = commands['draw.foxy <prompt:text>']
  assert.equal(tool.authorization(session), false)
  assert.match(await command({ session }, 'fox'), /管理员/)
  const invoke = () => tool.createTool()._call({ prompt: 'fox' }, { configurable: { session } })
  assert.match(await invoke(), /授权/)
  assert.equal(calls.length, 0)
  session.userId = 'owner'
  assert.equal(tool.authorization(session), true)
  assert.match(await invoke(), /已经画好/)
  assert.equal(sent.length, 1)
  assert.match(await invoke(), /刚刚/)
  assert.equal((await command({ session }, '兔子')).type, 'img')
  assert.equal(calls.length, 4)
})

test('in-flight lock and disposal terminate only the spawned CLI and clear staged files', async t => {
  const { config, started } = fixture(t, 'hang')
  const { service, events } = host(config)
  const result = service.draw({ prompt: 'fox' })
  const call = await started
  await assert.rejects(service.draw({ prompt: 'fox' }), /正在画图/)
  events.dispose()
  await assert.rejects(result, /取消/)
  assert.equal(call.killed, true)
  assert.equal(fs.existsSync(call.options.cwd), false)
})
