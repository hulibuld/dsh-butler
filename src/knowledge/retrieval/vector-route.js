/**
 * 向量路：三路里**唯一可能不存在**的那一路。
 *
 * 它需要一个 embedding 服务（本地模型或远端 API），而另两路：
 *   FTS  只要 node:sqlite，Node 22.19+ 自带
 *   结构化  只要一份内存数组
 * 所以「知识库未接入」这个判断**不能挂在向量路上** —— 向量路没装是常态，
 * 不是故障。它没装时三态里报 `not_available`，另两路照常出结果，
 * 融合层不需要特殊分支（缺席那路不贡献项、不补 0）。
 *
 * 本模块只做**适配**，不实现 embedding。
 * 原因：embedding 的实现（模型、维度、归一化、批大小）是部署决定，
 * 写死在 src/ 里会让"换一个 embedding 后端"变成改源码。
 * 这里定的是**契约**：给我什么形状，我回什么形状。
 *
 * 契约（`embedder`）：
 *   embed(texts: string[]): Promise<number[][]>   —— 与 texts 等长，每项是向量
 * 没有 embedder、或它抛错、或返回形状不对 → 这一路报 `not_available`，
 * 不抛、不让整次检索失败。
 */

export const VECTOR_ROUTE = 'semantic'

/**
 * 探一个 embedder 像不像 embedder。
 *
 * 认一个名字（`embed`），不认三个 —— 与 probeRetriever 认三个名字的理由不同：
 * 那个是宿主侧的既有实现，名字不由我们定；这个是我们自己定义的契约，
 * 多认一个名字只会让"契约"变成"猜"。
 * @param {unknown} candidate
 * @returns {boolean}
 */
export function hasEmbedder(candidate) {
  return Boolean(candidate) && typeof candidate === 'object' && typeof candidate.embed === 'function'
}

/** 余弦相似度。零向量返回 0 而不是 NaN —— NaN 会污染排序比较器，让整列乱序。 */
export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/**
 * 查这一路。
 *
 * @param {object} input
 * @param {object} [input.embedder] 有 embed() 的实例；没有就报 not_available
 * @param {object[]} [input.chunks] 候选集，每项需带 `docId` / `collection` / `text`
 *                                与（可选）`embedding`；没有 embedding 就现场算
 * @param {{ query: string, collections: string[], topK?: number }} input.spec
 * @param {number} [input.minScore] 低于此分不进结果。默认 0（不过滤），
 *                                 因为余弦的可用阈值取决于模型，写死会误杀
 * @returns {Promise<{ route: string, status: 'ran'|'ran_empty'|'not_available', hits: object[], reason?: string, skippedOutOfScope: number }>}
 *
 * `skippedOutOfScope` 的语义见 structured-route.js 的 JSDoc：它数的是
 * 「候选集里本来有、但域白名单不收」的条目（排序之前挡掉的），
 * 与融合层融合之后挡掉的 `droppedOutOfScope` 是两个数，不能相加。
 */
export async function searchVector(input = {}) {
  const spec = input.spec && typeof input.spec === 'object' ? input.spec : {}
  const query = typeof spec.query === 'string' ? spec.query.trim() : ''
  const collections = Array.isArray(spec.collections)
    ? spec.collections.filter((item) => typeof item === 'string' && item !== '')
    : []
  const topK = Number.isInteger(spec.topK) && spec.topK > 0 ? spec.topK : 8
  const minScore = typeof input.minScore === 'number' ? input.minScore : 0

  // 上游跳过数是**候选集的属性**，与这一路能不能跑无关：
  // 没有 embedder 时这一路照样能回答「候选集里有多少条不归我查」——
  // 报 0 会让人以为候选集干净，而真相是根本没数。
  const allChunks = (Array.isArray(input.chunks) ? input.chunks : []).filter(
    (chunk) => chunk && typeof chunk === 'object' && typeof chunk.docId === 'string' && chunk.docId !== '',
  )
  const skippedOutOfScope = allChunks.length - allChunks.filter((chunk) => collections.includes(chunk.collection)).length

  if (!hasEmbedder(input.embedder)) {
    return {
      route: VECTOR_ROUTE,
      status: 'not_available',
      hits: [],
      skippedOutOfScope,
      reason: '没有 embedding 后端（embedder 未注入）：这一路不可用，另两路照常',
    }
  }
  if (query === '' || collections.length === 0) {
    return { route: VECTOR_ROUTE, status: 'ran_empty', hits: [], skippedOutOfScope: 0 }
  }

  const candidates = allChunks.filter((chunk) => collections.includes(chunk.collection))
  if (candidates.length === 0) {
    return { route: VECTOR_ROUTE, status: 'ran_empty', hits: [], skippedOutOfScope }
  }

  let queryVector
  try {
    const embedded = await input.embedder.embed([query])
    if (!Array.isArray(embedded) || !Array.isArray(embedded[0])) {
      return {
        route: VECTOR_ROUTE,
        status: 'not_available',
        hits: [],
        skippedOutOfScope,
        reason: 'embedder.embed 返回的形状不对（期望 number[][]）：这一路跳过，另两路照常',
      }
    }
    queryVector = embedded[0]
  } catch (error) {
    return {
      route: VECTOR_ROUTE,
      status: 'not_available',
      hits: [],
      skippedOutOfScope,
      reason: 'embedder 抛错：' + (error instanceof Error ? error.message : String(error)),
    }
  }

  // 缺 embedding 的候选现场补算。一次批量，不逐条 await —— 逐条会把 N 次往返串起来。
  const needEmbedding = candidates.filter((chunk) => !Array.isArray(chunk.embedding))
  if (needEmbedding.length > 0) {
    try {
      const vectors = await input.embedder.embed(needEmbedding.map((chunk) => String(chunk.text ?? '')))
      if (!Array.isArray(vectors) || vectors.length !== needEmbedding.length) {
        return {
          route: VECTOR_ROUTE,
          status: 'not_available',
          hits: [],
          skippedOutOfScope,
          reason: 'embedder.embed 返回条数与候选不符：这一路跳过，另两路照常',
        }
      }
      needEmbedding.forEach((chunk, index) => {
        chunk.embedding = vectors[index]
      })
    } catch (error) {
      return {
        route: VECTOR_ROUTE,
        status: 'not_available',
        hits: [],
        skippedOutOfScope,
        reason: 'embedder 补算候选向量时抛错：' + (error instanceof Error ? error.message : String(error)),
      }
    }
  }

  const scored = candidates
    .map((chunk) => ({ chunk, score: cosine(queryVector, chunk.embedding) }))
    .filter((item) => item.score >= minScore)

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    return a.chunk.docId < b.chunk.docId ? -1 : a.chunk.docId > b.chunk.docId ? 1 : 0
  })

  const hits = scored.slice(0, topK).map(({ chunk, score }) => ({
    docId: chunk.docId,
    collection: chunk.collection,
    title: chunk.title,
    text: chunk.text,
    route: VECTOR_ROUTE,
    score,
  }))

  return { route: VECTOR_ROUTE, status: hits.length === 0 ? 'ran_empty' : 'ran', hits, skippedOutOfScope }
}
