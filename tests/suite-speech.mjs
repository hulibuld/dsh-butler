/**
 * 语音合成（TTS）宿主侧的回归套件 —— 覆盖 core/speech.js 与两条桥路由。
 *
 * 覆盖：
 *   ① 常量：文字上限 / 音色表 8 条 / 模型 2 个 / 引擎 2 个 / 错误码→状态表
 *   ② 归一：缺键补默认、越界夹紧、白名单外回默认、instruction 截断
 *   ③ 请求形状：正文放 assistant、instruction 放 user 且在前
 *   ④ 清文与切段：代码围栏/URL/反引号去掉，长文切开且每段不超上限
 *   ⑤ 音频解码：MP3(ID3 / 0xFFFB)、WAV 通过；坏 base64 / 非音频头 / 超体积被拒
 *   ⑥ 脱敏：已知密钥与 Bearer 形状都变 [redacted]
 *   ⑦ 路由（注入假 fetch，绝不真打网络）：
 *        成功 200 + audio/mpeg + content-length + no-store + no-referrer；
 *        未开 409 / 没密钥 409 / 没文字 400 / 超长 400 / 上游 401 → 502 / 坏 base64 → 502
 *   ⑧ /settings 的 speech 段三条 apiKey 规则 + 回包永不含明文
 *   ⑨ /speech-capabilities 只回 hasApiKey 布尔
 *
 * 全部落盘在临时目录，不碰真 $DSH_HOME。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-speech.mjs（也由 tests/smoke.mjs 汇总执行）
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_SPEECH,
  SPEECH_DEFAULT_BASE_URL,
  SPEECH_HTTP_STATUS,
  SPEECH_INSTRUCTION_MAX,
  SPEECH_MAX_AUDIO_BYTES,
  SPEECH_MODELS,
  SPEECH_PROVIDERS,
  SPEECH_TEXT_MAX,
  SPEECH_TIMEOUT_MS,
  SPEECH_VOICES,
  apiErrorMessage,
  chunkText,
  cleanForSpeech,
  decodeCompleteAudio,
  normalizeSpeech,
  publicSpeechCapabilities,
  requestMessages,
  safeSpeechError,
  speechConfigured,
  synthesizeSpeech,
} from '../src/core/speech.js'
import {
  BRIDGE_PATHS,
  advanceRoute,
  createBridgeRoutes,
  settingsRoute,
  speechCapabilitiesRoute,
  speechRoute,
} from '../src/web/routes.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push('PASS  ' + name)
    return
  }
  failed += 1
  lines.push('FAIL  ' + name + (detail === undefined ? '' : '  —— ' + detail))
}

/** 反引号与三连反引号：本文件里要拼 Markdown 代码块，又不能让它们出现在模板里。 */
const TICK = String.fromCharCode(96)
const FENCE = TICK.repeat(3)

