/**
 * 服务层 Multipart 上传会话管理器（支持 Cloudflare Workers 多实例持久化）。
 *
 * 目标：让 TS 后端提供与官方前端 `multipart.ts` 完全一致的 API 契约
 * （/fs/multipart/init | chunk | complete | status），内部桥接到驱动层的
 * createUploadSession / uploadPart / completeUploadSession（会话式分片）。
 *
 * 跨实例一致性设计：
 * - 会话元信息写入 `openlist_mp_meta:<uploadId>`；
 * - 每个已收分片独立写入 `openlist_mp_chunk:<uploadId>:<index>`，彻底消除
 *   前端 3 路并发上传分片落在不同 Isolate 时的读写覆盖竞态；
 * - complete / status 按索引或前缀汇总分片状态，既不惧 KV list 最终一致性，
 *   也能在跨 Isolate / 冷启动时准确恢复会话而不返回 404。
 */
import {
  deleteSessionJson,
  getSessionJson,
  listSessionKeys,
  putSessionJson,
} from "./session-store"

export type MultipartState =
  | "receiving"
  | "completed"
  | "failed_retriable"
  | "failed_permanent"
  | "aborted"

export interface MultipartSession {
  upload_id: string
  state: MultipartState
  attempt: number
  path: string
  size: number
  chunk_size: number
  total_chunks: number
  /** 已收到分片 index 集合（0-based） */
  received: Set<number>
  /** 驱动层 session token（createUploadSession 返回） */
  driver_session: string
  /** 驱动层分片 md5 / etag（complete 时传给 completeUploadSession） */
  partMd5s: (string | undefined)[]
  /** 驱动名 + 存储引用，用于 chunk/complete 时重新 resolve 驱动 */
  storage_driver: string
  /**
   * 会话所有者的用户 id。
   *
   * 安全不变量：分片会话是**用户私有状态**，续传/完成/查询都必须校验所有者。
   */
  owner_id?: number
  /** 创建会话时的用户根目录，用于校验会话未被跨根复用 */
  owner_root?: string
  created_at: number
  error?: string
}

interface PersistedMultipartMeta {
  upload_id: string
  state: MultipartState
  attempt: number
  path: string
  size: number
  chunk_size: number
  total_chunks: number
  driver_session: string
  storage_driver: string
  owner_id?: number
  owner_root?: string
  created_at: number
  error?: string
  /** 秒传完成标记（无需逐片落盘） */
  all_received?: boolean
}

interface PersistedChunkRecord {
  index: number
  partMd5?: string
  size?: number
}

export interface MultipartSnapshot {
  upload_id: string
  state: MultipartState
  attempt: number
  path: string
  size: number
  chunk_size: number
  total_chunks: number
  received: [number, number][]
  received_bytes: number
  frontier: number
  storage_progress: number
  error?: string
}

const META_PREFIX = "openlist_mp_meta:"
const CHUNK_PREFIX = "openlist_mp_chunk:"
const SESSION_TTL_MS = 24 * 60 * 60 * 1000

const sessions = new Map<string, MultipartSession>()

const CHUNK_MIN = 1 * 1024 * 1024 // 1MB
const CHUNK_MAX = 64 * 1024 * 1024 // 64MB
const CHUNK_DEFAULT = 10 * 1024 * 1024 // 10MB

const metaKey = (uploadId: string) => `${META_PREFIX}${uploadId}`
const chunkKey = (uploadId: string, index: number) =>
  `${CHUNK_PREFIX}${uploadId}:${index}`

/** 将前端建议的 chunk_size clamp 到 [1MB, min(64MB, maxPartBytes)] */
export function clampChunkSize(raw: number, maxPartBytes?: number): number {
  const ceiling =
    maxPartBytes && Number.isFinite(maxPartBytes) && maxPartBytes >= CHUNK_MIN
      ? Math.min(CHUNK_MAX, Math.floor(maxPartBytes))
      : CHUNK_MAX
  if (!Number.isFinite(raw) || raw <= 0) {
    return Math.min(CHUNK_DEFAULT, ceiling)
  }
  return Math.min(ceiling, Math.max(CHUNK_MIN, Math.floor(raw)))
}

