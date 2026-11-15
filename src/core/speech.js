/**
 * 语音合成（TTS）的宿主侧实现 —— 形状照 `dsh-plugin-xiaomi-mimo-tts` 的接入方式，但不照抄它那一堆供应商。
 *
 * 边界（写给下一个改它的人）：
 *   - **零依赖**：只用 `node:buffer` 与全局 `fetch`，`package.json` 的 dependencies 必须还是 `{}`；
 *   - **只认小米一家**：`provider: 'browser'` 是客户端用 `window.speechSynthesis` 兜底的档，
 *     宿主侧没有对应的云端引擎，所以这里如实回「没配好」，不假装能合成；
 *   - **密钥不外泄**：所有回给调用方的 message 都过 `safeSpeechError`，
 *     `publicSpeechCapabilities` 只回 `hasApiKey` 布尔，永远不回明文；
 *   - **不自己记账定时器**：超时用 `AbortSignal.timeout`，体积超限用 `reader.cancel()`。
 *
 * 常量在这里定义一次，客户端 `client.js` 另存一份同名同值 —— 两边靠契约对齐，不共享模块
 * （客户端不能 import 宿主的 node 侧文件）。
 */

import { Buffer } from 'node:buffer'

/** 一次最多朗读多少字符（客户端与宿主同一个上限）。 */
export const SPEECH_TEXT_MAX = 3000

/** 本次朗读的语气/情绪说明最多多少字符（只影响这一次，不写回设置）。 */
export const SPEECH_INSTRUCTION_MAX = 200

/** 合成回来的音频字节上限（24 MiB，够读一篇长文）。 */
export const SPEECH_MAX_AUDIO_BYTES = 24 * 1024 * 1024

/** 上游响应体上限：base64 之后大约是原始字节的 4/3，另留 64 KiB 给 JSON 外壳。 */
export const SPEECH_MAX_RESPONSE_BYTES = Math.ceil((SPEECH_MAX_AUDIO_BYTES * 4) / 3) + 64 * 1024

/** 宿主侧等上游的超时（毫秒）。客户端那侧是 45 s：它要等网络 + 播放准备。 */
export const SPEECH_TIMEOUT_MS = 30000

/** 可选音色（8 条，value 就是小米 API 认的 voice 名）。 */
export const SPEECH_VOICES = Object.freeze([
  Object.freeze({ value: '冰糖', label: '冰糖', summary: '活泼少女' }),
  Object.freeze({ value: '茉莉', label: '茉莉', summary: '知性女声' }),
  Object.freeze({ value: '苏打', label: '苏打', summary: '阳光少年' }),
  Object.freeze({ value: '白桦', label: '白桦', summary: '成熟男声' }),
  Object.freeze({ value: 'Mia', label: 'Mia', summary: 'Lively girl' }),
  Object.freeze({ value: 'Chloe', label: 'Chloe', summary: 'Witty Grace' }),
  Object.freeze({ value: 'Milo', label: 'Milo', summary: 'Sunny boy' }),
  Object.freeze({ value: 'Dean', label: 'Dean', summary: 'Steady Gentle' }),
])

/** 可选模型：标准版与音色设计版。 */
export const SPEECH_MODELS = Object.freeze(['mimo-v2.5-tts', 'mimo-v2.5-tts-voicedesign'])

/** 可选的引擎：`xiaomi` 走云端，`browser` 走浏览器自带的 `speechSynthesis`。 */
export const SPEECH_PROVIDERS = Object.freeze(['xiaomi', 'browser'])

/** 小米 chat/completions 端点（baseURL 可覆盖，默认这一条）。 */
export const SPEECH_DEFAULT_BASE_URL = 'https://api.xiaomimimo.com/v1'

/** 设置的默认值。`apiKey` 为空 = 没配，`speechConfigured()` 会返回 false。 */
export const DEFAULT_SPEECH = Object.freeze({
  enabled: false,
  autoPlay: false,
  provider: 'xiaomi',
  apiKey: '',
  baseURL: SPEECH_DEFAULT_BASE_URL,
  model: 'mimo-v2.5-tts',
  voice: '冰糖',
  instruction: '',
  rate: 1,
  volume: 1,
})

