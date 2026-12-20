'use strict'

const GUIDE = '画图前先结合本轮和同一对话前文，把相关的物品、服装、地点、光线、动作、情绪和用户刚改的要求概括到 sceneContext，不要复制聊天原文、账号或隐私。prompt 必须能独立描述最终画面。画你自己、自拍、你出镜时用 subject=foxy 并选 Foxy 立绘；明确不画你、画他人或纯风景时用 subject=other。对方说不用参考图时用 noReference=true。明确修改上一张时用 continuePrevious=true。'
const TTL = 15 * 60 * 1000
const portrait = /^foxy(?:[-_ ]?(?:立绘|人设|设定|角色|参考|portrait|reference|ref))?\.(?:png|jpe?g|webp)$/iu
const avoidRefs = /(?:不要|别|不用|不加|不带|无需|不要用|禁用|不使用).{0,5}(?:参考图|立绘|参考照)|纯文生图|without (?:a |any )?reference/iu
const avoidSelf = /(?:不要|别|不用)画你|(?:不要|不用|别|不含|不画|不要画|不需要).{0,5}(?:你自己|你本人|你出镜|画你|foxy|狐耳|角色|人物)|纯风景|空镜头|无人场景|no (?:people|characters)|another (?:girl|character)|different character/iu
const selfRequest = /(?:画|绘制|来一张|看看|发张|想看)(?:一张|个|一下|出|张)?你(?:自己|本人|在|的样子|的自拍|和我|吧|$)|你的自拍|你的自画像|画咱俩|画我们俩|自己出镜/iu
const selfVisual = /(?<![a-z])foxy(?![a-z])|狐耳(?:少女|女孩|娘)|狐狸少女|fox[- ]?eared (?:girl|woman)|(?:girl|woman) with (?:brown |fluffy )?fox ears|kitsune girl/iu
const edit = /上一张|上张图|刚才那张|这张图|沿用刚才|照刚才|保持上张|接着画|把.{0,18}(?:改成|换成)|^(?:再|那就)?(?:改成|改为|换成|换个|加上|去掉)|same (?:scene|outfit|character)|previous (?:image|picture)/iu
const reset = /重新开始|另画|换个主题|不要沿用|不要参考上一张|忘掉上一张|全新场景|start over/iu

function offRequest(text, input) {
  return input.noReference === true || avoidRefs.test(text) || /不要参考上|不用上次|不接上/.test(text)
}

function scope(session) {
  if (!session?.userId || !session.channelId) return null
  return JSON.stringify([session.platform, session.selfId, session.isDirect, session.guildId, session.channelId, session.userId])
}

function createScenes(config, list, read, now = Date.now) {
  const records = new Map()
  function prune() {
    for (const [k, value] of records) if (now() - value.at >= TTL) records.delete(k)
  }
  const timer = setInterval(prune, 60000)
  timer.unref?.()
  function prepare(input, session) {
    prune()
    const key = scope(session)
    const text = String(session?.content || '').slice(0, 1200)
    const prompt = String(input.prompt || '').trim()
    const context = config.enableSceneContext === false ? '' : String(input.sceneContext || '').trim().slice(0, 300)
    const previous = config.enableSceneContext !== false && !reset.test(text) && !offRequest(text, input) &&
      (input.continuePrevious === true || (input.continuePrevious == null && edit.test(text))) ? records.get(key) : null
    const visual = [prompt, context].join(' ')
    const off = config.enableReference === false || input.noReference === true || avoidRefs.test(text + ' ' + prompt)
    const requested = input.references?.length ? input.references : input.reference ? [input.reference] : []
    const wanted = !off && config.autoFoxyReference !== false && input.kind !== 'note' &&
      input.subject !== 'other' && !avoidSelf.test(text + ' ' + visual) &&
      (input.subject === 'foxy' || selfVisual.test(visual) || selfRequest.test(text) || previous?.foxy)
    const names = off ? [] : [...requested]
    let automatic = ''
    if (wanted && (!names.length || input.subject === 'foxy') && !names.some(n => portrait.test(n))) {
      const candidates = list().filter(item => portrait.test(item.name))
      const hit = candidates.find(x => /^foxy立绘\.png$/iu.test(x.name)) || (candidates.length === 1 && candidates[0])
      if (hit && names.length < Math.max(1, Number(config.maxReferences) || 1)) {
        automatic = hit.name
        names.push(automatic)
      }
    }
    const references = read(names)
    const parts = []
    if (previous?.brief) parts.push('上一张的画面要点（仅沿用未被修改的部分）：' + previous.brief)
    if (context) parts.push('本次对话中的视觉线索：' + context)
    parts.push(prompt)
    const details = {
      references, names, automatic, context, continued: !!previous?.brief,
      prompt: parts.join('\n'), key, brief: [context, prompt].filter(Boolean).join(' ').slice(0, 900),
    }
    return details
  }
  function finish(scene, result) {
    const count = result.fellBack || !result.usedReference ? 0 : result.referenceCount ?? (config.protocol === 'sd' ? 1 : scene.references.length)
    const sent = scene.references.slice(0, count)
    const refs = sent.map(r => portrait.test(r.name) ? 'Foxy 立绘' : '其他参考图')
    const source = sent.some(r => r.name === scene.automatic) ? (sent.length > 1 ? '模型选择和自动补选' : '自动补选') : '工具指定'
    const report = [
      '参考图提交 ' + sent.length + ' 张' + (refs.length ? '（' + source + '，' + refs.join('、') + '）' : ''),
      '对话场景摘要' + (scene.context ? '已传入' : '未提供'),
      '上一张描述' + (scene.continued ? '已沿用' : '未沿用'),
      result.fellBack ? '接口已回退纯文字' : scene.names.length > scene.references.length ? '部分参考图没有读取到' : '',
    ].filter(Boolean).join('，')
    if (scene.key) {
      records.delete(scene.key)
      records.set(scene.key, { report, at: now(), brief: config.enableSceneContext === false ? '' : scene.brief,
        foxy: sent.some(r => portrait.test(r.name)) })
      if (records.size > 128) records.delete(records.keys().next().value)
    }
    return report
  }
  return {
    prepare, finish,
    last(session) { prune(); return records.get(scope(session))?.report || '当前会话最近 15 分钟没有你的成功绘图记录。' },
    dispose() { clearInterval(timer); records.clear() },
  }
}

module.exports = { createScenes, GUIDE }
