/**
 * 跨 Workers Isolate 的轻量持久化 KV 辅助层（供 Web 分片上传与 S3 Multipart 共用）。
 *
 * 设计要点：
 * 1. 复用项目已绑定的持久化存储驱动（KV / CFKV / D1 / DO / Blob / MySQL），
 *    无需额外绑定新资源；无持久化后端（如纯内存本地测试）时自动退化为内存 Map。
 * 2. 写入双写 L1 内存缓存与 L2 持久化存储，读取优先 L1、未命中回源 L2，
 *    避免同实例内的重复读取，同时保证跨实例/冷启动后不会 404。
 * 3. 调用方应将「会话元信息」与「单分片记录」分 key 存储，避免 Workers 并发
 *    上传多个分片时发生 read-modify-write 覆盖竞态。
 */
import { getStorageBackend } from "../model/store/backend"

interface CacheEntry {
  raw: string
  expiresAt: number
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000 // 24 小时
const MAX_L1_ENTRIES = 2000
/**
 * 超过此大小的序列化记录（如数 MB 级 buffered 回退分片体）不常驻全局 L1，防止 Worker 128 MB 堆 OOM；
 * 设为 512 KiB 以允许单份顺序流式尾块（256 KiB Base64 ≈ 350 KB）命中同 Isolate L1，
 * 避免紧邻分片间因 KV 最终一致性出现回源 miss（旧尾块在推进到下一片时会被立即删除）。
 */
const MAX_L1_VALUE_CHARS = 512 * 1024

const memoryStore = new Map<string, CacheEntry>()

function pruneMemory(now = Date.now()): void {
  if (memoryStore.size <= MAX_L1_ENTRIES) return
  for (const [k, v] of memoryStore) {
    if (v.expiresAt <= now) memoryStore.delete(k)
  }
  while (memoryStore.size > MAX_L1_ENTRIES) {
    const oldest = memoryStore.keys().next().value
    if (oldest === undefined) break
    memoryStore.delete(oldest)
  }
}

async function resolvePersistentDriver(env?: any) {
  if (!env || typeof env !== "object") return null
  try {
    const { driver } = await getStorageBackend(env)
    if (!driver || driver.name === "memory") return null
    return driver
  } catch {
    return null
  }
}

export async function putSessionJson<T>(
  key: string,
  value: T,
  env?: any,
  ttlMs = DEFAULT_TTL_MS,
): Promise<void> {
  const now = Date.now()
  const envelope = JSON.stringify({
    v: value,
    exp: now + ttlMs,
  })
  const driver = await resolvePersistentDriver(env)
  if (!driver || envelope.length <= MAX_L1_VALUE_CHARS) {
    pruneMemory(now)
    memoryStore.set(key, { raw: envelope, expiresAt: now + ttlMs })
  } else {
    memoryStore.delete(key)
  }

  if (!driver) return
  try {
    await driver.put(key, envelope, env)
  } catch (err) {
    console.warn(`[session-store] persist put failed for ${key}:`, err)
  }
}

export async function getSessionJson<T>(
  key: string,
  env?: any,
  opts: { skipMemory?: boolean } = {},
): Promise<T | null> {
  const now = Date.now()
  if (!opts.skipMemory) {
    const cached = memoryStore.get(key)
    if (cached) {
      if (cached.expiresAt > now) {
        try {
          const parsed = JSON.parse(cached.raw)
          if (!parsed.exp || parsed.exp > now) return parsed.v as T
        } catch {}
      }
      memoryStore.delete(key)
    }
  }

  const driver = await resolvePersistentDriver(env)
  if (!driver) return null
  try {
    const raw = await driver.get(key, env)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed.exp && parsed.exp <= now) {
      await driver.delete(key, env).catch(() => {})
      return null
    }
    if (raw.length <= MAX_L1_VALUE_CHARS) {
      pruneMemory(now)
      memoryStore.set(key, {
        raw,
        expiresAt: parsed.exp || now + DEFAULT_TTL_MS,
      })
    } else {
      memoryStore.delete(key)
    }
    return parsed.v as T
  } catch (err) {
    console.warn(`[session-store] persist get failed for ${key}:`, err)
    return null
  }
}

export async function deleteSessionJson(key: string, env?: any): Promise<void> {
  memoryStore.delete(key)
  const driver = await resolvePersistentDriver(env)
  if (!driver) return
  try {
    await driver.delete(key, env)
  } catch (err) {
    console.warn(`[session-store] persist delete failed for ${key}:`, err)
  }
}

export async function listSessionKeys(
  prefix: string,
  env?: any,
): Promise<string[]> {
  const now = Date.now()
  const keys = new Set<string>()
  for (const [k, v] of memoryStore) {
    if (k.startsWith(prefix)) {
      if (v.expiresAt > now) {
        keys.add(k)
      } else {
        memoryStore.delete(k)
      }
    }
  }

  const driver = await resolvePersistentDriver(env)
  if (driver) {
    try {
      const remoteKeys = await driver.list(prefix, env)
      for (const k of remoteKeys || []) {
        if (k.startsWith(prefix)) keys.add(k)
      }
    } catch (err) {
      console.warn(`[session-store] persist list failed for ${prefix}:`, err)
    }
  }

  return Array.from(keys).sort()
}

/** 仅用于测试：清空 L1 内存缓存以模拟 Workers 跨 Isolate 冷启动 */
export function __clearSessionMemoryForTest(): void {
  memoryStore.clear()
}