/** 每个用例一份干净临时目录（要落盘的用例用）。 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-speech-'))
  return {
    dir,
    workOrderRoot: join(dir, 'butler', 'work_orders'),
    settingsPath: join(dir, 'butler', 'settings.json'),
    write(settings) {
      mkdirSync(join(dir, 'butler'), { recursive: true })
      writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8')
    },
    read() {
      return JSON.parse(readFileSync(this.settingsPath, 'utf8'))
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 一个能被 for await 读的假请求（readJsonBody 认 chunk.length，所以喂 Buffer）。 */
function makeReq(body, options) {
  const opts = options ?? {}
  const chunks = []
  if (body !== undefined) chunks.push(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'))
  return {
    method: opts.method ?? 'POST',
    headers: opts.headers ?? { host: '127.0.0.1:64427' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** 记录写出的假响应；二进制路径要能取回 Buffer。 */
function makeRes() {
  const chunks = []
  const res = {
    status: 0,
    headers: null,
    ended: false,
    writeHead(status, headers) {
      res.status = status
      if (headers !== undefined) res.headers = headers
      return res
    },
    end(payload) {
      if (payload !== undefined) chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8'))
      res.ended = true
      return res
    },
    get buffer() {
      return Buffer.concat(chunks)
    },
    get text() {
      return Buffer.concat(chunks).toString('utf8')
    },
    get json() {
      try {
        return JSON.parse(res.text)
      } catch {
        return null
      }
    },
  }
  return res
}

/** 一段合法的最小「MP3」：ID3 头 + 若干 0 字节。 */
const MP3_LIKE = Buffer.concat([Buffer.from('ID3', 'utf8'), Buffer.alloc(5, 0)])

/** 假 fetch：记下调用参数，按给定形状回响应。 */
function fakeFetch(respond) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return respond(url, init)
  }
  impl.calls = calls
  return impl
}

/** 上游成功体：把给定字节 base64 进 choices[0].message.audio.data。 */
function upstreamOk(buffer) {
  return {
    ok: true,
    status: 200,
    body: undefined,
    async text() {
      return JSON.stringify({ choices: [{ message: { audio: { data: buffer.toString('base64') } } }] })
    },
  }
}

/** 上游失败体。 */
function upstreamFail(status, payload) {
  return {
    ok: false,
    status,
    body: undefined,
    async json() {
      return payload
    },
    async text() {
      return JSON.stringify(payload)
    },
  }
}

/** 上游「成功但音频是坏的」：body 里的 data 原样塞字符串。 */
function upstreamRawAudio(raw) {
  return {
    ok: true,
    status: 200,
    body: undefined,
    async text() {
      return JSON.stringify({ choices: [{ message: { audio: { data: raw } } }] })
    },
  }
}

async function main() {
  // ── 一、常量 ──────────────────────────────────────────────────────────
  ok('SPEECH_TEXT_MAX 是 3000', SPEECH_TEXT_MAX === 3000, String(SPEECH_TEXT_MAX))
  ok('SPEECH_INSTRUCTION_MAX 是 200', SPEECH_INSTRUCTION_MAX === 200, String(SPEECH_INSTRUCTION_MAX))
  ok('SPEECH_MAX_AUDIO_BYTES 是 24 MiB', SPEECH_MAX_AUDIO_BYTES === 24 * 1024 * 1024, String(SPEECH_MAX_AUDIO_BYTES))
  ok('SPEECH_TIMEOUT_MS 是 30000', SPEECH_TIMEOUT_MS === 30000, String(SPEECH_TIMEOUT_MS))
  ok(
    'SPEECH_DEFAULT_BASE_URL 是小米 chat/completions 的根',
    SPEECH_DEFAULT_BASE_URL === 'https://api.xiaomimimo.com/v1',
    SPEECH_DEFAULT_BASE_URL,
  )
  ok('SPEECH_VOICES 恰好 8 条', SPEECH_VOICES.length === 8, String(SPEECH_VOICES.length))
  ok(
    'SPEECH_VOICES 的 value 顺序逐字',
    SPEECH_VOICES.map((item) => item.value).join(',') === '冰糖,茉莉,苏打,白桦,Mia,Chloe,Milo,Dean',
    SPEECH_VOICES.map((item) => item.value).join(','),
  )
  ok(
    'SPEECH_VOICES 每条都有 summary（界面上那行小字）',
    SPEECH_VOICES.every((item) => typeof item.summary === 'string' && item.summary !== ''),
  )
  ok(
    'SPEECH_MODELS 是两个 mimo 模型',
    SPEECH_MODELS.length === 2 && SPEECH_MODELS[0] === 'mimo-v2.5-tts' && SPEECH_MODELS[1] === 'mimo-v2.5-tts-voicedesign',
    SPEECH_MODELS.join(','),
  )
  ok(
    'SPEECH_PROVIDERS 是 xiaomi 与 browser',
    SPEECH_PROVIDERS.length === 2 && SPEECH_PROVIDERS.join(',') === 'xiaomi,browser',
    SPEECH_PROVIDERS.join(','),
  )
  ok(
    '错误码→状态：三条 400、两条 409、三条 502',
    SPEECH_HTTP_STATUS['speech-bad-request'] === 400 &&
      SPEECH_HTTP_STATUS['speech-text-required'] === 400 &&
      SPEECH_HTTP_STATUS['speech-text-too-long'] === 400 &&
      SPEECH_HTTP_STATUS['speech-disabled'] === 409 &&
      SPEECH_HTTP_STATUS['speech-not-configured'] === 409 &&
      SPEECH_HTTP_STATUS['speech-provider-rejected'] === 502 &&
      SPEECH_HTTP_STATUS['speech-provider-failed'] === 502 &&
      SPEECH_HTTP_STATUS['speech-audio-invalid'] === 502,
    JSON.stringify(SPEECH_HTTP_STATUS),
  )

  // ── 二、归一 ──────────────────────────────────────────────────────────
  const fallback = normalizeSpeech(undefined)
  ok('normalizeSpeech(undefined) 等于默认值', JSON.stringify(fallback) === JSON.stringify({ ...DEFAULT_SPEECH }), JSON.stringify(fallback))
  ok('默认不开启、不自动播放、没有密钥', fallback.enabled === false && fallback.autoPlay === false && fallback.apiKey === '')
  ok('默认音色是冰糖', fallback.voice === '冰糖', fallback.voice)

  const high = normalizeSpeech({ rate: 9, volume: -3 })
  ok('rate 夹到 2、volume 夹到 0', high.rate === 2 && high.volume === 0, JSON.stringify(high))
  const low = normalizeSpeech({ rate: 0.01, volume: 9 })
  ok('rate 夹到 0.5、volume 夹到 1', low.rate === 0.5 && low.volume === 1, JSON.stringify(low))
  const round = normalizeSpeech({ rate: 1.234, volume: 0.567 })
  ok('rate / volume 保留两位小数', round.rate === 1.23 && round.volume === 0.57, JSON.stringify(round))
  ok('非数字 rate 回默认 1', normalizeSpeech({ rate: '快一点' }).rate === 1)

  const whitelisted = normalizeSpeech({ provider: 'azure', model: 'gpt-4o', voice: '机器人' })
  ok(
    '白名单外的 provider / model / voice 全部回默认',
    whitelisted.provider === 'xiaomi' && whitelisted.model === 'mimo-v2.5-tts' && whitelisted.voice === '冰糖',
    JSON.stringify(whitelisted),
  )
  ok(
    'instruction 截到 200 字符',
    normalizeSpeech({ instruction: 'x'.repeat(500) }).instruction.length === SPEECH_INSTRUCTION_MAX,
    String(normalizeSpeech({ instruction: 'x'.repeat(500) }).instruction.length),
  )
  ok('apiKey 去掉首尾空白', normalizeSpeech({ apiKey: '  sk-abc  ' }).apiKey === 'sk-abc')
  ok(
    'enabled 只认严格 true',
    normalizeSpeech({ enabled: 'true' }).enabled === false && normalizeSpeech({ enabled: true }).enabled === true,
  )
  ok('每次归一返回新对象（不会改坏 frozen 常量）', normalizeSpeech(undefined) !== normalizeSpeech(undefined))

  // ── 三、能不能合成 ────────────────────────────────────────────────────
  ok('默认（关 + 无密钥）不算配好', speechConfigured(undefined) === false)
  ok('开着但没密钥不算配好', speechConfigured({ enabled: true, apiKey: '' }) === false)
  ok('有密钥但没开不算配好', speechConfigured({ enabled: false, apiKey: 'sk-abc' }) === false)
  ok('开着且有密钥才算配好', speechConfigured({ enabled: true, apiKey: 'sk-abc' }) === true)

  // ── 四、请求形状与清文 ────────────────────────────────────────────────
  const msgsPlain = requestMessages({ instruction: '' }, '你好')
  ok(
    '没有 instruction 时只有一条 assistant',
    msgsPlain.length === 1 && msgsPlain[0].role === 'assistant' && msgsPlain[0].content === '你好',
    JSON.stringify(msgsPlain),
  )
  const msgsWith = requestMessages({ instruction: '温柔一点' }, '你好')
  ok(
    '有 instruction 时 user 在前、正文在 assistant',
    msgsWith.length === 2 &&
      msgsWith[0].role === 'user' &&
      msgsWith[0].content === '温柔一点' &&
      msgsWith[1].role === 'assistant' &&
      msgsWith[1].content === '你好',
    JSON.stringify(msgsWith),
  )

  const messy = '## 标题\n看这段 ' + TICK + 'code' + TICK + ' 与 https://example.com/x\n\n' + FENCE + '\nconst a = 1\n' + FENCE + '\n[点我](https://a.b/c) 收尾'
  const cleaned = cleanForSpeech(messy)
  ok('清文去掉代码围栏里的内容', !cleaned.includes('const a = 1'), cleaned)
  ok('清文去掉反引号但留下里面的字', cleaned.includes('code') && !cleaned.includes(TICK), cleaned)
  ok('清文去掉 URL', !cleaned.includes('https://'), cleaned)
  ok('清文把 Markdown 链接压成文字', cleaned.includes('点我') && !cleaned.includes(']('), cleaned)
  ok('清文去掉标题井号', !cleaned.includes('##'), cleaned)

  const shortChunks = chunkText('短句。', 3000)
  ok('短文不切', shortChunks.length === 1 && shortChunks[0] === '短句。', JSON.stringify(shortChunks))
  const longText = '这是一句话。'.repeat(200)
  const chunks = chunkText(longText, 100)
  ok('长文被切开且不止一段', chunks.length > 1, String(chunks.length))
  ok('每一段都不超上限', chunks.every((piece) => piece.length <= 100), chunks.map((p) => p.length).join(','))
  ok('切开之后拼回去不丢字', chunks.join('') === longText)

  // ── 五、音频解码 ──────────────────────────────────────────────────────
  const id3 = decodeCompleteAudio(MP3_LIKE.toString('base64'))
  ok('ID3 头能解出来', id3.ok === true && id3.data.equals(MP3_LIKE), JSON.stringify(id3).slice(0, 160))

  const frameSync = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00])
  ok('0xFFFB 帧同步也算 MP3', decodeCompleteAudio(frameSync.toString('base64')).ok === true)

  const wav = Buffer.concat([Buffer.from('RIFF', 'utf8'), Buffer.alloc(4, 0), Buffer.from('WAVE', 'utf8'), Buffer.alloc(4, 0)])
  ok('RIFF....WAVE 算 WAV', decodeCompleteAudio(wav.toString('base64')).ok === true)

  const badBase64 = decodeCompleteAudio('@@@not-base64@@@')
  ok(
    '坏 base64 是 speech-audio-invalid 且带可读原因',
    badBase64.ok === false && badBase64.code === 'speech-audio-invalid' && String(badBase64.message).includes('base64'),
    JSON.stringify(badBase64),
  )
  const notAudio = decodeCompleteAudio('QUJD')
  ok(
    '字节能解但头部不是音频 → speech-audio-invalid',
    notAudio.ok === false && notAudio.code === 'speech-audio-invalid' && String(notAudio.message).includes('音频'),
    JSON.stringify(notAudio),
  )
  const tooBig = decodeCompleteAudio(MP3_LIKE.toString('base64'), 4)
  ok(
    '超过体积上限 → speech-audio-invalid 且说明上限',
    tooBig.ok === false && tooBig.code === 'speech-audio-invalid' && String(tooBig.message).includes('上限'),
    JSON.stringify(tooBig),
  )
  ok('非字符串返回 speech-audio-invalid', decodeCompleteAudio(undefined).ok === false)
  ok('空串返回 speech-audio-invalid', decodeCompleteAudio('').ok === false)
  const folded = MP3_LIKE.toString('base64')
  ok('带换行的 base64 也能解（上游偶尔折行）', decodeCompleteAudio(folded.slice(0, 4) + '\n' + folded.slice(4)).ok === true)

  // ── 六、脱敏 ──────────────────────────────────────────────────────────
  const redacted = safeSpeechError('请求失败：Bearer sk-abcdef 无效', ['sk-abcdef'])
  ok('已知密钥变 [redacted]', !redacted.includes('sk-abcdef') && redacted.includes('[redacted]'), redacted)
  const redacted2 = safeSpeechError('authorization: sk-not-registered-xyz')
  ok('没登记的 Authorization 形状也兜住', !redacted2.includes('sk-not-registered-xyz'), redacted2)
  ok('超长文本截到 500 字符 + 省略号', safeSpeechError('a'.repeat(900)).length === 501)
  ok('Error 实例也能脱敏', safeSpeechError(new Error('Bearer sk-abcdef'), ['sk-abcdef']) === '[redacted]')

  // ── 七、错误文案 ──────────────────────────────────────────────────────
  ok('error 是字符串时原样取', apiErrorMessage(500, { error: '配额用尽' }) === '配额用尽')
  ok('error 是对象时取 .message', apiErrorMessage(500, { error: { message: '模型不存在' } }) === '模型不存在')
  ok('顶层 message 也认', apiErrorMessage(500, { message: '请求过快' }) === '请求过快')
  ok('什么都没有时带 HTTP 状态', apiErrorMessage(418, undefined) === '小米语音合成失败（HTTP 418）', apiErrorMessage(418, undefined))

  // ── 八、synthesizeSpeech（注入假 fetch，不出网）────────────────────────
  const enabledSpeech = { enabled: true, apiKey: 'sk-live-secret', voice: '茉莉' }

  const noText = await synthesizeSpeech(enabledSpeech, { text: '   ' }, { fetchImpl: fakeFetch(() => upstreamOk(MP3_LIKE)) })
  ok('空文字在查开关之前就被拒（speech-text-required）', noText.ok === false && noText.code === 'speech-text-required', JSON.stringify(noText))

  const tooLong = await synthesizeSpeech(enabledSpeech, { text: '字'.repeat(3001) }, { fetchImpl: fakeFetch(() => upstreamOk(MP3_LIKE)) })
  ok(
    '超 3000 字符被拒（speech-text-too-long 且说明上限）',
    tooLong.ok === false && tooLong.code === 'speech-text-too-long' && String(tooLong.message).includes('3000'),
    JSON.stringify(tooLong),
  )

  const disabled = await synthesizeSpeech({ enabled: false, apiKey: 'sk-live-secret' }, { text: '你好' })
  ok('没开语音是 speech-disabled', disabled.ok === false && disabled.code === 'speech-disabled', JSON.stringify(disabled))
  const noKey = await synthesizeSpeech({ enabled: true, apiKey: '' }, { text: '你好' })
  ok('没填密钥是 speech-not-configured', noKey.ok === false && noKey.code === 'speech-not-configured', JSON.stringify(noKey))
  const browserOnly = await synthesizeSpeech({ enabled: true, provider: 'browser', apiKey: 'sk-live-secret' }, { text: '你好' })
  ok(
    'browser 引擎在宿主侧如实说没有可用引擎',
    browserOnly.ok === false && browserOnly.code === 'speech-not-configured' && String(browserOnly.message).includes('宿主'),
    JSON.stringify(browserOnly),
  )

  const happyFetch = fakeFetch(() => upstreamOk(MP3_LIKE))
  const happy = await synthesizeSpeech(enabledSpeech, { text: '你好呀', instruction: '轻快一点' }, { fetchImpl: happyFetch })
  ok('成功时回 Buffer + audio/mpeg', happy.ok === true && happy.contentType === 'audio/mpeg' && Buffer.isBuffer(happy.data))
  ok('成功时字节与上游一致', happy.ok === true && happy.data.equals(MP3_LIKE))
  ok('请求打到 <baseURL>/chat/completions', happyFetch.calls[0]?.url === SPEECH_DEFAULT_BASE_URL + '/chat/completions', happyFetch.calls[0]?.url)
  ok(
    '请求头带 Bearer 密钥与 dsh-butler UA',
    happyFetch.calls[0]?.init?.headers?.authorization === 'Bearer sk-live-secret' &&
      happyFetch.calls[0]?.init?.headers?.['user-agent'] === 'dsh-butler',
    JSON.stringify(happyFetch.calls[0]?.init?.headers),
  )
  ok('请求带超时信号', happyFetch.calls[0]?.init?.signal !== undefined)
  const sentBody = JSON.parse(String(happyFetch.calls[0]?.init?.body))
  ok(
    '请求体是 model/messages/audio/stream 且 stream=false',
    sentBody.model === 'mimo-v2.5-tts' && sentBody.stream === false && sentBody.audio?.format === 'mp3' && sentBody.audio?.voice === '茉莉',
    JSON.stringify(sentBody).slice(0, 200),
  )
  ok(
    '请求体里正文在 assistant、instruction 在 user',
    sentBody.messages.length === 2 && sentBody.messages[0].role === 'user' && sentBody.messages[1].role === 'assistant',
    JSON.stringify(sentBody.messages),
  )

  const rejectFetch = fakeFetch(() => upstreamFail(401, { error: { message: 'invalid key Bearer sk-live-secret' } }))
  const rejected = await synthesizeSpeech(enabledSpeech, { text: '你好' }, { fetchImpl: rejectFetch })
  ok('上游 401 → speech-provider-rejected', rejected.ok === false && rejected.code === 'speech-provider-rejected', JSON.stringify(rejected))
  ok('上游错误文案里的密钥被脱敏', !String(rejected.message).includes('sk-live-secret'), rejected.message)

  const invalid = await synthesizeSpeech(enabledSpeech, { text: '你好' }, { fetchImpl: fakeFetch(() => upstreamRawAudio('###')) })
  ok('上游返回坏 base64 → speech-audio-invalid', invalid.ok === false && invalid.code === 'speech-audio-invalid', JSON.stringify(invalid))

  const notJson = fakeFetch(() => ({
    ok: true,
    status: 200,
    body: undefined,
    async text() {
      return '<html>502</html>'
    },
  }))
  const html = await synthesizeSpeech(enabledSpeech, { text: '你好' }, { fetchImpl: notJson })
  ok('上游回的不是 JSON → speech-audio-invalid', html.ok === false && html.code === 'speech-audio-invalid', JSON.stringify(html))

  const throws = fakeFetch(() => {
    throw new Error('getaddrinfo ENOTFOUND api.xiaomimimo.com')
  })
  const networkDown = await synthesizeSpeech(enabledSpeech, { text: '你好' }, { fetchImpl: throws })
  ok(
    '连不上 → speech-provider-failed 且带原因',
    networkDown.ok === false && networkDown.code === 'speech-provider-failed' && String(networkDown.message).includes('连不上'),
    JSON.stringify(networkDown),
  )

  // ── 九、/speech 路由 ──────────────────────────────────────────────────
  const routes = createBridgeRoutes({ runtime: {}, channel: { subscribe: () => ({}) } })
  ok(
    '两条路径逐字且都在路由表里',
    BRIDGE_PATHS.speech === '/api/dsh-butler/speech' &&
      BRIDGE_PATHS.speechCapabilities === '/api/dsh-butler/speech-capabilities' &&
      routes.some((route) => route.path === BRIDGE_PATHS.speech) &&
      routes.some((route) => route.path === BRIDGE_PATHS.speechCapabilities),
    routes.map((route) => route.path).join(','),
  )
  ok('createBridgeRoutes 现在 10 条', routes.length === 10, String(routes.length))
  ok(
    '语音两条仍走 exact',
    routes.filter((route) => route.path.startsWith('/api/dsh-butler/speech')).every((route) => route.kind === 'exact'),
  )
  ok(
    'advance 仍然不在 createBridgeRoutes 里（另处单独注册）',
    routes.every((route) => route.path !== BRIDGE_PATHS.advance) && BRIDGE_PATHS.advance === '/api/dsh-butler/advance',
  )
  ok('最后两条顺序是 speech → speech-capabilities', routes[8]?.path === BRIDGE_PATHS.speech && routes[9]?.path === BRIDGE_PATHS.speechCapabilities)

  const box = sandbox()
  try {
    box.write({ speech: { ...DEFAULT_SPEECH, enabled: true, apiKey: 'sk-live-secret', voice: '茉莉' } })
    const onHandler = () => speechRoute({ runtime: { workOrderRoot: box.workOrderRoot }, fetchImpl: fakeFetch(() => upstreamOk(MP3_LIKE)) })

    const res = makeRes()
    await onHandler()(makeReq({ text: '念这段' }), res)
    ok('成功：200', res.status === 200, String(res.status))
    ok('成功：content-type 是 audio/mpeg', res.headers?.['content-type'] === 'audio/mpeg', JSON.stringify(res.headers))
    ok('成功：content-length 是字节数', res.headers?.['content-length'] === String(MP3_LIKE.byteLength), String(res.headers?.['content-length']))
    ok('成功：cache-control 是 no-store', res.headers?.['cache-control'] === 'no-store', String(res.headers?.['cache-control']))
    ok('成功：referrer-policy 是 no-referrer', res.headers?.['referrer-policy'] === 'no-referrer', String(res.headers?.['referrer-policy']))
    ok('成功：回的是原始音频字节（不是 JSON）', res.buffer.equals(MP3_LIKE))

    box.write({ speech: { ...DEFAULT_SPEECH, enabled: false, apiKey: 'sk-live-secret' } })
    const disabledRes = makeRes()
    await onHandler()(makeReq({ text: '念这段' }), disabledRes)
    ok(
      '没开语音：409 + speech-disabled',
      disabledRes.status === 409 && disabledRes.json?.ok === false && disabledRes.json?.code === 'speech-disabled',
      disabledRes.text.slice(0, 200),
    )

    box.write({ speech: { ...DEFAULT_SPEECH, enabled: true, apiKey: '' } })
    const noKeyRes = makeRes()
    await onHandler()(makeReq({ text: '念这段' }), noKeyRes)
    ok(
      '没填密钥：409 + speech-not-configured',
      noKeyRes.status === 409 && noKeyRes.json?.code === 'speech-not-configured',
      noKeyRes.text.slice(0, 200),
    )

    box.write({ speech: { ...DEFAULT_SPEECH, enabled: true, apiKey: 'sk-live-secret' } })
    const emptyTextRes = makeRes()
    await onHandler()(makeReq({}), emptyTextRes)
    ok(
      'body 里没有 text：400 + speech-text-required',
      emptyTextRes.status === 400 && emptyTextRes.json?.code === 'speech-text-required',
      emptyTextRes.text.slice(0, 200),
    )

    const longRes = makeRes()
    await onHandler()(makeReq({ text: '字'.repeat(3001) }), longRes)
    ok(
      '文字超 3000：400 + speech-text-too-long',
      longRes.status === 400 && longRes.json?.code === 'speech-text-too-long',
      longRes.text.slice(0, 200),
    )

    const upstreamRes = makeRes()
    await speechRoute({
      runtime: { workOrderRoot: box.workOrderRoot },
      fetchImpl: fakeFetch(() => upstreamFail(401, { error: { message: 'invalid key Bearer sk-live-secret' } })),
    })(makeReq({ text: '念这段' }), upstreamRes)
    ok(
      '上游 401：502 + speech-provider-rejected',
      upstreamRes.status === 502 && upstreamRes.json?.code === 'speech-provider-rejected',
      upstreamRes.text.slice(0, 200),
    )
    ok('上游错误的响应体里没有密钥', !upstreamRes.text.includes('sk-live-secret'), upstreamRes.text.slice(0, 200))

    const badAudioRes = makeRes()
    await speechRoute({
      runtime: { workOrderRoot: box.workOrderRoot },
      fetchImpl: fakeFetch(() => upstreamRawAudio('###')),
    })(makeReq({ text: '念这段' }), badAudioRes)
    ok(
      '上游坏音频：502 + speech-audio-invalid',
      badAudioRes.status === 502 && badAudioRes.json?.code === 'speech-audio-invalid',
      badAudioRes.text.slice(0, 200),
    )

    const noRootRes = makeRes()
    await speechRoute({ runtime: { workOrderRoot: '' }, fetchImpl: fakeFetch(() => upstreamOk(MP3_LIKE)) })(makeReq({ text: '念这段' }), noRootRes)
    ok(
      '没有落盘根：如实 500 而不是假装「没配」',
      noRootRes.status === 500 && noRootRes.json?.ok === false && noRootRes.json?.code === 'bridge-failed',
      noRootRes.text.slice(0, 200),
    )

    const getRes = makeRes()
    await speechRoute({ runtime: { workOrderRoot: box.workOrderRoot } })(makeReq(undefined, { method: 'GET' }), getRes)
    ok('GET 打过来仍被 guard 拦成 405', getRes.status === 405, getRes.text.slice(0, 160))

    const crossRes = makeRes()
    await speechRoute({ runtime: { workOrderRoot: box.workOrderRoot } })(
      makeReq({ text: '念这段' }, { headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' } }),
      crossRes,
    )
    ok('cross-site 仍是 403（没为语音新开绕过）', crossRes.status === 403, crossRes.text.slice(0, 160))

    const badJsonRes = makeRes()
    await speechRoute({ runtime: { workOrderRoot: box.workOrderRoot } })(makeReq('{not json'), badJsonRes)
    ok(
      '坏 JSON：400 + bridge-bad-request',
      badJsonRes.status === 400 && badJsonRes.json?.code === 'bridge-bad-request',
      badJsonRes.text.slice(0, 160),
    )

    // ── 十、/speech-capabilities ────────────────────────────────────────
    const capRes = makeRes()
    await speechCapabilitiesRoute({ runtime: { workOrderRoot: box.workOrderRoot } })(makeReq({}), capRes)
    const cap = capRes.json?.data
    ok('capabilities：200 + 两层信封', capRes.status === 200 && capRes.json?.ok === true && cap?.ok === true, capRes.text.slice(0, 200))
    ok('capabilities：hasApiKey / enabled / configured 都为 true', cap?.hasApiKey === true && cap?.enabled === true && cap?.configured === true, JSON.stringify(cap))
    ok('capabilities：响应文本里没有密钥明文', !capRes.text.includes('sk-live-secret'), capRes.text.slice(0, 200))
    ok('capabilities：voices 8 条、models 2 条', cap?.voices?.length === 8 && cap?.models?.length === 2, String(cap?.voices?.length))
    ok('capabilities：maxTextLength 是 3000', cap?.maxTextLength === 3000, String(cap?.maxTextLength))

    box.write({ speech: { ...DEFAULT_SPEECH } })
    const capOffRes = makeRes()
    await speechCapabilitiesRoute({ runtime: { workOrderRoot: box.workOrderRoot } })(makeReq({}), capOffRes)
    ok(
      'capabilities：没配时 hasApiKey / configured 都是 false',
      capOffRes.json?.data?.hasApiKey === false && capOffRes.json?.data?.configured === false,
      capOffRes.text.slice(0, 200),
    )

    // ── 十一、/settings 的 speech 段 ────────────────────────────────────
    box.write({ speech: { ...DEFAULT_SPEECH } })
    const setHandler = settingsRoute({ runtime: { workOrderRoot: box.workOrderRoot } })

    const savedRes = makeRes()
    await setHandler(makeReq({ speech: { enabled: true, apiKey: 'sk-saved-key', voice: '白桦', rate: 5 } }), savedRes)
    const savedSpeech = savedRes.json?.data?.settings?.speech
    ok('settings：写 speech 成功 200 且 saved=true', savedRes.status === 200 && savedRes.json?.data?.saved === true, savedRes.text.slice(0, 200))
    ok('settings：回包 apiKey 恒为空串 + hasApiKey', savedSpeech?.apiKey === '' && savedSpeech?.hasApiKey === true, JSON.stringify(savedSpeech))
    ok('settings：回包不含明文密钥', !savedRes.text.includes('sk-saved-key'), savedRes.text.slice(0, 200))
    ok('settings：rate 被夹到 2', savedSpeech?.rate === 2, String(savedSpeech?.rate))
    ok('settings：voice 存成白桦', savedSpeech?.voice === '白桦', String(savedSpeech?.voice))
    ok('settings：密钥真的落盘了', box.read().speech.apiKey === 'sk-saved-key', String(box.read().speech.apiKey))

    const keepRes = makeRes()
    await setHandler(makeReq({ speech: { voice: '苏打' } }), keepRes)
    ok(
      'settings：没给 apiKey 时保留旧密钥',
      box.read().speech.apiKey === 'sk-saved-key' && keepRes.json?.data?.settings?.speech?.voice === '苏打',
      String(box.read().speech.apiKey),
    )

    const clearRes = makeRes()
    await setHandler(makeReq({ speech: { clearApiKey: true } }), clearRes)
    ok(
      'settings：clearApiKey 清空密钥',
      box.read().speech.apiKey === '' && clearRes.json?.data?.settings?.speech?.hasApiKey === false,
      String(box.read().speech.apiKey),
    )

    const readBackRes = makeRes()
    await setHandler(makeReq({}), readBackRes)
    ok(
      'settings：只读也不回明文密钥',
      readBackRes.status === 200 && readBackRes.json?.data?.settings?.speech?.apiKey === '',
      readBackRes.text.slice(0, 200),
    )

    const badSpeechRes = makeRes()
    const before = JSON.stringify(box.read())
    await setHandler(makeReq({ speech: 'on' }), badSpeechRes)
    ok(
      'settings：speech 不是对象 → 400 且不写盘',
      badSpeechRes.status === 400 && badSpeechRes.json?.code === 'bridge-bad-request' && JSON.stringify(box.read()) === before,
      badSpeechRes.text.slice(0, 200),
    )
  } finally {
    box.dispose()
  }

  // ── 十二、杂项：语音没顺手拆掉别的导出 ────────────────────────────────
  ok('advanceRoute 仍然导出且可调用', typeof advanceRoute === 'function')
  ok('publicSpeechCapabilities 单独调用也不含明文', !JSON.stringify(publicSpeechCapabilities({ apiKey: 'sk-x' })).includes('sk-x'))

  console.log(lines.join('\n'))
  console.log('\n' + (lines.length - failed) + '/' + lines.length + ' 通过' + (failed ? '，' + failed + ' 条失败' : ''))
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
})