/** 错误码 → HTTP 状态。全部由 `speechRoute` 用，别处别另写一张表。 */
export const SPEECH_HTTP_STATUS = Object.freeze({
  'speech-bad-request': 400,
  'speech-text-required': 400,
  'speech-text-too-long': 400,
  'speech-disabled': 409,
  'speech-not-configured': 409,
  'speech-provider-rejected': 502,
  'speech-provider-failed': 502,
  'speech-audio-invalid': 502,
})

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function round2(value) {
  return Math.round(value * 100) / 100
}

function clamp(value, min, max, fallback) {
  const number = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(number)) return fallback
  return round2(Math.min(max, Math.max(min, number)))
}

function pickFrom(list, value, fallback) {
  const wanted = typeof value === 'string' ? value.trim() : ''
  return list.includes(wanted) ? wanted : fallback
}

/**
 * 把任意形状的 `speech` 归一成完整对象：缺键补默认，越界夹紧，白名单外回默认。
 *
 * 每次返回**新对象**（默认对象是 frozen 的，直接返回会让调用方改坏常量）。
 *
 * @param {unknown} raw
 * @returns {{ enabled: boolean, autoPlay: boolean, provider: string, apiKey: string, baseURL: string,
 *   model: string, voice: string, instruction: string, rate: number, volume: number }}
 */
export function normalizeSpeech(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const baseURL = text(source.baseURL)
  return {
    enabled: source.enabled === true,
    autoPlay: source.autoPlay === true,
    provider: pickFrom(SPEECH_PROVIDERS, source.provider, DEFAULT_SPEECH.provider),
    apiKey: text(source.apiKey),
    baseURL: baseURL === '' ? SPEECH_DEFAULT_BASE_URL : baseURL,
    model: pickFrom(SPEECH_MODELS, source.model, DEFAULT_SPEECH.model),
    voice: pickFrom(SPEECH_VOICES.map((item) => item.value), source.voice, DEFAULT_SPEECH.voice),
    instruction: text(source.instruction).slice(0, SPEECH_INSTRUCTION_MAX),
    rate: clamp(source.rate, 0.5, 2, DEFAULT_SPEECH.rate),
    volume: clamp(source.volume, 0, 1, DEFAULT_SPEECH.volume),
  }
}

/**
 * 「现在能不能合成」：开关打开且填了密钥。`provider` 不在这里判 ——
 * `browser` 档也能「用」，只是宿主侧合成不了（由 `synthesizeSpeech` 如实说明）。
 *
 * @param {object} speech
 * @returns {boolean}
 */
export function speechConfigured(speech) {
  const normalized = normalizeSpeech(speech)
  return normalized.enabled === true && normalized.apiKey !== ''
}

/**
 * 给客户端的能力清单 —— **永远不含 apiKey 明文**，只回 `hasApiKey` 布尔。
 *
 * @param {object} speech
 * @returns {object}
 */
export function publicSpeechCapabilities(speech) {
  const normalized = normalizeSpeech(speech)
  return {
    ok: true,
    enabled: normalized.enabled,
    configured: speechConfigured(normalized),
    provider: normalized.provider,
    model: normalized.model,
    voice: normalized.voice,
    voices: SPEECH_VOICES.map((item) => ({ value: item.value, label: item.label, summary: item.summary })),
    models: [...SPEECH_MODELS],
    hasApiKey: normalized.apiKey !== '',
    maxTextLength: SPEECH_TEXT_MAX,
  }
}

/**
 * 拼小米 chat/completions 的 `messages`。
 *
 * 反直觉但必须这样（照那个插件的实测）：**要朗读的正文放 `assistant`**，
 * `instruction`（语气/情绪）放 `user`，且 user 在前。写反了模型会「回答」这段文字，
 * 而不是把这段文字念出来。
 *
 * @param {object} speech
 * @param {string} text
 * @returns {Array<{ role: string, content: string }>}
 */