/** 区间数组 → 有序区间列表（合并相邻） */
function intervalsOf(set: Set<number>): [number, number][] {
  const arr = Array.from(set).sort((a, b) => a - b)
  if (arr.length === 0) return []
  const out: [number, number][] = []
  let start = arr[0]
  let end = arr[0]
  for (let i = 1; i < arr.length; i++) {
    if (arr[i] === end + 1) {
      end = arr[i]
    } else {
      out.push([start, end])
      start = end = arr[i]
    }
  }
  out.push([start, end])
  return out
}

export function snapshot(s: MultipartSession): MultipartSnapshot {
  const intervals = intervalsOf(s.received)
  let receivedBytes = 0
  for (const idx of s.received) {
    const isLast = idx === s.total_chunks - 1
    const len = isLast ? Math.max(0, s.size - idx * s.chunk_size) : s.chunk_size
    receivedBytes += len
  }
  // frontier：连续已收的最大 index + 1（驱动顺序写入进度）
  let frontier = 0
  for (let i = 0; i < s.total_chunks; i++) {
    if (!s.received.has(i)) break
    frontier = i + 1
  }
  const storageProgress =
    s.total_chunks > 0
      ? Math.floor((s.received.size / s.total_chunks) * 100)
      : 0
  return {
    upload_id: s.upload_id,
    state: s.state,
    attempt: s.attempt,
    path: s.path,
    size: s.size,
    chunk_size: s.chunk_size,
    total_chunks: s.total_chunks,
    received: intervals,
    received_bytes: receivedBytes,
    frontier,
    storage_progress: storageProgress,
    error: s.error,
  }
}

function serializeMeta(s: MultipartSession): PersistedMultipartMeta {
  return {
    upload_id: s.upload_id,
    state: s.state,
    attempt: s.attempt,
    path: s.path,
    size: s.size,
    chunk_size: s.chunk_size,
    total_chunks: s.total_chunks,
    driver_session: s.driver_session,
    storage_driver: s.storage_driver,
    owner_id: s.owner_id,
    owner_root: s.owner_root,
    created_at: s.created_at,
    error: s.error,
    all_received:
      s.state === "completed" && s.received.size >= s.total_chunks,
  }
}

function hydrateMeta(meta: PersistedMultipartMeta): MultipartSession {
  const received = new Set<number>()
  if (meta.all_received) {
    for (let i = 0; i < meta.total_chunks; i++) received.add(i)
  }
  return {
    upload_id: meta.upload_id,
    state: meta.state,
    attempt: meta.attempt,
    path: meta.path,
    size: meta.size,
    chunk_size: meta.chunk_size,
    total_chunks: meta.total_chunks,
    received,
    driver_session: meta.driver_session,
    partMd5s: new Array(meta.total_chunks).fill(undefined),
    storage_driver: meta.storage_driver,
    owner_id: meta.owner_id,
    owner_root: meta.owner_root,
    created_at: meta.created_at,
    error: meta.error,
  }
}

/**
 * 从持久化层补齐某个会话的分片记录。
 * 按确切分片下标直读（而非仅依赖 KV list），避免 Cloudflare KV list 最终一致性漏片。
 */
export async function hydrateSessionChunks(
  session: MultipartSession,
  env?: any,
  opts: { forceRemote?: boolean } = {},
): Promise<MultipartSession> {
  if (!env) return session
  const reads: Promise<void>[] = []
  for (let i = 0; i < session.total_chunks; i++) {
    if (!opts.forceRemote && session.received.has(i)) continue
    const idx = i
    reads.push(
      getSessionJson<PersistedChunkRecord>(chunkKey(session.upload_id, idx), env, {
        skipMemory: opts.forceRemote,
      }).then((rec) => {
        if (rec) {
          session.received.add(idx)
          if (rec.partMd5 !== undefined) {
            session.partMd5s[idx] = rec.partMd5
          }
        }
      }),
    )
  }
  if (reads.length > 0) {
    await Promise.all(reads)
  }
  return session
}

export function getSession(uploadId: string): MultipartSession | undefined {
  return sessions.get(uploadId)
}

/**
 * 异步加载会话：优先命中进程内 L1，未命中时从持久化存储恢复（Workers 跨 Isolate）。
 */