export function requestMessages(speech, content) {
  const instruction = text(speech && speech.instruction).slice(0, SPEECH_INSTRUCTION_MAX)
  const body = typeof content === 'string' ? content : ''
  const messages = []
  if (instruction !== '') messages.push({ role: 'user', content: instruction })
  messages.push({ role: 'assistant', content: body })
  return messages
}

/**
 * 从上游错误体里取一句能给人看的话。
 *
 * 四种输入：`error` 是字符串 → 原样；`error` 是对象 → `.message`；
 * 顶层 `message` → 用它；都没有 → `小米语音合成失败（HTTP <status>）`。
 *
 * @param {number} status
 * @param {unknown} parsed
 * @returns {string}
 */
export function apiErrorMessage(status, parsed) {
  const body = parsed && typeof parsed === 'object' ? parsed : {}
  if (typeof body.error === 'string' && body.error.trim() !== '') return body.error.trim()
  if (body.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim() !== '') {
    return body.error.message.trim()
  }
  if (typeof body.message === 'string' && body.message.trim() !== '') return body.message.trim()
  return '小米语音合成失败（HTTP ' + String(status) + '）'
}

/**
 * 把一段文字清成「适合念出来」的样子：代码块整块删掉、表格行删掉、URL 删掉，
 * 行内反引号/井号/列表符号去掉，Markdown 图片与链接只留文字，多空白折叠。
 *
 * @param {string} value
 * @returns {string}
 */