export async function loadSession(
  uploadId: string,
  env?: any,
  opts: { withChunks?: boolean; forceRemote?: boolean } = {},
): Promise<MultipartSession | undefined> {
  if (!uploadId) return undefined
  let session = opts.forceRemote ? undefined : sessions.get(uploadId)
  if (!session) {
    const meta = await getSessionJson<PersistedMultipartMeta>(
      metaKey(uploadId),
      env,
      { skipMemory: opts.forceRemote },
    )
    if (!meta) return undefined
    session = hydrateMeta(meta)
    sessions.set(uploadId, session)
  }
  if (opts.withChunks) {
    await hydrateSessionChunks(session, env, { forceRemote: opts.forceRemote })
  }
  return session
}

/**
 * 查找同 owner + path + size 的未完成会话（用于断点续传）。
 *
 * `ownerId` 必填：会话必须按所有者隔离，否则不同用户会共享同一上传会话。
 */
export function findReceivingSession(
  path: string,
  size: number,
  ownerId?: number,
): MultipartSession | undefined {
  if (ownerId === undefined) return undefined
  for (const s of sessions.values()) {
    if (s.owner_id !== ownerId) continue
    if (
      s.path === path &&
      s.size === size &&
      (s.state === "receiving" || s.state === "failed_retriable")
    ) {
      return s
    }
  }
  return undefined
}

export async function findReceivingSessionAsync(
  path: string,
  size: number,
  ownerId: number | undefined,
  env?: any,
): Promise<MultipartSession | undefined> {
  if (ownerId === undefined) return undefined
  const local = findReceivingSession(path, size, ownerId)
  if (local) {
    await hydrateSessionChunks(local, env)
    return local
  }
  if (!env) return undefined
  const keys = await listSessionKeys(META_PREFIX, env)
  for (const k of keys) {
    const meta = await getSessionJson<PersistedMultipartMeta>(k, env)
    if (!meta) continue
    if (
      meta.owner_id === ownerId &&
      meta.path === path &&
      meta.size === size &&
      (meta.state === "receiving" || meta.state === "failed_retriable")
    ) {
      const session = hydrateMeta(meta)
      await hydrateSessionChunks(session, env)
      sessions.set(session.upload_id, session)
      return session
    }
  }
  return undefined
}

export function putSession(s: MultipartSession): void {
  sessions.set(s.upload_id, s)
}

export async function saveSession(
  s: MultipartSession,
  env?: any,
): Promise<void> {
  sessions.set(s.upload_id, s)
  await putSessionJson(metaKey(s.upload_id), serializeMeta(s), env, SESSION_TTL_MS)
}

/** 写入单个分片记录（独立 key，并发无冲突） */
export async function recordSessionChunk(
  s: MultipartSession,
  index: number,
  partMd5: string | undefined,
  env?: any,
): Promise<void> {
  s.received.add(index)
  if (partMd5 !== undefined) s.partMd5s[index] = partMd5
  sessions.set(s.upload_id, s)
  await putSessionJson<PersistedChunkRecord>(
    chunkKey(s.upload_id, index),
    { index, partMd5 },
    env,
    SESSION_TTL_MS,
  )
}

export function deleteSession(uploadId: string): void {
  sessions.delete(uploadId)
}

export async function removeSession(
  uploadId: string,
  totalChunks = 0,
  env?: any,
): Promise<void> {
  const existing = sessions.get(uploadId)
  const count = Math.max(totalChunks, existing?.total_chunks || 0)
  sessions.delete(uploadId)
  const deletes: Promise<void>[] = [deleteSessionJson(metaKey(uploadId), env)]
  for (let i = 0; i < count; i++) {
    deletes.push(deleteSessionJson(chunkKey(uploadId, i), env))
  }
  await Promise.all(deletes)
}

/** 生成 upload_id */
export function newUploadId(): string {
  const rnd =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36)
  return `mp_${rnd}`
}

/** 清理过期的 completed / aborted 会话（简单防内存泄漏） */
export function pruneSessions(maxAgeMs = 60 * 60 * 1000): void {
  const now = Date.now()
  for (const [id, s] of sessions) {
    if (
      (s.state === "completed" || s.state === "aborted") &&
      now - s.created_at > maxAgeMs
    ) {
      sessions.delete(id)
    }
  }
}

/** 仅用于测试：清空进程内 L1 会话表以模拟 Workers 跨实例切换 */
export function __clearMultipartMemoryForTest(): void {
  sessions.clear()
}