export function cleanForSpeech(value) {
  if (typeof value !== 'string' || value === '') return ''
  let out = value.replace(/\r\n?/g, '\n')
  out = out.replace(/```[\s\S]*?```/g, ' ')
  out = out.replace(/~~~[\s\S]*?~~~/g, ' ')
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  out = out.replace(/`([^`]*)`/g, '$1')
  out = out.split('\n').filter((line) => !/^\s*\|.*\|\s*$/.test(line)).join('\n')
  out = out.replace(/^\s{0,3}#{1,6}\s*/gm, '')
  out = out.replace(/^\s{0,3}[-*+]\s+/gm, '')
  out = out.replace(/^\s{0,3}\d+[.)]\s+/gm, '')
  out = out.replace(/\bhttps?:\/\/\S+/gi, ' ')
  out = out.replace(/[ \t]+/g, ' ')
  out = out.replace(/\n{3,}/g, '\n\n')
  return out.trim()
}

/**
 * 按句末标点与换行切段，单段超长再硬切。客户端兜底与测试都按这个形状来。
 *
 * @param {string} value
 * @param {number} [limit]
 * @returns {string[]}
 */
export function chunkText(value, limit = SPEECH_TEXT_MAX) {
  const max = Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : SPEECH_TEXT_MAX
  const source = typeof value === 'string' ? value.trim() : ''
  if (source === '') return []
  if (source.length <= max) return [source]

  const chunks = []
  let buffer = ''
  const pieces = source.split(/(?<=[。！？；\n])/)
  for (const piece of pieces) {
    if (piece === '') continue
    if (piece.length > max) {
      if (buffer !== '') {
        chunks.push(buffer)
        buffer = ''
      }
      for (let index = 0; index < piece.length; index += max) chunks.push(piece.slice(index, index + max))
      continue
    }
    if (buffer.length + piece.length > max) {
      chunks.push(buffer)
      buffer = piece
    } else {
      buffer += piece
    }
  }
  if (buffer !== '') chunks.push(buffer)
  return chunks
}

/** 头部像不像音频：MP3（ID3 或 0xFFEx 帧同步）或 WAV（RIFF....WAVE）。 */
function hasAudioMagic(buffer) {
  if (buffer.byteLength >= 3 && buffer.toString('utf8', 0, 3) === 'ID3') return true
  if (buffer.byteLength >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true
  if (buffer.byteLength >= 12 && buffer.toString('utf8', 0, 4) === 'RIFF' && buffer.toString('utf8', 8, 12) === 'WAVE') return true
  return false
}

/**
 * 把上游给的 base64 解成音频字节，并在这里一次性把「像不像音频」判掉。
 *
 * 四条都要过，任何一条不过都是 `speech-audio-invalid`：
 *   - 严格 base64（字符集 + 长度 4 的倍数 + 补位）；
 *   - 解出来的字节数与 base64 声明的一致；
 *   - 字节数不超过 `limit`；
 *   - 头部是 MP3 / WAV。
 *
 * @param {unknown} base64
 * @param {number} [limit]
 * @returns {{ ok: true, data: Buffer } | { ok: false, code: string, message: string }}
 */
export function decodeCompleteAudio(base64, limit = SPEECH_MAX_AUDIO_BYTES) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : SPEECH_MAX_AUDIO_BYTES
  const invalid = (message) => ({ ok: false, code: 'speech-audio-invalid', message })
  if (typeof base64 !== 'string') return invalid('上游没有返回音频数据。')
  const compact = base64.replace(/\s+/g, '')
  if (compact === '') return invalid('上游返回的音频是空的。')
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return invalid('上游返回的音频不是合法 base64（长度或字符集对不上）。')
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  const expected = (compact.length / 4) * 3 - padding
  if (expected <= 0) return invalid('上游返回的音频是空的。')
  if (expected > max) return invalid('上游返回的音频有 ' + expected + ' 字节，超过 ' + max + ' 字节上限。')
  const buffer = Buffer.from(compact, 'base64')
  if (buffer.byteLength !== expected) {
    return invalid('上游返回的音频长度对不上：base64 说 ' + expected + ' 字节，解出来 ' + buffer.byteLength + ' 字节。')
  }
  if (!hasAudioMagic(buffer)) return invalid('上游返回的字节不是音频（没有 MP3 / WAV 头）。')
  return { ok: true, data: buffer }
}

/**
 * 脱敏：先把已知密钥逐个替换成 `[redacted]`，再用正则兜住 `Bearer xxx` / `Authorization: xxx`
 * 这类「密钥没登记但形状对」的泄漏，最后截到 500 字符。
 *
 * @param {unknown} value 字符串或 Error
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function safeSpeechError(value, secrets = []) {
  const raw = value instanceof Error ? value.message : String(value ?? '')
  let out = raw
  for (const secret of Array.isArray(secrets) ? secrets : []) {
    const trimmed = typeof secret === 'string' ? secret.trim() : ''
    if (trimmed === '') continue
    out = out.split(trimmed).join('[redacted]')
  }
  out = out.replace(/(?:Bearer\s+\S+|(?:X-Api-Key|authorization)\s*[:=]\s*\S+)/giu, '[redacted]')
  return out.length > 500 ? out.slice(0, 500) + '…' : out
}

/** 逐块读响应体并封顶；超了立刻 `reader.cancel()`（= 中止这次下载），返回 `tooLarge`。 */
async function readCappedBody(response, limit) {
  const body = response && response.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let size = 0
    for (;;) {
      const step = await reader.read()
      if (step.done === true) break
      const value = step.value
      size += value && typeof value.byteLength === 'number' ? value.byteLength : 0
      if (size > limit) {
        try {
          await reader.cancel()
        } catch {
          // 取消本身失败不重要：这一趟已经作废，下面按 tooLarge 回。
        }
        return { ok: false, tooLarge: true }
      }
      chunks.push(Buffer.from(value))
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
  }
  const raw = await response.text()
  if (Buffer.byteLength(raw, 'utf8') > limit) return { ok: false, tooLarge: true }
  return { ok: true, text: raw }
}

/**
 * 合成一次语音。**不打日志、不落盘、不缓存** —— 它只把字节交回去，由路由层写出。
 *
 * 顺序说明（为什么先查文字再查开关）：文字为空/超长是**请求本身**错了，
 * 与「语音开没开」无关；先查它，客户端拿到的是「你这段字有问题」而不是「功能没开」。
 *
 * @param {object} speech 设置里的 speech 段（未归一也行）
 * @param {{ text?: string, voice?: string, instruction?: string }} request
 * @param {{ fetchImpl?: Function }} [options] `fetchImpl` 只为测试注入
 * @returns {Promise<
 *   { ok: true, data: Buffer, format: 'mp3', contentType: 'audio/mpeg', provider: 'xiaomi', voice: string } |
 *   { ok: false, code: string, message: string }>}
 */
export async function synthesizeSpeech(speech, request = {}, options = {}) {
  const settings = normalizeSpeech(speech)
  const body = request && typeof request === 'object' ? request : {}
  const content = text(body.text)
  if (content === '') return { ok: false, code: 'speech-text-required', message: '要朗读的文字是空的。' }
  if (content.length > SPEECH_TEXT_MAX) {
    return {
      ok: false,
      code: 'speech-text-too-long',
      message: '要朗读的文字太长了（' + content.length + ' 字符），一次最多 ' + SPEECH_TEXT_MAX + ' 字符。',
    }
  }
  if (settings.enabled !== true) {
    return { ok: false, code: 'speech-disabled', message: '语音还没打开：在 Butler 设置里把语音开关打开再试。' }
  }
  if (settings.provider !== 'xiaomi') {
    return {
      ok: false,
      code: 'speech-not-configured',
      message: '当前引擎是「' + settings.provider + '」：它只在浏览器里合成，宿主侧没有可用引擎。',
    }
  }
  if (settings.apiKey === '') {
    return { ok: false, code: 'speech-not-configured', message: '还没填小米语音的 API Key：填好之后宿主才能合成语音。' }
  }

  const voice = pickFrom(SPEECH_VOICES.map((item) => item.value), body.voice, settings.voice)
  const instruction = text(body.instruction).slice(0, SPEECH_INSTRUCTION_MAX)
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return { ok: false, code: 'speech-provider-failed', message: '这台机器上没有 fetch，合成不了语音。' }
  }

  const endpoint = settings.baseURL.replace(/\/+$/, '') + '/chat/completions'
  const payload = {
    model: settings.model,
    messages: requestMessages({ ...settings, instruction }, content),
    audio: { format: 'mp3', voice },
    stream: false,
  }

  let response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + settings.apiKey,
        'content-type': 'application/json',
        'user-agent': 'dsh-butler',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SPEECH_TIMEOUT_MS),
    })
  } catch (error) {
    return { ok: false, code: 'speech-provider-failed', message: '连不上语音服务：' + safeSpeechError(error, [settings.apiKey]) }
  }

  if (!response || response.ok !== true) {
    const status = response && Number.isFinite(response.status) ? response.status : 0
    let parsed = null
    try {
      parsed = await response.json()
    } catch {
      parsed = null
    }
    const detail = apiErrorMessage(status, parsed)
    return { ok: false, code: 'speech-provider-rejected', message: safeSpeechError(detail, [settings.apiKey]) }
  }

  let read
  try {
    read = await readCappedBody(response, SPEECH_MAX_RESPONSE_BYTES)
  } catch (error) {
    return { ok: false, code: 'speech-provider-failed', message: '读不到语音服务返回的内容：' + safeSpeechError(error, [settings.apiKey]) }
  }
  if (read.ok !== true) {
    return {
      ok: false,
      code: 'speech-audio-invalid',
      message: '语音服务返回的内容超过 ' + SPEECH_MAX_RESPONSE_BYTES + ' 字节上限，已中止下载。',
    }
  }

  let parsed = null
  try {
    parsed = JSON.parse(read.text)
  } catch {
    return { ok: false, code: 'speech-audio-invalid', message: '语音服务返回的不是 JSON。' }
  }

  const audio = parsed?.choices?.[0]?.message?.audio?.data
  const decoded = decodeCompleteAudio(audio, SPEECH_MAX_AUDIO_BYTES)
  if (decoded.ok !== true) return decoded
  return { ok: true, data: decoded.data, format: 'mp3', contentType: 'audio/mpeg', provider: 'xiaomi', voice }
}
