import { Hono } from "hono"
import { authUserFromReq } from "./auth"
import { getUserFromContext } from "./middlewares"
import {
  personalBuckets,
  readProfile,
  writeProfile,
  type S3BucketMapping,
} from "../internal/model/s3_profile"

import { getDb, saveDb, resolvePath } from "../internal/model/db"
import {
  copyItems,
  flushPendingDriverState,
  getDriver,
  getItem,
  listItems,
  makeDirectory,
  putItem,
  removeItems,
} from "../internal/op/storage"
import { safeErrorMessage } from "../pkg/errs"
import { getTrustedHosts } from "../pkg/http"
import { appendDownloadSignToRawUrl } from "../pkg/sign"
import { getUploadSizeLimit } from "../pkg/upload-limit"
import {
  canRemove,
  canWrite,
  getActualPath,
  isAdmin,
  isGeneral,
  isWithinUserRoot,
} from "../pkg/permission"
import {
  canAccess,
  canWrite as canWriteMeta,
  canWriteContentBypassUserPerms,
  getNearestMeta,
} from "../pkg/meta"
import type { Meta } from "../pkg/meta"
import { md5, md5Bytes } from "../internal/seed/hashers"
import { sha256Hex } from "../drivers/s3/sigv4"
import {
  deleteSessionJson,
  getSessionJson,
  listSessionKeys,
  putSessionJson,
} from "../internal/upload/session-store"
import { contentTypeForPath } from "./proxy_request"
import { safeProxyFetch } from "./raw"
import {
  decodeAwsChunkedBody,
  EMPTY_PAYLOAD_SHA256,
  hasSigV4Auth,
  isAwsChunkedPayload,
  verifySigV4Request,
} from "./s3-sigv4"

/**
 * S3 兼容对象存储协议网关（挂载于 `/s3/*`）。
 *
 * 协议能力：
 * - 认证：完整 AWS SigV4（Authorization Header 与 Presigned URL）+ 兼容 JWT Bearer；
 * - Bucket 级：ListBuckets / HeadBucket / CreateBucket / DeleteBucket /
 *   GetBucketLocation / GetBucketVersioning / ListObjects (v1) / ListObjectsV2 /
 *   ListMultipartUploads / DeleteObjects（批量删除）；
 * - Object 级：GetObject（支持 Range 206 流式代理或可选 302 重定向）/ HeadObject /
 *   PutObject（支持 AWS Chunked Payload、Content-MD5 校验、真实 MD5 ETag、自动建目录）/
 *   CopyObject / DeleteObject；
 * - 分片上传：CreateMultipartUpload / UploadPart / ListParts /
 *   CompleteMultipartUpload / AbortMultipartUpload，支持跨 Workers Isolate 持久化，
 *   并在目标存储驱动具备原生分片能力（S3 / R2 / 123pan / 189 / weiyun 等）时直接桥接。
 *
 * 配置来源（数据库 Group 9 设置优先，环境变量兜底）：
 * - `s3_enable` / `S3_ENABLE`（默认 `"true"`）
 * - `s3_access_key_id` / `S3_ACCESS_KEY_ID`
 * - `s3_secret_access_key` / `S3_SECRET_ACCESS_KEY`
 * - `s3_region` / `S3_REGION`（默认 `"us-east-1"`）
 * - `s3_redirect` / `S3_REDIRECT`（默认 `"false"`，默认流式代理以兼容所有 S3 客户端）
 * - `s3_buckets` / `S3_BUCKETS`（JSON 数组 `[{"name":"bucket","path":"/mount"}]`；
 *   留空时自动将根目录/用户根目录下的一级目录暴露为 Bucket）
 */

export const s3Router = new Hono()

const S3_XMLNS = "http://s3.amazonaws.com/doc/2006-03-01/"
const S3_MP_META_PREFIX = "openlist_s3mp_meta:"
const S3_MP_PART_PREFIX = "openlist_s3mp_part:"
const S3_MP_STATE_PREFIX = "openlist_s3mp_state:"
const S3_MP_TTL_MS = 24 * 60 * 60 * 1000
const MAX_LIST_KEYS = 1000
const MAX_RECURSIVE_DIRS = 200
const EMPTY_MD5 = "d41d8cd98f00b204e9800998ecf8427e"

interface S3Config {
  enabled: boolean
  accessKeyId: string
  secretAccessKey: string
  region: string
  redirect: boolean
  buckets: S3BucketMapping[]
}

interface S3AuthContext {
  personalBuckets?: S3BucketMapping[]
  mode: "sigv4" | "jwt"
  user: any
  payloadHash: string
  presigned: boolean
}

interface S3MultipartSession {
  uploadId: string
  bucket: string
  key: string
  virtualPath: string
  mode: "driver" | "buffered"
  driverSession?: string
  /** 驱动是否要求严格按 Part 1, 2, 3... 顺序流式追加（如 GoogleDrive Resumable Upload） */
  sequential?: boolean
  storageDriver?: string
  contentType?: string
  ownerId: number
  ownerMode: "sigv4" | "jwt"
  createdAt: string
}

interface S3MultipartPartRecord {
  partNumber: number
  etag: string // 32-char lowercase md5 hex (unquoted)
  driverTag?: string // driver-returned partMd5/ETag for completeUploadSession
  /** 顺序流式驱动（如 GoogleDrive）在写完本片后产出的最新续传会话快照 */
  nextDriverSession?: string
  size: number
  lastModified: string
  /** 仅 buffered 模式使用（无原生分片驱动的小分片暂存，受 MAX_UPLOAD 约束） */
  dataBase64?: string
}

/**
 * 顺序流式分片（如 GoogleDrive）的原子单键状态：
 * 把当前上游续传会话（含 ≤256 KiB 尾块）与已上传分片元数据合并存放在单个键中，
 * 每片仅 1 次 KV 写入并在推进后删除前一片旧键，杜绝多键裂脑、消除静默回退到 offset=0，
 * 并让 CompleteMultipartUpload 仅需 1 次读取与 2 次清理即可收尾。
 */
interface S3SequentialState {
  driverSession: string
  parts: S3MultipartPartRecord[]
}

const s3MpMetaKey = (uploadId: string) => `${S3_MP_META_PREFIX}${uploadId}`
const s3MpPartKey = (uploadId: string, partNumber: number) =>
  `${S3_MP_PART_PREFIX}${uploadId}:${partNumber}`
const s3MpStateKey = (uploadId: string, partNumber: number) =>
  `${S3_MP_STATE_PREFIX}${uploadId}:${partNumber}`

function xmlEscape(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function formatXmlEtag(etag: string): string {
  const clean = String(etag || "").replace(/^"+|"+$/g, "")
  return `"${xmlEscape(clean)}"`
}

function xmlUnescape(s: string): string {
  // 单遍解码命名实体与十进制/十六进制数字字符引用（如 Go encoding/xml 产出的 `&#34;` / `&#39;`），
  // 既兼容 rclone / aws-sdk-go，又避免 `&amp;#34;` 被双重解码。
  return String(s).replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|quot|apos|amp));/gi,
    (full, dec, hex, named) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : full
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : full
      }
      switch (String(named).toLowerCase()) {
        case "lt":
          return "<"
        case "gt":
          return ">"
        case "quot":
          return '"'
        case "apos":
          return "'"
        case "amp":
          return "&"
        default:
          return full
      }
    },
  )
}

function normalizeS3Etag(raw: string): string {
  return xmlUnescape(raw)
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"+|"+$/g, "")
    .trim()
    .toLowerCase()
}

function encodeS3KeyForUrl(key: string): string {
  return encodeURIComponent(key).replace(/%2F/g, "/")
}

function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ""
  const parts: string[] = []
  const step = 0x4000
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length))
    parts.push(String.fromCharCode(...slice))
  }
  return btoa(parts.join(""))
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, "")
  const out = new Uint8Array(Math.floor(clean.length / 2))
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function makeRequestId(): string {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
      return crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()
    }
  } catch {}
  return Date.now().toString(16).toUpperCase()
}

function applyS3CorsHeaders(headers: Headers, c?: any): void {
  const origin = c?.req?.header?.("origin")
  if (origin) {
    const env = c?.env || {}
    const allowRaw =
      env.ALLOW_URLS ||
      (typeof process !== "undefined" ? process.env?.ALLOW_URLS : "") ||
      ""
    const allowed = String(allowRaw)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    if (allowed.length === 0 || allowed.includes(origin) || allowed.includes("*")) {
      headers.set("Access-Control-Allow-Origin", origin)
      headers.set("Vary", "Origin")
    }
  }
  headers.set(
    "Access-Control-Allow-Methods",
    "GET, HEAD, PUT, POST, DELETE, OPTIONS",
  )
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Content-MD5, Range, If-Match, If-None-Match, If-Modified-Since, x-amz-date, x-amz-content-sha256, x-amz-security-token, x-amz-copy-source, x-amz-copy-source-range, x-amz-decoded-content-length, x-amz-metadata-directive, x-amz-acl, x-meta-password",
  )
  headers.set(
    "Access-Control-Expose-Headers",
    "ETag, Content-Length, Content-Type, Content-Range, Accept-Ranges, Last-Modified, x-amz-request-id, x-amz-id-2",
  )
  headers.set("Access-Control-Max-Age", "600")
}

function s3XmlResponse(
  xml: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
  c?: any,
): Response {
  const headers = new Headers({
    "Content-Type": "application/xml; charset=utf-8",
    "x-amz-request-id": makeRequestId(),
    ...extraHeaders,
  })
  applyS3CorsHeaders(headers, c)
  return new Response(xml, { status, headers })
}

function s3EmptyResponse(
  status = 200,
  extraHeaders: Record<string, string> = {},
  c?: any,
): Response {
  const headers = new Headers({
    "x-amz-request-id": makeRequestId(),
    ...extraHeaders,
  })
  applyS3CorsHeaders(headers, c)
  return new Response(null, { status, headers })
}

function s3Error(
  code: string,
  message: string,
  status: number,
  resource?: string,
  c?: any,
  extraHeaders: Record<string, string> = {},
): Response {
  const reqId = makeRequestId()
  const resTag = resource ? `<Resource>${xmlEscape(resource)}</Resource>` : ""
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Error><Code>${xmlEscape(code)}</Code><Message>${xmlEscape(message)}</Message>${resTag}<RequestId>${reqId}</RequestId></Error>`
  const headers = new Headers({
    "Content-Type": "application/xml; charset=utf-8",
    "x-amz-request-id": reqId,
    ...extraHeaders,
  })
  applyS3CorsHeaders(headers, c)
  return new Response(xml, { status, headers })
}

function formatHttpDate(input?: string | Date): string {
  const d = input ? new Date(input) : new Date()
  if (Number.isNaN(d.getTime())) return new Date().toUTCString()
  return d.toUTCString()
}

function formatIsoDate(input?: string | Date): string {
  const d = input ? new Date(input) : new Date()
  if (Number.isNaN(d.getTime())) return new Date().toISOString()
  return d.toISOString()
}

function normalizePath(p: string): string {
  const normalized = ("/" + String(p || "")).replace(/\/{2,}/g, "/")
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized
}

function readEnvStr(env: any, key: string): string {
  const fromEnv = env?.[key]
  if (fromEnv !== undefined && fromEnv !== null && String(fromEnv).trim() !== "") {
    return String(fromEnv).trim()
  }
  if (typeof process !== "undefined" && process.env?.[key]) {
    return String(process.env[key]).trim()
  }
  return ""
}

function parseBucketsJson(raw: string): S3BucketMapping[] {
  if (!raw || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: S3BucketMapping[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      const name = String(item?.name || "").trim()
      const p = normalizePath(String(item?.path || "").trim())
      if (!name || !isValidS3Bucket(name) || seen.has(name)) continue
      seen.add(name)
      out.push({ name, path: p })
    }
    return out
  } catch {
    return []
  }
}

async function resolveS3Config(c: any): Promise<S3Config> {
  const env = c?.env || {}
  const map: Record<string, string> = {}
  try {
    const db = await getDb(env)
    for (const s of db.settings || []) {
      if (s?.key && s.value !== undefined && s.value !== null) {
        map[s.key] = String(s.value)
      }
    }
  } catch {}

  const enableRaw = (
    map.s3_enable ??
    readEnvStr(env, "S3_ENABLE") ??
    "true"
  )
    .trim()
    .toLowerCase()
  const enabled = !(enableRaw === "false" || enableRaw === "0" || enableRaw === "off")

  const accessKeyId = (
    map.s3_access_key_id ||
    readEnvStr(env, "S3_ACCESS_KEY_ID") ||
    ""
  ).trim()
  const secretAccessKey = (
    map.s3_secret_access_key ||
    readEnvStr(env, "S3_SECRET_ACCESS_KEY") ||
    ""
  ).trim()
  const region = (
    map.s3_region ||
    readEnvStr(env, "S3_REGION") ||
    "us-east-1"
  ).trim()

  const redirectRaw = (
    map.s3_redirect ||
    readEnvStr(env, "S3_REDIRECT") ||
    "false"
  )
    .trim()
    .toLowerCase()
  const redirect = redirectRaw === "true" || redirectRaw === "1"

  const bucketsFromDb = parseBucketsJson(map.s3_buckets || "")
  const buckets =
    bucketsFromDb.length > 0
      ? bucketsFromDb
      : parseBucketsJson(readEnvStr(env, "S3_BUCKETS"))

  return {
    enabled,
    accessKeyId,
    secretAccessKey,
    region,
    redirect,
    buckets,
  }
}

// Only the owner can manage a personal key. Global administration remains
// on the existing admin settings API. Never return stored personal secrets.
export const s3AccountRouter = new Hono()
s3AccountRouter.on(["GET", "POST"], "/", async (c) => {
  c.header("Cache-Control", "private, no-store")
  const user = await getUserFromContext(c)
  if (!user?.id || !isGeneral(user) || user.disabled) {
    return c.json({ code: 403, message: "Permission denied", data: null }, 403)
  }
  const db = await getDb(c.env)
  const cfg = await resolveS3Config(c)
  let profile = readProfile(db, user.id)
  let issued: string | undefined
  if (c.req.method === "POST") {
    const body = await c.req.json().catch(() => null)
    if (body?.revoke === true) {
      profile = undefined
    } else {
      const input = body?.buckets
      if (
        typeof body?.enabled !== "boolean" ||
        !Array.isArray(input) ||
        input.length > 100 ||
        (body.enabled && !input.length) ||
        !personalBuckets(user, input, cfg.buckets)
      ) {
        return c.json({
          code: 400,
          message: "Invalid or disallowed bucket mapping",
          data: null,
        })
      }
      // Randomness comes from the server. Clients cannot select another
      // account's access key or change the global S3 configuration.
      if (body.rotate === true || !profile) {
        const randomHex = (bytes: number) =>
          Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("")
        issued = randomHex(20)
        profile = {
          accessKeyId: "OLU" + user.id + "-" + randomHex(8),
          secretAccessKey: issued,
          enabled: false,
          buckets: [],
        }
      }
      profile.enabled = body.enabled
      profile.buckets = input.map(({ name, path }) => ({
        name,
        path: normalizePath(path),
      }))
    }
    writeProfile(db, user.id, profile)
    await saveDb(db, c.env)
  }
  const base = getActualPath(user, "/")
  const allowed = cfg.buckets.flatMap(({ path }) => {
    if (isWithinBase(path, base)) return ["/"]
    if (isWithinBase(base, path))
      return [base === "/" ? path : path.slice(base.length)]
    return []
  })
  return c.json({
    code: 200,
    message: "success",
    data: {
      gatewayEnabled: cfg.enabled,
      region: cfg.region,
      allowed: cfg.buckets.length ? [...new Set(allowed)] : ["/"],
      enabled: profile?.enabled ?? false,
      accessKeyId: profile?.accessKeyId ?? "",
      secretAccessKey: issued,
      buckets: profile?.buckets ?? [],
    },
  })
})

/** 从 pathname 剥离 /s3 前缀，解析 { bucket, key, rawKey, endsWithSlash } */
function parseS3Path(c: any): {
  bucket: string
  key: string
  rawKey: string
  endsWithSlash: boolean
} {
  const pathname = new URL(c.req.url).pathname
  const stripped = pathname.replace(/^\/s3\/?/, "")
  const endsWithSlash = stripped.endsWith("/")
  if (!stripped) {
    return { bucket: "", key: "", rawKey: "", endsWithSlash }
  }
  const slashIdx = stripped.indexOf("/")
  if (slashIdx === -1) {
    let bucket = stripped
    try {
      bucket = decodeURIComponent(stripped)
    } catch {}
    return { bucket, key: "", rawKey: "", endsWithSlash: false }
  }

  let bucket = stripped.slice(0, slashIdx)
  try {
    bucket = decodeURIComponent(bucket)
  } catch {}

  const rest = stripped.slice(slashIdx + 1)
  if (!rest) {
    return { bucket, key: "", rawKey: "", endsWithSlash: true }
  }

  const decodedParts: string[] = []
  for (const seg of rest.split("/")) {
    if (!seg) continue
    try {
      decodedParts.push(decodeURIComponent(seg))
    } catch {
      decodedParts.push(seg)
    }
  }
  const key = decodedParts.join("/")
  return {
    bucket,
    key,
    rawKey: endsWithSlash && key ? `${key}/` : key,
    endsWithSlash,
  }
}

function isValidS3Bucket(bucket: string): boolean {
  if (!bucket) return false
  if (bucket === "." || bucket === "..") return false
  return !bucket.includes("/") && !bucket.includes("\\") && !bucket.includes("\0")
}

function isValidS3Key(key: string): boolean {
  if (!key || key.includes("\0") || key.includes("\\")) return false
  const parts = key.split("/")
  for (const p of parts) {
    if (p === "." || p === "..") return false
  }
  return true
}

const getCtx = (c: any) => {
  try {
    const ec = c.executionCtx
    return ec && typeof ec.waitUntil === "function"
      ? { waitUntil: (p: Promise<unknown>) => ec.waitUntil(p), env: c.env }
      : { env: c.env }
  } catch {
    return { env: c?.env }
  }
}

const metaPasswordOf = (c: any): string =>
  c.req.query("pwd") || c.req.header("x-meta-password") || ""

async function loadMeta(c: any, path: string): Promise<Meta | null> {
  try {
    return await getNearestMeta(path, c.env)
  } catch {
    return null
  }
}

async function metaReadDenied(
  c: any,
  user: any,
  path: string,
): Promise<boolean> {
  if (isAdmin(user)) return false
  const meta = await loadMeta(c, path)
  if (!meta) return false
  return !canAccess(user, meta, path, metaPasswordOf(c))
}

async function metaWriteDenied(
  c: any,
  user: any,
  path: string,
): Promise<boolean> {
  if (isAdmin(user)) return false
  const meta = await loadMeta(c, path)
  if (!meta) return false
  if (!canWrite(user) && !canWriteContentBypassUserPerms(meta, path)) {
    return true
  }
  return !canWriteMeta(user, meta, path)
}

function isWithinBase(base: string, target: string): boolean {
  const normBase = normalizePath(base)
  const normTarget = normalizePath(target)
  if (normBase === "/") return true
  return normTarget === normBase || normTarget.startsWith(`${normBase}/`)
}

/**
 * 统一鉴权：优先 AWS SigV4（Header / Presigned URL），回退兼容 JWT Bearer。
 */
async function authenticateS3(
  c: any,
  cfg: S3Config,
): Promise<
  { ok: true; auth: S3AuthContext } | { ok: false; response: Response }
> {
  if (!cfg.enabled) {
    return {
      ok: false,
      response: s3Error(
        "AccessDenied",
        "S3 server is disabled",
        403,
        undefined,
        c,
      ),
    }
  }

  // 1. AWS SigV4（标准 S3 客户端）
  if (hasSigV4Auth(c.req.raw)) {
    const personal: { user?: any; buckets?: S3BucketMapping[] } = {}
    const verified = await verifySigV4Request(c.req.raw, async (ak) => {
      if (ak === cfg.accessKeyId) return cfg.secretAccessKey || null
      const match = /^OLU(\d+)-[a-f0-9]{16}$/.exec(ak)
      if (!match) return null
      const db = await getDb(c.env)
      const id = Number(match[1])
      const user = db.users.find((u: any) => u.id === id)
      if (!user || user.disabled || !isGeneral(user)) return null
      const profile = readProfile(db, id)
      if (!profile?.enabled || profile.accessKeyId !== ak) return null
      const buckets = personalBuckets(user, profile.buckets, cfg.buckets)
      // Empty means auto-discovery for admins, never for personal keys.
      if (!buckets?.length) return null
      personal.user = user
      personal.buckets = buckets
      return profile.secretAccessKey
    })
    if (!verified.ok) {
      return {
        ok: false,
        response: s3Error(
          verified.code,
          verified.message,
          verified.status,
          undefined,
          c,
        ),
      }
    }
    if (personal.user && personal.buckets) {
      cfg.buckets = personal.buckets
      return {
        ok: true,
        auth: {
          mode: "sigv4",
          user: personal.user,
          personalBuckets: personal.buckets,
          payloadHash: verified.payloadHash,
          presigned: verified.presigned,
        },
      }
    }
    if (!cfg.accessKeyId || verified.accessKeyId !== cfg.accessKeyId) {
      return {
        ok: false,
        response: s3Error(
          "AccessDenied",
          "Invalid S3 identity",
          403,
          undefined,
          c,
        ),
      }
    }
    // SigV4 全局 AK/SK 映射到管理员身份（对齐 Go OpenList S3 服务端行为）
    const adminPrincipal = {
      id: 0,
      username: "s3-admin",
      role: 2,
      permission: 0,
      base_path: "/",
      disabled: false,
    }
    return {
      ok: true,
      auth: {
        mode: "sigv4",
        user: adminPrincipal,
        payloadHash: verified.payloadHash,
        presigned: verified.presigned,
      },
    }
  }

  // 2. 兼容历史 JWT Bearer 鉴权（保留原安全不变量）
  const jwtAuth = await authUserFromReq(c)
  if (jwtAuth?.user) {
    return {
      ok: true,
      auth: {
        mode: "jwt",
        user: jwtAuth.user,
        payloadHash: "UNSIGNED-PAYLOAD",
        presigned: false,
      },
    }
  }

  return {
    ok: false,
    response: s3Error(
      "AccessDenied",
      "Authentication required",
      403,
      undefined,
      c,
    ),
  }
}

/**
 * 列出当前调用方可见的所有 Bucket。
 * - 若配置了 `s3_buckets`：返回已配置的桶映射（受限用户只看到自身 base_path 内的桶）；
 * - 若未配置 `s3_buckets`：自动暴露根目录（或用户 base_path）下的一级目录作为桶。
 */
async function listAccessibleBuckets(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
): Promise<Array<{ name: string; path: string; creationDate: string }>> {
  const userRoot = getActualPath(auth.user, "/")
  if (cfg.buckets.length > 0) {
    return cfg.buckets
      .filter((b) => isAdmin(auth.user) || isWithinBase(userRoot, b.path))
      .map((b) => ({
        name: b.name,
        path: b.path,
        creationDate: new Date(0).toISOString(),
      }))
  }

  const res = await listItems(userRoot, getCtx(c))
  return (res.content || [])
    .filter((it: any) => it.is_dir && isValidS3Bucket(it.name))
    .map((it: any) => ({
      name: it.name,
      path: normalizePath(`${userRoot}/${it.name}`),
      creationDate: formatIsoDate(it.modified),
    }))
}

/**
 * 解析 bucket 对应的虚拟根路径，并校验归属边界。
 */
async function resolveBucketRoot(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
  opts: { allowCreate?: boolean } = {},
): Promise<{ ok: true; bucketRoot: string } | { ok: false; response: Response }> {
  if (!isValidS3Bucket(bucket)) {
    return {
      ok: false,
      response: s3Error("InvalidBucketName", "The specified bucket is not valid.", 400, bucket, c),
    }
  }

  const userRoot = getActualPath(auth.user, "/")

  if (cfg.buckets.length > 0) {
    const found = cfg.buckets.find((b) => b.name === bucket)
    if (!found) {
      return {
        ok: false,
        response: s3Error("NoSuchBucket", "The specified bucket does not exist.", 404, bucket, c),
      }
    }
    if (!isAdmin(auth.user) && !isWithinBase(userRoot, found.path)) {
      return {
        ok: false,
        response: s3Error("AccessDenied", "Bucket is outside the user's root path", 403, bucket, c),
      }
    }
    return { ok: true, bucketRoot: found.path }
  }

  const candidate = normalizePath(`${userRoot}/${bucket}`)
  if (!isWithinUserRoot(auth.user, candidate)) {
    return {
      ok: false,
      response: s3Error("AccessDenied", "Object is outside the user's root path", 403, bucket, c),
    }
  }

  if (opts.allowCreate) {
    return { ok: true, bucketRoot: candidate }
  }

  // 验证桶目录实际存在（与真实 S3 HeadBucket/NoSuchBucket 语义一致）
  try {
    const res = await listItems(userRoot, getCtx(c))
    const exists = (res.content || []).some(
      (it: any) => it.is_dir && it.name === bucket,
    )
    if (!exists) {
      return {
        ok: false,
        response: s3Error("NoSuchBucket", "The specified bucket does not exist.", 404, bucket, c),
      }
    }
  } catch {
    return {
      ok: false,
      response: s3Error("NoSuchBucket", "The specified bucket does not exist.", 404, bucket, c),
    }
  }

  return { ok: true, bucketRoot: candidate }
}

function joinBucketObjectPath(bucketRoot: string, key: string): string {
  return normalizePath(`${bucketRoot}/${key}`)
}

async function computeItemETag(item: any, virtualPath: string): Promise<string> {
  const candidates = [item?.hash, item?.hashes?.md5, item?.sign]
  for (const raw of candidates) {
    if (typeof raw !== "string") continue
    const clean = raw.replace(/"/g, "").trim()
    if (/^[0-9a-fA-F]{32}(-\d+)?$/.test(clean)) {
      return `"${clean.toLowerCase()}"`
    }
  }
  // 底层存储未提供真实内容 MD5 时，追加 `-0` 标明为非内容 MD5 的合成实体标签，
  // 防止 rclone / aws-cli 按 S3 规范将其误当作内容 MD5 校验后判定传输损坏并删除对象。
  const synthetic = await md5(
    `${virtualPath}:${item?.size || 0}:${item?.modified || ""}`,
  )
  return `"${synthetic}-0"`
}

/**
 * 读取并校验上传体（处理 AWS Chunked 解码、体积上限、x-amz-content-sha256 与 Content-MD5）。
 */
async function readVerifiedS3Body(
  c: any,
  auth: S3AuthContext,
  isPart: boolean,
): Promise<
  | { ok: true; data: Uint8Array; md5Hex: string }
  | { ok: false; response: Response }
> {
  const maxBytes = getUploadSizeLimit(c, isPart)
  const chunked = isAwsChunkedPayload(auth.payloadHash)

  // 预检：普通上传看 Content-Length，chunked 上传看 x-amz-decoded-content-length
  const decodedLenHeader = Number.parseInt(
    c.req.header("x-amz-decoded-content-length") || "0",
    10,
  )
  const contentLenHeader = Number.parseInt(
    c.req.header("content-length") || "0",
    10,
  )
  if (chunked && decodedLenHeader > maxBytes) {
    return {
      ok: false,
      response: s3Error(
        "EntityTooLarge",
        `Object exceeds the ${maxBytes} byte limit`,
        400,
        undefined,
        c,
      ),
    }
  }
  if (!chunked && contentLenHeader > maxBytes) {
    return {
      ok: false,
      response: s3Error(
        "EntityTooLarge",
        `Object exceeds the ${maxBytes} byte limit`,
        400,
        undefined,
        c,
      ),
    }
  }

  const rawBuf = new Uint8Array(await c.req.arrayBuffer())
  let data: Uint8Array

  if (chunked) {
    const decoded = decodeAwsChunkedBody(rawBuf, maxBytes)
    if (!decoded.ok) {
      return {
        ok: false,
        response: s3Error(decoded.code, decoded.message, 400, undefined, c),
      }
    }
    data = decoded.data
  } else {
    if (rawBuf.length > maxBytes) {
      return {
        ok: false,
        response: s3Error(
          "EntityTooLarge",
          `Object exceeds the ${maxBytes} byte limit`,
          400,
          undefined,
          c,
        ),
      }
    }
    data = rawBuf
    // 若客户端签名时携带了明确的 SHA-256 哈希，校验载荷完整性
    if (/^[0-9a-fA-F]{64}$/.test(auth.payloadHash)) {
      const actualSha = await sha256Hex(data)
      if (actualSha !== auth.payloadHash.toLowerCase()) {
        return {
          ok: false,
          response: s3Error(
            "XAmzContentSHA256Mismatch",
            "The provided 'x-amz-content-sha256' header does not match what was computed.",
            400,
            undefined,
            c,
          ),
        }
      }
    }
  }

  // 优先走 Cloudflare Workers 原生 C++ WebCrypto MD5（8 MiB < 2 ms），不支持时自动回退零分配纯 JS 实现
  const digestBytes = await md5Bytes(data)
  let md5Hex = ""
  for (let i = 0; i < digestBytes.length; i++) {
    md5Hex += digestBytes[i].toString(16).padStart(2, "0")
  }

  // 若客户端携带 Content-MD5，按 S3 规范严格校验
  const expectedContentMd5 = c.req.header("content-md5")?.trim()
  if (expectedContentMd5) {
    const actualContentMd5 = bytesToBase64(digestBytes)
    if (actualContentMd5 !== expectedContentMd5) {
      return {
        ok: false,
        response: s3Error(
          "BadDigest",
          "The Content-MD5 you specified did not match what we received.",
          400,
          undefined,
          c,
        ),
      }
    }
  }

  return { ok: true, data, md5Hex }
}

/**
 * 校验 POST XML 请求体（如 DeleteObjects / CompleteMultipartUpload）的 SHA-256。
 */
async function readVerifiedS3Xml(
  c: any,
  auth: S3AuthContext,
): Promise<{ ok: true; xml: string } | { ok: false; response: Response }> {
  const rawBuf = new Uint8Array(await c.req.arrayBuffer())
  if (rawBuf.length > 2 * 1024 * 1024) {
    return {
      ok: false,
      response: s3Error("MaxMessageLengthExceeded", "XML body too large", 400, undefined, c),
    }
  }
  if (/^[0-9a-fA-F]{64}$/.test(auth.payloadHash)) {
    const actualSha = await sha256Hex(rawBuf)
    if (actualSha !== auth.payloadHash.toLowerCase()) {
      return {
        ok: false,
        response: s3Error(
          "XAmzContentSHA256Mismatch",
          "The provided 'x-amz-content-sha256' header does not match what was computed.",
          400,
          undefined,
          c,
        ),
      }
    }
  }
  return { ok: true, xml: new TextDecoder().decode(rawBuf) }
}

/** 尽力确保目标对象的父目录存在（对象存储类驱动忽略已存在错误，网盘驱动自动建目录） */
async function ensureParentDirs(
  bucketRoot: string,
  key: string,
  ctx: any,
): Promise<void> {
  const parts = key.split("/").filter(Boolean)
  if (parts.length <= 1) return
  const dirParts = parts.slice(0, -1)

  // S3 / R2 等扁平对象存储不需要预先建占位目录
  try {
    const resolved = await resolvePath(bucketRoot, ctx?.env)
    const driverName = String(resolved.storage?.driver || "").toLowerCase()
    if (/^(s3|r2|cfr2|cloudflare\s*r2|minio|oss|cos|b2|doge)$/.test(driverName)) {
      return
    }
  } catch {}

  let current = bucketRoot
  for (const seg of dirParts) {
    current = normalizePath(`${current}/${seg}`)
    try {
      await getItem(current, ctx)
    } catch {
      try {
        await makeDirectory(current, ctx)
      } catch {
        // 并发创建或驱动不支持 mkdir 时忽略，交给后续写入决定
      }
    }
  }
}

/** 解析 RFC 7233 字节区间 `Range: bytes=...` */
function parseS3Range(
  rangeHeader: string,
  totalSize: number,
):
  | { ok: true; start: number; end: number }
  | { ok: false } {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!m || totalSize <= 0) return { ok: false }
  const startStr = m[1]
  const endStr = m[2]
  if (!startStr && !endStr) return { ok: false }

  let start: number
  let end: number
  if (!startStr) {
    // bytes=-500 → 末尾 500 字节
    const suffix = Number.parseInt(endStr, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false }
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number.parseInt(startStr, 10)
    end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { ok: false }
    if (start >= totalSize || start < 0) return { ok: false }
    if (end >= totalSize) end = totalSize - 1
    if (end < start) return { ok: false }
  }
  return { ok: true, start, end }
}

// =============================================================================
// Operation Handlers
// =============================================================================

async function handleListBuckets(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
): Promise<Response> {
  try {
    const buckets = await listAccessibleBuckets(c, cfg, auth)
    const bucketsXml = buckets
      .map(
        (b) =>
          `    <Bucket><Name>${xmlEscape(b.name)}</Name><CreationDate>${xmlEscape(b.creationDate)}</CreationDate></Bucket>`,
      )
      .join("\n")
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListAllMyBucketsResult xmlns="${S3_XMLNS}">
  <Owner><ID>openlist</ID><DisplayName>openlist</DisplayName></Owner>
  <Buckets>
${bucketsXml}
  </Buckets>
</ListAllMyBucketsResult>`
    return s3XmlResponse(xml, 200, {}, c)
  } catch (e: any) {
    return s3Error("InternalError", safeErrorMessage(e), 500, undefined, c)
  }
}

async function handleHeadBucket(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  const res = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!res.ok) return res.response
  return s3EmptyResponse(200, { "x-amz-bucket-region": cfg.region }, c)
}

async function handleCreateBucket(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  if (!canWrite(auth.user)) {
    return s3Error("AccessDenied", "Write permission required", 403, bucket, c)
  }
  if (!isValidS3Bucket(bucket)) {
    return s3Error("InvalidBucketName", "The specified bucket is not valid.", 400, bucket, c)
  }
  if (cfg.buckets.length > 0) {
    const exists = cfg.buckets.some((b) => b.name === bucket)
    if (exists) {
      return s3EmptyResponse(200, { Location: `/s3/${encodeURIComponent(bucket)}` }, c)
    }
    return s3Error(
      "AccessDenied",
      "Buckets are managed via OpenList S3 settings (s3_buckets).",
      403,
      bucket,
      c,
    )
  }
  const userRoot = getActualPath(auth.user, "/")
  const target = normalizePath(`${userRoot}/${bucket}`)
  if (!isWithinUserRoot(auth.user, target)) {
    return s3Error("AccessDenied", "Bucket is outside user root", 403, bucket, c)
  }
  if (await metaWriteDenied(c, auth.user, userRoot)) {
    return s3Error("AccessDenied", "Write permission denied", 403, bucket, c)
  }
  try {
    await makeDirectory(target, getCtx(c))
  } catch {
    // 目录已存在时按幂等处理
  }
  return s3EmptyResponse(200, { Location: `/s3/${encodeURIComponent(bucket)}` }, c)
}

async function handleDeleteBucket(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  if (!canRemove(auth.user)) {
    return s3Error("AccessDenied", "Delete permission required", 403, bucket, c)
  }
  if (cfg.buckets.length > 0) {
    return s3Error(
      "AccessDenied",
      "Buckets are managed via OpenList S3 settings (s3_buckets).",
      403,
      bucket,
      c,
    )
  }
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response
  const ctx = getCtx(c)
  try {
    const children = await listItems(resolved.bucketRoot, ctx)
    if ((children.content || []).length > 0) {
      return s3Error(
        "BucketNotEmpty",
        "The bucket you tried to delete is not empty.",
        409,
        bucket,
        c,
      )
    }
    const userRoot = getActualPath(auth.user, "/")
    await removeItems(userRoot, [bucket], ctx)
    return s3EmptyResponse(204, {}, c)
  } catch (e: any) {
    return s3Error("InternalError", safeErrorMessage(e), 500, bucket, c)
  }
}

async function handleGetBucketLocation(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response
  const loc = cfg.region === "us-east-1" ? "" : xmlEscape(cfg.region)
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<LocationConstraint xmlns="${S3_XMLNS}">${loc}</LocationConstraint>`
  return s3XmlResponse(xml, 200, {}, c)
}

async function handleGetBucketVersioning(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<VersioningConfiguration xmlns="${S3_XMLNS}"/>`
  return s3XmlResponse(xml, 200, {}, c)
}

interface ListedObjectEntry {
  kind: "object"
  key: string
  size: number
  lastModified: string
  etag: string
}

interface ListedPrefixEntry {
  kind: "prefix"
  prefix: string
}

type ListedEntry = ListedObjectEntry | ListedPrefixEntry

async function handleListObjects(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response
  const bucketRoot = resolved.bucketRoot

  const url = new URL(c.req.url)
  const isV2 = url.searchParams.get("list-type") === "2"
  const prefix = url.searchParams.get("prefix") || ""
  if (prefix && !isValidS3Key(prefix)) {
    return s3Error("InvalidArgument", "Invalid object prefix", 400, prefix, c)
  }
  const delimiter = url.searchParams.get("delimiter") || ""
  const encodingType = url.searchParams.get("encoding-type") || ""
  const fetchOwner = url.searchParams.get("fetch-owner") === "true"

  const rawMaxKeys = Number.parseInt(
    url.searchParams.get("max-keys") || String(MAX_LIST_KEYS),
    10,
  )
  const maxKeys = Number.isFinite(rawMaxKeys)
    ? Math.max(0, Math.min(MAX_LIST_KEYS, rawMaxKeys))
    : MAX_LIST_KEYS

  // 解析分页游标
  let cursor = ""
  const continuationToken = url.searchParams.get("continuation-token") || ""
  const startAfter = url.searchParams.get("start-after") || ""
  const marker = url.searchParams.get("marker") || ""
  if (isV2) {
    if (continuationToken) {
      try {
        cursor = new TextDecoder().decode(base64ToBytes(continuationToken))
      } catch {
        cursor = continuationToken
      }
    } else if (startAfter) {
      cursor = startAfter
    }
  } else if (marker) {
    cursor = marker
  }

  // 根据 prefix 拆分基础目录与文件名前缀
  const lastSlash = prefix.lastIndexOf("/")
  const baseRelDir = lastSlash >= 0 ? prefix.slice(0, lastSlash) : ""
  const nameFilter = lastSlash >= 0 ? prefix.slice(lastSlash + 1) : prefix
  const startDir = baseRelDir
    ? joinBucketObjectPath(bucketRoot, baseRelDir)
    : bucketRoot

  const ctx = getCtx(c)
  const entries: ListedEntry[] = []

  if (maxKeys > 0) {
    try {
      if (delimiter === "/") {
        // 非递归目录浏览（rclone / S3 Browser / Cyberduck / aws s3 ls 默认模式）
        if (!(await metaReadDenied(c, auth.user, startDir))) {
          const listed = await listItems(startDir, ctx)
          const items = listed.content || []
          for (const it of items) {
            if (!it?.name) continue
            if (nameFilter && !it.name.startsWith(nameFilter)) continue
            const relKey = baseRelDir ? `${baseRelDir}/${it.name}` : it.name
            if (it.is_dir) {
              entries.push({ kind: "prefix", prefix: `${relKey}/` })
            } else {
              const fullVirtual = joinBucketObjectPath(bucketRoot, relKey)
              entries.push({
                kind: "object",
                key: relKey,
                size: Number(it.size || 0),
                lastModified: formatIsoDate(it.modified),
                etag: await computeItemETag(it, fullVirtual),
              })
            }
          }
        }
      } else {
        // 无 delimiter 或自定义 delimiter：BFS 递归遍历（受 MAX_RECURSIVE_DIRS 保护）
        const queue: Array<{ dirPath: string; relDir: string; filter: string }> = [
          { dirPath: startDir, relDir: baseRelDir, filter: nameFilter },
        ]
        const prefixSet = new Set<string>()
        let visitedDirs = 0

        while (queue.length > 0 && visitedDirs < MAX_RECURSIVE_DIRS) {
          const cur = queue.shift()!
          visitedDirs++
          if (await metaReadDenied(c, auth.user, cur.dirPath)) continue
          let listed: any
          try {
            listed = await listItems(cur.dirPath, ctx)
          } catch {
            continue
          }
          for (const it of listed.content || []) {
            if (!it?.name) continue
            if (cur.filter && !it.name.startsWith(cur.filter)) continue
            const relKey = cur.relDir ? `${cur.relDir}/${it.name}` : it.name
            if (it.is_dir) {
              const dirKey = `${relKey}/`
              if (delimiter) {
                const afterPrefix = dirKey.slice(prefix.length)
                const delimIdx = afterPrefix.indexOf(delimiter)
                if (delimIdx >= 0) {
                  const cp =
                    prefix + afterPrefix.slice(0, delimIdx + delimiter.length)
                  if (!prefixSet.has(cp)) {
                    prefixSet.add(cp)
                    entries.push({ kind: "prefix", prefix: cp })
                  }
                  continue
                }
              }
              queue.push({
                dirPath: joinBucketObjectPath(bucketRoot, relKey),
                relDir: relKey,
                filter: "",
              })
            } else {
              if (delimiter) {
                const afterPrefix = relKey.slice(prefix.length)
                const delimIdx = afterPrefix.indexOf(delimiter)
                if (delimIdx >= 0) {
                  const cp =
                    prefix + afterPrefix.slice(0, delimIdx + delimiter.length)
                  if (!prefixSet.has(cp)) {
                    prefixSet.add(cp)
                    entries.push({ kind: "prefix", prefix: cp })
                  }
                  continue
                }
              }
              const fullVirtual = joinBucketObjectPath(bucketRoot, relKey)
              entries.push({
                kind: "object",
                key: relKey,
                size: Number(it.size || 0),
                lastModified: formatIsoDate(it.modified),
                etag: await computeItemETag(it, fullVirtual),
              })
            }
          }
        }
      }
    } catch {
      // S3 规范：prefix 对应子目录不存在时返回空列表而非 404
    }
  }

  // 按 S3 规范统一按 key/prefix 字典序排序并应用分页游标
  const keyOf = (e: ListedEntry) => (e.kind === "object" ? e.key : e.prefix)
  entries.sort((a, b) => {
    const ka = keyOf(a)
    const kb = keyOf(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })

  const filtered = cursor ? entries.filter((e) => keyOf(e) > cursor) : entries
  const isTruncated = filtered.length > maxKeys
  const pageEntries = filtered.slice(0, maxKeys)
  const lastReturnedKey =
    pageEntries.length > 0 ? keyOf(pageEntries[pageEntries.length - 1]) : ""

  const formatKey = (k: string) =>
    encodingType === "url" ? encodeS3KeyForUrl(k) : k

  const contentsXml = pageEntries
    .filter((e): e is ListedObjectEntry => e.kind === "object")
    .map((o) => {
      const ownerXml =
        !isV2 || fetchOwner
          ? `<Owner><ID>openlist</ID><DisplayName>openlist</DisplayName></Owner>`
          : ""
      return `  <Contents>
    <Key>${xmlEscape(formatKey(o.key))}</Key>
    <LastModified>${xmlEscape(o.lastModified)}</LastModified>
    <ETag>${formatXmlEtag(o.etag)}</ETag>
    <Size>${o.size}</Size>
    <StorageClass>STANDARD</StorageClass>
    ${ownerXml}
  </Contents>`
    })
    .join("\n")

  const commonPrefixesXml = pageEntries
    .filter((e): e is ListedPrefixEntry => e.kind === "prefix")
    .map(
      (p) =>
        `  <CommonPrefixes><Prefix>${xmlEscape(formatKey(p.prefix))}</Prefix></CommonPrefixes>`,
    )
    .join("\n")

  const encodingTag =
    encodingType === "url" ? `<EncodingType>url</EncodingType>` : ""
  const delimiterTag = delimiter
    ? `<Delimiter>${xmlEscape(formatKey(delimiter))}</Delimiter>`
    : ""

  if (isV2) {
    const nextToken =
      isTruncated && lastReturnedKey
        ? bytesToBase64(new TextEncoder().encode(lastReturnedKey))
        : ""
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="${S3_XMLNS}">
  <Name>${xmlEscape(bucket)}</Name>
  <Prefix>${xmlEscape(formatKey(prefix))}</Prefix>
  ${delimiterTag}
  ${encodingTag}
  <KeyCount>${pageEntries.length}</KeyCount>
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>
  ${continuationToken ? `<ContinuationToken>${xmlEscape(continuationToken)}</ContinuationToken>` : ""}
  ${startAfter ? `<StartAfter>${xmlEscape(formatKey(startAfter))}</StartAfter>` : ""}
  ${nextToken ? `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>` : ""}
${contentsXml}
${commonPrefixesXml}
</ListBucketResult>`
    return s3XmlResponse(xml, 200, {}, c)
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="${S3_XMLNS}">
  <Name>${xmlEscape(bucket)}</Name>
  <Prefix>${xmlEscape(formatKey(prefix))}</Prefix>
  <Marker>${xmlEscape(formatKey(marker))}</Marker>
  ${isTruncated && lastReturnedKey ? `<NextMarker>${xmlEscape(formatKey(lastReturnedKey))}</NextMarker>` : ""}
  ${delimiterTag}
  ${encodingTag}
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>
${contentsXml}
${commonPrefixesXml}
</ListBucketResult>`
  return s3XmlResponse(xml, 200, {}, c)
}

async function handleHeadObject(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
  key: string,
  endsWithSlash: boolean,
): Promise<Response> {
  if (!isValidS3Key(key)) {
    return s3Error("NoSuchKey", "The specified key does not exist.", 404, key, c)
  }
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response

  const virtualPath = joinBucketObjectPath(resolved.bucketRoot, key)
  if (!isWithinUserRoot(auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Object is outside the user's root path", 403, key, c)
  }
  if (await metaReadDenied(c, auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Password required for this path", 403, key, c)
  }

  try {
    const { item } = await getItem(virtualPath, getCtx(c))
    if (!item) return s3EmptyResponse(404, {}, c)
    if (item.is_dir) {
      if (endsWithSlash) {
        return s3EmptyResponse(
          200,
          {
            "Content-Length": "0",
            "Content-Type": "application/x-directory",
            "Last-Modified": formatHttpDate(item.modified),
            ETag: `"${EMPTY_MD5}"`,
          },
          c,
        )
      }
      return s3EmptyResponse(404, {}, c)
    }
    const etag = await computeItemETag(item, virtualPath)
    return s3EmptyResponse(
      200,
      {
        "Content-Length": String(item.size || 0),
        "Content-Type": contentTypeForPath(virtualPath),
        "Last-Modified": formatHttpDate(item.modified),
        ETag: etag,
        "Accept-Ranges": "bytes",
      },
      c,
    )
  } catch {
    return s3EmptyResponse(404, {}, c)
  }
}

async function handleGetObject(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
  key: string,
  endsWithSlash: boolean,
): Promise<Response> {
  if (!isValidS3Key(key)) {
    return s3Error("NoSuchKey", "The specified key does not exist.", 404, key, c)
  }
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response

  const virtualPath = joinBucketObjectPath(resolved.bucketRoot, key)
  if (!isWithinUserRoot(auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Object is outside the user's root path", 403, key, c)
  }
  if (await metaReadDenied(c, auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Password required for this path", 403, key, c)
  }

  const ctx = getCtx(c)
  try {
    const { item, rawUrl } = await getItem(virtualPath, ctx)
    if (!item) return s3Error("NoSuchKey", "The specified key does not exist.", 404, key, c)
    if (item.is_dir) {
      if (endsWithSlash) {
        return s3EmptyResponse(
          200,
          {
            "Content-Length": "0",
            "Content-Type": "application/x-directory",
            "Last-Modified": formatHttpDate(item.modified),
            ETag: `"${EMPTY_MD5}"`,
          },
          c,
        )
      }
      return s3Error("NoSuchKey", "The specified key does not exist.", 404, key, c)
    }

    const etag = await computeItemETag(item, virtualPath)
    const url = new URL(c.req.url)
    const responseContentType =
      url.searchParams.get("response-content-type") ||
      contentTypeForPath(virtualPath)
    const responseDisposition = url.searchParams.get(
      "response-content-disposition",
    )
    const rangeHeader = c.req.header("range") || ""

    // 若显式开启 s3_redirect 且无流式强制需求，走 302 重定向
    if (cfg.redirect && rawUrl) {
      const target = await appendDownloadSignToRawUrl(c, rawUrl, virtualPath)
      const headers = new Headers({
        Location: target,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "x-amz-request-id": makeRequestId(),
      })
      applyS3CorsHeaders(headers, c)
      return new Response(null, { status: 302, headers })
    }

    // 路径 A：驱动支持原生 createReadStream（如 Cloudflare R2 binding / Local），直接零缓冲流式输出
    try {
      const pathResolved = await resolvePath(virtualPath, c.env)
      if (!pathResolved.isVirtual && pathResolved.storage) {
        const driver: any = await getDriver(
          pathResolved.storage.driver,
          pathResolved.storage,
        )
        if (typeof driver.createReadStream === "function") {
          const totalSize = Number(item.size || 0)
          let rangeArg: { start: number; end: number } | undefined
          if (rangeHeader && totalSize > 0) {
            const parsed = parseS3Range(rangeHeader, totalSize)
            if (!parsed.ok) {
              return s3Error(
                "InvalidRange",
                "The requested range is not satisfiable.",
                416,
                key,
                c,
              )
            }
            rangeArg = { start: parsed.start, end: parsed.end }
          }
          try {
            const stream = await driver.createReadStream(
              pathResolved.physical!,
              rangeArg,
            )
            const headers = new Headers({
              "Content-Type": responseContentType,
              "Last-Modified": formatHttpDate(item.modified),
              ETag: etag,
              "Accept-Ranges": "bytes",
              "x-amz-request-id": makeRequestId(),
            })
            if (responseDisposition) {
              headers.set("Content-Disposition", responseDisposition)
            }
            applyS3CorsHeaders(headers, c)
            if (rangeArg) {
              headers.set(
                "Content-Range",
                `bytes ${rangeArg.start}-${rangeArg.end}/${totalSize}`,
              )
              headers.set(
                "Content-Length",
                String(rangeArg.end - rangeArg.start + 1),
              )
              return new Response(stream, { status: 206, headers })
            }
            if (totalSize >= 0) {
              headers.set("Content-Length", String(totalSize))
            }
            return new Response(stream, { status: 200, headers })
          } catch {
            // R2 api 模式等 createReadStream 主动抛出时回退到上游流式代理
          }
        }
      }
    } catch {}

    // 路径 B：驱动返回上游 raw_url，服务端流式拉取透传（支持 Range，兼容所有 S3 客户端）
    if (item.raw_url) {
      const upstreamHeaders: Record<string, string> = {
        ...(item.raw_url_headers || {}),
      }
      if (rangeHeader) {
        upstreamHeaders["Range"] = rangeHeader
      }
      const db = await getDb(c.env)
      const trustedHosts = getTrustedHosts(db.storages || [])
      const upstreamRes = await safeProxyFetch(
        item.raw_url,
        upstreamHeaders,
        trustedHosts,
      )
      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        if (upstreamRes.status === 416) {
          return s3Error(
            "InvalidRange",
            "The requested range is not satisfiable.",
            416,
            key,
            c,
          )
        }
        return s3Error(
          "InternalError",
          `Upstream storage returned HTTP ${upstreamRes.status}`,
          502,
          key,
          c,
        )
      }
      const headers = new Headers({
        "Content-Type":
          url.searchParams.get("response-content-type") ||
          upstreamRes.headers.get("content-type") ||
          responseContentType,
        "Last-Modified": formatHttpDate(item.modified),
        ETag: etag,
        "Accept-Ranges": "bytes",
        "x-amz-request-id": makeRequestId(),
      })
      const contentLen = upstreamRes.headers.get("content-length")
      if (contentLen) headers.set("Content-Length", contentLen)
      const contentRange = upstreamRes.headers.get("content-range")
      if (contentRange) headers.set("Content-Range", contentRange)
      if (responseDisposition) {
        headers.set("Content-Disposition", responseDisposition)
      }
      applyS3CorsHeaders(headers, c)
      return new Response(upstreamRes.body, {
        status: upstreamRes.status === 206 ? 206 : 200,
        headers,
      })
    }

    // 路径 C：仅存在相对内部链接（/api/p/... 等），回退签名重定向
    if (rawUrl) {
      const target = await appendDownloadSignToRawUrl(c, rawUrl, virtualPath)
      const headers = new Headers({
        Location: target,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "x-amz-request-id": makeRequestId(),
      })
      applyS3CorsHeaders(headers, c)
      return new Response(null, { status: 302, headers })
    }

    return s3Error("NoSuchKey", "The specified key does not exist.", 404, key, c)
  } catch (e: any) {
    return s3Error("NoSuchKey", safeErrorMessage(e), 404, key, c)
  }
}

async function handlePutObject(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
  key: string,
  endsWithSlash: boolean,
): Promise<Response> {
  if (!canWrite(auth.user)) {
    return s3Error("AccessDenied", "Write permission required", 403, key, c)
  }
  if (!isValidS3Key(key)) {
    return s3Error("InvalidArgument", "Invalid object key", 400, key, c)
  }
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response

  const virtualPath = joinBucketObjectPath(resolved.bucketRoot, key)
  if (!isWithinUserRoot(auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Object is outside the user's root path", 403, key, c)
  }

  const parentDir =
    virtualPath.lastIndexOf("/") > 0
      ? virtualPath.slice(0, virtualPath.lastIndexOf("/"))
      : "/"
  if (await metaWriteDenied(c, auth.user, parentDir)) {
    return s3Error("AccessDenied", "Write permission denied for this path", 403, key, c)
  }

  const body = await readVerifiedS3Body(c, auth, false)
  if (!body.ok) return body.response

  const ctx = getCtx(c)
  try {
    // 0 字节且以 `/` 结尾 → S3 目录占位对象，映射为 mkdir
    if (endsWithSlash && body.data.length === 0) {
      await ensureParentDirs(resolved.bucketRoot, key, ctx)
      try {
        await makeDirectory(virtualPath, ctx)
      } catch {
        // 目录已存在时忽略
      }
      return s3EmptyResponse(200, { ETag: `"${EMPTY_MD5}"` }, c)
    }

    await ensureParentDirs(resolved.bucketRoot, key, ctx)
    await putItem(virtualPath, body.data, ctx)
    return s3EmptyResponse(200, { ETag: `"${body.md5Hex}"` }, c)
  } catch (e: any) {
    return s3Error("InternalError", safeErrorMessage(e), 500, key, c)
  }
}

async function handleCopyObject(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  dstBucket: string,
  dstKey: string,
  rawCopySource: string,
): Promise<Response> {
  if (!canWrite(auth.user)) {
    return s3Error("AccessDenied", "Write permission required", 403, dstKey, c)
  }
  if (!isValidS3Key(dstKey)) {
    return s3Error("InvalidArgument", "Invalid destination key", 400, dstKey, c)
  }

  // 解析 x-amz-copy-source（形如 `/srcBucket/src/key` 或 `srcBucket/src/key` 或 `/s3/srcBucket/src/key`）
  const cleanSource = rawCopySource
    .trim()
    .split("?")[0]
    .replace(/^\/+/, "")
    .replace(/^s3\//, "")
  const slashIdx = cleanSource.indexOf("/")
  if (slashIdx <= 0) {
    return s3Error("InvalidArgument", "Invalid x-amz-copy-source header", 400, dstKey, c)
  }
  let srcBucket = cleanSource.slice(0, slashIdx)
  try {
    srcBucket = decodeURIComponent(srcBucket)
  } catch {}
  const srcKey = cleanSource
    .slice(slashIdx + 1)
    .split("/")
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg)
      } catch {
        return seg
      }
    })
    .join("/")
  if (!isValidS3Key(srcKey)) {
    return s3Error("InvalidArgument", "Invalid copy source key", 400, dstKey, c)
  }

  const srcRes = await resolveBucketRoot(c, cfg, auth, srcBucket)
  if (!srcRes.ok) return srcRes.response
  const dstRes = await resolveBucketRoot(c, cfg, auth, dstBucket)
  if (!dstRes.ok) return dstRes.response

  const srcVirtual = joinBucketObjectPath(srcRes.bucketRoot, srcKey)
  const dstVirtual = joinBucketObjectPath(dstRes.bucketRoot, dstKey)
  if (
    !isWithinUserRoot(auth.user, srcVirtual) ||
    !isWithinUserRoot(auth.user, dstVirtual)
  ) {
    return s3Error("AccessDenied", "Object is outside the user's root path", 403, dstKey, c)
  }
  if (await metaReadDenied(c, auth.user, srcVirtual)) {
    return s3Error("AccessDenied", "Read permission denied for copy source", 403, srcKey, c)
  }
  const dstParent =
    dstVirtual.lastIndexOf("/") > 0
      ? dstVirtual.slice(0, dstVirtual.lastIndexOf("/"))
      : "/"
  if (await metaWriteDenied(c, auth.user, dstParent)) {
    return s3Error("AccessDenied", "Write permission denied for copy destination", 403, dstKey, c)
  }

  const ctx = getCtx(c)
  try {
    const { item } = await getItem(srcVirtual, ctx)
    if (!item || item.is_dir) {
      return s3Error("NoSuchKey", "Copy source does not exist.", 404, srcKey, c)
    }

    const srcName = srcVirtual.split("/").pop() || ""
    const dstName = dstVirtual.split("/").pop() || ""
    const srcDir =
      srcVirtual.lastIndexOf("/") > 0
        ? srcVirtual.slice(0, srcVirtual.lastIndexOf("/"))
        : "/"

    // 同名且同存储时优先走驱动原生 copyItems（零流量）
    let copiedNatively = false
    if (srcName === dstName) {
      try {
        const [rSrc, rDst] = await Promise.all([
          resolvePath(srcVirtual, c.env),
          resolvePath(dstVirtual, c.env),
        ])
        if (
          rSrc.storage &&
          rDst.storage &&
          rSrc.storage.mount_path === rDst.storage.mount_path
        ) {
          await ensureParentDirs(dstRes.bucketRoot, dstKey, ctx)
          await copyItems(srcDir, dstParent, [srcName], ctx)
          copiedNatively = true
        }
      } catch {
        copiedNatively = false
      }
    }

    let etag = await computeItemETag(item, dstVirtual)
    if (!copiedNatively) {
      const maxBytes = getUploadSizeLimit(c, false)
      if (item.size && item.size > maxBytes) {
        return s3Error(
          "EntityTooLarge",
          `Cross-storage copy exceeds the ${maxBytes} byte limit`,
          400,
          dstKey,
          c,
        )
      }
      let bytes: Uint8Array | null = null
      const rSrc = await resolvePath(srcVirtual, c.env)
      if (rSrc.storage) {
        const drv: any = await getDriver(rSrc.storage.driver, rSrc.storage)
        if (typeof drv.createReadStream === "function") {
          try {
            const stream = await drv.createReadStream(rSrc.physical!)
            bytes = new Uint8Array(await new Response(stream).arrayBuffer())
          } catch {}
        }
      }
      if (!bytes && item.raw_url) {
        const db = await getDb(c.env)
        const resp = await safeProxyFetch(
          item.raw_url,
          item.raw_url_headers || {},
          getTrustedHosts(db.storages || []),
        )
        if (!resp.ok) {
          return s3Error("InternalError", `Failed to read copy source (${resp.status})`, 502, srcKey, c)
        }
        bytes = new Uint8Array(await resp.arrayBuffer())
      }
      if (!bytes) {
        return s3Error("NotImplemented", "Source storage does not support reading for copy", 501, srcKey, c)
      }
      if (bytes.length > maxBytes) {
        return s3Error("EntityTooLarge", `Object exceeds the ${maxBytes} byte limit`, 400, dstKey, c)
      }
      await ensureParentDirs(dstRes.bucketRoot, dstKey, ctx)
      await putItem(dstVirtual, bytes, ctx)
      etag = `"${await md5(bytes)}"`
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<CopyObjectResult xmlns="${S3_XMLNS}">
  <LastModified>${xmlEscape(new Date().toISOString())}</LastModified>
  <ETag>${formatXmlEtag(etag)}</ETag>
</CopyObjectResult>`
    return s3XmlResponse(xml, 200, {}, c)
  } catch (e: any) {
    return s3Error("InternalError", safeErrorMessage(e), 500, dstKey, c)
  }
}

async function handleDeleteObject(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
  key: string,
): Promise<Response> {
  if (!canRemove(auth.user)) {
    return s3Error("AccessDenied", "Delete permission required", 403, key, c)
  }
  if (!isValidS3Key(key)) {
    return s3Error("InvalidArgument", "Invalid bucket/key", 400, key, c)
  }
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response

  const virtualPath = joinBucketObjectPath(resolved.bucketRoot, key)
  if (!isWithinUserRoot(auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Object is outside the user's root path", 403, key, c)
  }
  if (await metaWriteDenied(c, auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Write permission denied for this path", 403, key, c)
  }

  const slash = virtualPath.lastIndexOf("/")
  const dir = slash > 0 ? virtualPath.slice(0, slash) : "/"
  const name = virtualPath.slice(slash + 1)
  try {
    await removeItems(dir, [name], getCtx(c))
    return s3EmptyResponse(204, {}, c)
  } catch (e: any) {
    const msg = String(e?.message || e || "")
    // S3 规范：删除不存在的对象应幂等返回 204
    if (/not found|no such|404|exist/i.test(msg)) {
      return s3EmptyResponse(204, {}, c)
    }
    return s3Error("InternalError", safeErrorMessage(e), 500, key, c)
  }
}

async function handleDeleteObjects(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  if (!canRemove(auth.user)) {
    return s3Error("AccessDenied", "Delete permission required", 403, bucket, c)
  }
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response

  const body = await readVerifiedS3Xml(c, auth)
  if (!body.ok) return body.response

  const quiet = /<Quiet(?:\s[^>]*)?>\s*true\s*<\/Quiet>/i.test(body.xml)
  const keys: string[] = []
  const keyRe = /<Key(?:\s[^>]*)?>([\s\S]*?)<\/Key>/gi
  let m: RegExpExecArray | null
  while ((m = keyRe.exec(body.xml)) !== null) {
    keys.push(xmlUnescape(m[1]).replace(/^\/+/, ""))
  }
  if (keys.length === 0 || keys.length > 1000) {
    return s3Error(
      "MalformedXML",
      "Delete request must specify between 1 and 1000 objects.",
      400,
      bucket,
      c,
    )
  }

  const deleted: string[] = []
  const errors: Array<{ key: string; code: string; message: string }> = []
  const ctx = getCtx(c)

  for (const rawKey of keys) {
    const cleanKey = rawKey.replace(/\/+$/, "")
    if (!cleanKey || !isValidS3Key(cleanKey)) {
      errors.push({
        key: rawKey,
        code: "InvalidArgument",
        message: "Invalid object key",
      })
      continue
    }
    const virtualPath = joinBucketObjectPath(resolved.bucketRoot, cleanKey)
    if (
      !isWithinUserRoot(auth.user, virtualPath) ||
      (await metaWriteDenied(c, auth.user, virtualPath))
    ) {
      errors.push({
        key: rawKey,
        code: "AccessDenied",
        message: "Access Denied",
      })
      continue
    }
    const slash = virtualPath.lastIndexOf("/")
    const dir = slash > 0 ? virtualPath.slice(0, slash) : "/"
    const name = virtualPath.slice(slash + 1)
    try {
      await removeItems(dir, [name], ctx)
      deleted.push(rawKey)
    } catch (e: any) {
      const msg = String(e?.message || e || "")
      if (/not found|no such|404|exist/i.test(msg)) {
        deleted.push(rawKey)
      } else {
        errors.push({
          key: rawKey,
          code: "InternalError",
          message: safeErrorMessage(e),
        })
      }
    }
  }

  const deletedXml = quiet
    ? ""
    : deleted
        .map((k) => `  <Deleted><Key>${xmlEscape(k)}</Key></Deleted>`)
        .join("\n")
  const errorsXml = errors
    .map(
      (e) =>
        `  <Error><Key>${xmlEscape(e.key)}</Key><Code>${xmlEscape(e.code)}</Code><Message>${xmlEscape(e.message)}</Message></Error>`,
    )
    .join("\n")

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<DeleteResult xmlns="${S3_XMLNS}">
${deletedXml}
${errorsXml}
</DeleteResult>`
  return s3XmlResponse(xml, 200, {}, c)
}

// =============================================================================
// Multipart Upload Handlers (Persisted via session-store across Isolates)
// =============================================================================

function newS3UploadId(): string {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
      return `s3mp_${crypto.randomUUID().replace(/-/g, "")}`
    }
  } catch {}
  return `s3mp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

async function handleCreateMultipartUpload(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
  key: string,
): Promise<Response> {
  if (!canWrite(auth.user)) {
    return s3Error("AccessDenied", "Write permission required", 403, key, c)
  }
  if (!isValidS3Key(key)) {
    return s3Error("InvalidArgument", "Invalid object key", 400, key, c)
  }
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response

  const virtualPath = joinBucketObjectPath(resolved.bucketRoot, key)
  if (!isWithinUserRoot(auth.user, virtualPath)) {
    return s3Error("AccessDenied", "Object is outside the user's root path", 403, key, c)
  }
  const parentDir =
    virtualPath.lastIndexOf("/") > 0
      ? virtualPath.slice(0, virtualPath.lastIndexOf("/"))
      : "/"
  if (await metaWriteDenied(c, auth.user, parentDir)) {
    return s3Error("AccessDenied", "Write permission denied for this path", 403, key, c)
  }

  const ctx = getCtx(c)
  try {
    await ensureParentDirs(resolved.bucketRoot, key, ctx)
    const dirResolved = await resolvePath(parentDir, c.env)
    if (dirResolved.isVirtual || !dirResolved.storage) {
      return s3Error("NoSuchBucket", "Target storage not found.", 404, bucket, c)
    }

    const fileName = virtualPath.split("/").pop() || key
    const driver: any = await getDriver(
      dirResolved.storage.driver,
      dirResolved.storage,
    )

    let mode: "driver" | "buffered" = "buffered"
    let driverSession: string | undefined
    let sequential = false
    const declaredSize = Number.parseInt(
      c.req.header("x-amz-meta-filesize") || "0",
      10,
    )

    if (
      typeof driver.createUploadSession === "function" &&
      typeof driver.uploadPart === "function" &&
      typeof driver.completeUploadSession === "function"
    ) {
      // S3 / R2 / GoogleDrive 等支持不定长流式分片上传的驱动直接原生桥接，突破单机内存与 100MB 限制
      try {
        const info = await driver.createUploadSession(
          parentDir,
          dirResolved.physical!,
          fileName,
          Number.isFinite(declaredSize) && declaredSize > 0 ? declaredSize : 0,
          "",
          0,
        )
        if (info?.session) {
          mode = "driver"
          driverSession = String(info.session)
          sequential = driver.sequentialUpload === true
        }
        await flushPendingDriverState(
          dirResolved.storage.driver,
          dirResolved.storage,
          driver,
          ctx,
        )
      } catch {
        // 某些网盘驱动要求预先提供精确文件大小（如 189/weiyun），回退到 buffered 模式
        mode = "buffered"
        sequential = false
      }
    }

    const uploadId = newS3UploadId()
    const session: S3MultipartSession = {
      uploadId,
      bucket,
      key,
      virtualPath,
      mode,
      driverSession,
      sequential,
      storageDriver: dirResolved.storage.driver,
      contentType: c.req.header("content-type") || contentTypeForPath(virtualPath),
      ownerId: auth.user.id ?? 0,
      ownerMode: auth.mode,
      createdAt: new Date().toISOString(),
    }
    await putSessionJson(s3MpMetaKey(uploadId), session, c.env, S3_MP_TTL_MS)

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<InitiateMultipartUploadResult xmlns="${S3_XMLNS}">
  <Bucket>${xmlEscape(bucket)}</Bucket>
  <Key>${xmlEscape(key)}</Key>
  <UploadId>${xmlEscape(uploadId)}</UploadId>
</InitiateMultipartUploadResult>`
    return s3XmlResponse(xml, 200, {}, c)
  } catch (e: any) {
    return s3Error("InternalError", safeErrorMessage(e), 500, key, c)
  }
}

function canAccessS3Multipart(
  session: S3MultipartSession | null,
  auth: S3AuthContext,
  bucket: string,
  key: string,
): session is S3MultipartSession {
  if (!session) return false
  if (session.bucket !== bucket || session.key !== key) return false
  if (isAdmin(auth.user)) return true
  if (auth.personalBuckets) {
    const root = auth.personalBuckets.find(b => b.name === bucket)?.path
    if (!root || session.virtualPath !== joinBucketObjectPath(root, key)) return false
  }
  return session.ownerMode === auth.mode && session.ownerId === (auth.user.id ?? -1)
}

async function handleUploadPart(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
  key: string,
  uploadId: string,
  partNumberRaw: string,
): Promise<Response> {
  if (!canWrite(auth.user)) {
    return s3Error("AccessDenied", "Write permission required", 403, key, c)
  }
  const partNumber = Number.parseInt(partNumberRaw, 10)
  if (!Number.isFinite(partNumber) || partNumber < 1 || partNumber > 10000) {
    return s3Error(
      "InvalidArgument",
      "Part number must be an integer between 1 and 10000.",
      400,
      key,
      c,
    )
  }

  const session = await getSessionJson<S3MultipartSession>(
    s3MpMetaKey(uploadId),
    c.env,
  )
  if (!canAccessS3Multipart(session, auth, bucket, key)) {
    return s3Error(
      "NoSuchUpload",
      "The specified multipart upload does not exist.",
      404,
      key,
      c,
    )
  }

  // ── 顺序流式驱动分支（如 GoogleDrive Resumable Upload）──────────────────────
  // 采用单键原子状态（s3MpStateKey），每片仅 1 次写入 + 清理前一片旧键：
  // 1) 先查本片是否已存在，保证网络重试时幂等返回 200（即使前一片旧键已被清理）；
  // 2) 若前一片状态未就绪，在读取大请求体前立即返回可重试 503 SlowDown，绝不静默回退到 offset=0。
  if (session.mode === "driver" && session.driverSession && session.sequential) {
    const existingSelf = await getSessionJson<S3SequentialState>(
      s3MpStateKey(uploadId, partNumber),
      c.env,
    )
    if (existingSelf) {
      const body = await readVerifiedS3Body(c, auth, true)
      if (!body.ok) return body.response
      const selfPart = existingSelf.parts?.find(
        (p) => p.partNumber === partNumber,
      )
      if (
        selfPart &&
        selfPart.etag === body.md5Hex &&
        selfPart.size === body.data.length
      ) {
        return s3EmptyResponse(200, { ETag: `"${body.md5Hex}"` }, c)
      }
      return s3Error(
        "InvalidPart",
        `Part ${partNumber} was already uploaded with different content.`,
        409,
        key,
        c,
      )
    }

    let activeDriverSession = session.driverSession
    let priorParts: S3MultipartPartRecord[] = []
    if (partNumber > 1) {
      const prevState = await getSessionJson<S3SequentialState>(
        s3MpStateKey(uploadId, partNumber - 1),
        c.env,
      )
      if (!prevState?.driverSession) {
        return s3Error(
          "SlowDown",
          `Part ${partNumber} arrived before part ${partNumber - 1} completed. Upload parts sequentially (e.g. rclone --s3-upload-concurrency 1) or retry shortly.`,
          503,
          key,
          c,
          { "Retry-After": "1" },
        )
      }
      activeDriverSession = prevState.driverSession
      priorParts = Array.isArray(prevState.parts) ? prevState.parts : []
    }

    const body = await readVerifiedS3Body(c, auth, true)
    if (!body.ok) return body.response

    const ctx = getCtx(c)
    try {
      const parentDir =
        session.virtualPath.lastIndexOf("/") > 0
          ? session.virtualPath.slice(0, session.virtualPath.lastIndexOf("/"))
          : "/"
      const dirResolved = await resolvePath(parentDir, c.env)
      if (dirResolved.isVirtual || !dirResolved.storage) {
        return s3Error("InternalError", "Target storage not found", 500, key, c)
      }
      const driver: any = await getDriver(
        dirResolved.storage.driver,
        dirResolved.storage,
      )
      let driverTag = body.md5Hex
      let nextDriverSession = activeDriverSession
      try {
        const res = await driver.uploadPart(
          activeDriverSession,
          partNumber,
          body.data,
        )
        driverTag = res?.etag || res?.partMd5 || body.md5Hex
        if (typeof res?.nextSession === "string" && res.nextSession) {
          nextDriverSession = res.nextSession
        }
      } finally {
        await flushPendingDriverState(
          dirResolved.storage.driver,
          dirResolved.storage,
          driver,
          ctx,
        )
      }

      const partRecord: S3MultipartPartRecord = {
        partNumber,
        etag: body.md5Hex,
        driverTag,
        size: body.data.length,
        lastModified: new Date().toISOString(),
      }
      const nextState: S3SequentialState = {
        driverSession: nextDriverSession,
        parts: [...priorParts, partRecord],
      }
      await putSessionJson(
        s3MpStateKey(uploadId, partNumber),
        nextState,
        c.env,
        S3_MP_TTL_MS,
      )

      if (partNumber > 1) {
        const dropPrev = deleteSessionJson(
          s3MpStateKey(uploadId, partNumber - 1),
          c.env,
        ).catch(() => {})
        if (ctx.waitUntil) {
          ctx.waitUntil(dropPrev)
        } else {
          await dropPrev
        }
      }

      return s3EmptyResponse(200, { ETag: `"${body.md5Hex}"` }, c)
    } catch (e: any) {
      return s3Error("InternalError", safeErrorMessage(e), 500, key, c)
    }
  }

  // ── 并发原生分片（R2 / S3）与 buffered 回退分支 ──────────────────────────────
  const body = await readVerifiedS3Body(c, auth, true)
  if (!body.ok) return body.response

  const ctx = getCtx(c)
  try {
    let driverTag: string | undefined
    let dataBase64: string | undefined

    if (session.mode === "driver" && session.driverSession) {
      const parentDir =
        session.virtualPath.lastIndexOf("/") > 0
          ? session.virtualPath.slice(0, session.virtualPath.lastIndexOf("/"))
          : "/"
      const dirResolved = await resolvePath(parentDir, c.env)
      if (dirResolved.isVirtual || !dirResolved.storage) {
        return s3Error("InternalError", "Target storage not found", 500, key, c)
      }
      const driver: any = await getDriver(
        dirResolved.storage.driver,
        dirResolved.storage,
      )
      try {
        const res = await driver.uploadPart(
          session.driverSession,
          partNumber,
          body.data,
        )
        driverTag = res?.etag || res?.partMd5 || body.md5Hex
      } finally {
        await flushPendingDriverState(
          dirResolved.storage.driver,
          dirResolved.storage,
          driver,
          ctx,
        )
      }
    } else {
      // buffered 回退模式（无原生分片能力的存储）：受 MAX_UPLOAD 约束
      const maxTotal = getUploadSizeLimit(c, false)
      if (body.data.length > maxTotal) {
        return s3Error(
          "EntityTooLarge",
          `Part exceeds the ${maxTotal} byte buffered upload limit`,
          400,
          key,
          c,
        )
      }
      dataBase64 = bytesToBase64(body.data)
    }

    const record: S3MultipartPartRecord = {
      partNumber,
      etag: body.md5Hex,
      driverTag,
      size: body.data.length,
      lastModified: new Date().toISOString(),
      dataBase64,
    }
    await putSessionJson(
      s3MpPartKey(uploadId, partNumber),
      record,
      c.env,
      S3_MP_TTL_MS,
    )

    return s3EmptyResponse(200, { ETag: `"${body.md5Hex}"` }, c)
  } catch (e: any) {
    return s3Error("InternalError", safeErrorMessage(e), 500, key, c)
  }
}

async function handleListMultipartUploads(
  c: any,
  cfg: S3Config,
  auth: S3AuthContext,
  bucket: string,
): Promise<Response> {
  const resolved = await resolveBucketRoot(c, cfg, auth, bucket)
  if (!resolved.ok) return resolved.response

  const keys = await listSessionKeys(S3_MP_META_PREFIX, c.env)
  const uploads: S3MultipartSession[] = []
  for (const k of keys) {
    const sess = await getSessionJson<S3MultipartSession>(k, c.env)
    if (!sess || sess.bucket !== bucket) continue
    if (!canAccessS3Multipart(sess, auth, bucket, sess.key)) continue
    uploads.push(sess)
  }
  uploads.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

  const uploadsXml = uploads
    .map(
      (u) => `  <Upload>
    <Key>${xmlEscape(u.key)}</Key>
    <UploadId>${xmlEscape(u.uploadId)}</UploadId>
    <Initiator><ID>openlist</ID><DisplayName>openlist</DisplayName></Initiator>
    <Owner><ID>openlist</ID><DisplayName>openlist</DisplayName></Owner>
    <StorageClass>STANDARD</StorageClass>
    <Initiated>${xmlEscape(u.createdAt)}</Initiated>
  </Upload>`,
    )
    .join("\n")

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListMultipartUploadsResult xmlns="${S3_XMLNS}">
  <Bucket>${xmlEscape(bucket)}</Bucket>
  <MaxUploads>1000</MaxUploads>
  <IsTruncated>false</IsTruncated>
${uploadsXml}
</ListMultipartUploadsResult>`
  return s3XmlResponse(xml, 200, {}, c)
}

async function handleListParts(
  c: any,
  auth: S3AuthContext,
  bucket: string,
  key: string,
  uploadId: string,
): Promise<Response> {
  const session = await getSessionJson<S3MultipartSession>(
    s3MpMetaKey(uploadId),
    c.env,
  )
  if (!canAccessS3Multipart(session, auth, bucket, key)) {
    return s3Error(
      "NoSuchUpload",
      "The specified multipart upload does not exist.",
      404,
      key,
      c,
    )
  }

  const parts: S3MultipartPartRecord[] = []
  if (session.sequential) {
    const stateKeys = await listSessionKeys(
      `${S3_MP_STATE_PREFIX}${uploadId}:`,
      c.env,
    )
    let latestKey = ""
    let latestNum = 0
    for (const sk of stateKeys) {
      const num = Number.parseInt(sk.slice(`${S3_MP_STATE_PREFIX}${uploadId}:`.length), 10)
      if (Number.isFinite(num) && num >= latestNum) {
        latestNum = num
        latestKey = sk
      }
    }
    if (latestKey) {
      const st = await getSessionJson<S3SequentialState>(latestKey, c.env)
      if (Array.isArray(st?.parts)) {
        parts.push(...st.parts)
      }
    }
  } else {
    const partKeys = await listSessionKeys(
      `${S3_MP_PART_PREFIX}${uploadId}:`,
      c.env,
    )
    for (const pk of partKeys) {
      const rec = await getSessionJson<S3MultipartPartRecord>(pk, c.env)
      if (rec) parts.push(rec)
    }
  }
  parts.sort((a, b) => a.partNumber - b.partNumber)

  const partsXml = parts
    .map(
      (p) => `  <Part>
    <PartNumber>${p.partNumber}</PartNumber>
    <LastModified>${xmlEscape(p.lastModified)}</LastModified>
    <ETag>"${xmlEscape(p.etag)}"</ETag>
    <Size>${p.size}</Size>
  </Part>`,
    )
    .join("\n")

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListPartsResult xmlns="${S3_XMLNS}">
  <Bucket>${xmlEscape(bucket)}</Bucket>
  <Key>${xmlEscape(key)}</Key>
  <UploadId>${xmlEscape(uploadId)}</UploadId>
  <StorageClass>STANDARD</StorageClass>
  <MaxParts>1000</MaxParts>
  <IsTruncated>false</IsTruncated>
${partsXml}
</ListPartsResult>`
  return s3XmlResponse(xml, 200, {}, c)
}

async function cleanupS3Multipart(
  uploadId: string,
  partNumbers: number[],
  env: any,
  includeList = false,
  sequentialLastPart?: number,
): Promise<void> {
  const keySet = new Set<string>([s3MpMetaKey(uploadId)])
  if (sequentialLastPart !== undefined && sequentialLastPart > 0) {
    keySet.add(s3MpStateKey(uploadId, sequentialLastPart))
  } else {
    for (const pn of partNumbers) {
      keySet.add(s3MpPartKey(uploadId, pn))
    }
  }
  if (includeList) {
    const [extraParts, extraStates] = await Promise.all([
      listSessionKeys(`${S3_MP_PART_PREFIX}${uploadId}:`, env),
      listSessionKeys(`${S3_MP_STATE_PREFIX}${uploadId}:`, env),
    ])
    for (const k of extraParts) keySet.add(k)
    for (const k of extraStates) keySet.add(k)
  }
  await Promise.all(Array.from(keySet).map((k) => deleteSessionJson(k, env)))
}

async function handleCompleteMultipartUpload(
  c: any,
  auth: S3AuthContext,
  bucket: string,
  key: string,
  uploadId: string,
): Promise<Response> {
  if (!canWrite(auth.user)) {
    return s3Error("AccessDenied", "Write permission required", 403, key, c)
  }
  const session = await getSessionJson<S3MultipartSession>(
    s3MpMetaKey(uploadId),
    c.env,
  )
  if (!canAccessS3Multipart(session, auth, bucket, key)) {
    return s3Error(
      "NoSuchUpload",
      "The specified multipart upload does not exist.",
      404,
      key,
      c,
    )
  }

  const body = await readVerifiedS3Xml(c, auth)
  if (!body.ok) return body.response

  // 解析 <Part><PartNumber>N</PartNumber><ETag>...</ETag></Part>
  const requestedParts: Array<{ partNumber: number; etag: string }> = []
  const partBlockRe = /<Part(?:\s[^>]*)?>([\s\S]*?)<\/Part>/gi
  let pm: RegExpExecArray | null
  while ((pm = partBlockRe.exec(body.xml)) !== null) {
    const block = pm[1]
    const numMatch = /<PartNumber(?:\s[^>]*)?>\s*(\d+)\s*<\/PartNumber>/i.exec(block)
    const etagMatch = /<ETag(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/ETag>/i.exec(block)
    if (!numMatch) continue
    const partNumber = Number.parseInt(numMatch[1], 10)
    const etag = normalizeS3Etag(etagMatch?.[1] || "")
    requestedParts.push({ partNumber, etag })
  }

  if (requestedParts.length === 0) {
    return s3Error(
      "MalformedXML",
      "CompleteMultipartUpload requires at least one Part.",
      400,
      key,
      c,
    )
  }

  // 校验分片严格递增
  for (let i = 1; i < requestedParts.length; i++) {
    if (requestedParts[i].partNumber <= requestedParts[i - 1].partNumber) {
      return s3Error(
        "InvalidPartOrder",
        "The list of parts was not in ascending order.",
        400,
        key,
        c,
      )
    }
  }

  let storedParts: Array<S3MultipartPartRecord | null>
  let sequentialFinalDriverSession: string | undefined

  if (session.mode === "driver" && session.driverSession && session.sequential) {
    // 顺序流式驱动要求分片从 1 开始严格连续，仅需 1 次单键读取即可校验全部分片并拿到最新尾块状态
    for (let i = 0; i < requestedParts.length; i++) {
      if (requestedParts[i].partNumber !== i + 1) {
        return s3Error(
          "InvalidPartOrder",
          "Sequential multipart upload requires contiguous part numbers starting from 1.",
          400,
          key,
          c,
        )
      }
    }
    const lastPn = requestedParts[requestedParts.length - 1].partNumber
    const lastState = await getSessionJson<S3SequentialState>(
      s3MpStateKey(uploadId, lastPn),
      c.env,
    )
    if (!lastState?.driverSession || !Array.isArray(lastState.parts)) {
      return s3Error(
        "InvalidPart",
        `Part ${lastPn} could not be found.`,
        400,
        key,
        c,
      )
    }
    sequentialFinalDriverSession = lastState.driverSession
    const byNum = new Map<number, S3MultipartPartRecord>()
    for (const p of lastState.parts) {
      byNum.set(p.partNumber, p)
    }
    storedParts = requestedParts.map((rp) => byNum.get(rp.partNumber) ?? null)
  } else {
    // 按客户端请求的 PartNumber 直接读取每片记录（不受 KV list 最终一致性影响）
    storedParts = await Promise.all(
      requestedParts.map((rp) =>
        getSessionJson<S3MultipartPartRecord>(
          s3MpPartKey(uploadId, rp.partNumber),
          c.env,
        ),
      ),
    )
  }

  for (let i = 0; i < requestedParts.length; i++) {
    const reqPart = requestedParts[i]
    const stored = storedParts[i]
    if (!stored) {
      return s3Error(
        "InvalidPart",
        `Part ${reqPart.partNumber} could not be found.`,
        400,
        key,
        c,
      )
    }
    if (reqPart.etag && reqPart.etag !== stored.etag.toLowerCase()) {
      return s3Error(
        "InvalidPart",
        `ETag mismatch for part ${reqPart.partNumber}.`,
        400,
        key,
        c,
      )
    }
  }

  const validParts = storedParts as S3MultipartPartRecord[]
  const ctx = getCtx(c)

  try {
    if (session.mode === "driver" && session.driverSession) {
      const parentDir =
        session.virtualPath.lastIndexOf("/") > 0
          ? session.virtualPath.slice(0, session.virtualPath.lastIndexOf("/"))
          : "/"
      const dirResolved = await resolvePath(parentDir, c.env)
      if (dirResolved.isVirtual || !dirResolved.storage) {
        return s3Error("InternalError", "Target storage not found", 500, key, c)
      }
      const driver: any = await getDriver(
        dirResolved.storage.driver,
        dirResolved.storage,
      )
      try {
        const partTags = validParts.map((p) => p.driverTag || p.etag)
        const structuredParts = validParts.map((p) => ({
          partNumber: p.partNumber,
          etag: p.driverTag || p.etag,
        }))
        const finalDriverSession =
          sequentialFinalDriverSession || session.driverSession
        await driver.completeUploadSession(
          finalDriverSession,
          partTags,
          structuredParts,
        )
      } finally {
        await flushPendingDriverState(
          dirResolved.storage.driver,
          dirResolved.storage,
          driver,
          ctx,
        )
      }
    } else {
      const maxTotal = getUploadSizeLimit(c, false)
      const totalSize = validParts.reduce((acc, p) => acc + p.size, 0)
      if (totalSize > maxTotal) {
        return s3Error(
          "EntityTooLarge",
          `Combined multipart object exceeds the ${maxTotal} byte limit`,
          400,
          key,
          c,
        )
      }
      const combined = new Uint8Array(totalSize)
      let offset = 0
      for (const p of validParts) {
        if (p.dataBase64 === undefined) {
          return s3Error(
            "InvalidPart",
            `Part ${p.partNumber} payload is missing.`,
            400,
            key,
            c,
          )
        }
        const buf = base64ToBytes(p.dataBase64)
        combined.set(buf, offset)
        offset += buf.length
      }
      await putItem(session.virtualPath, combined, ctx)
    }

    // 计算标准 S3 Multipart ETag：MD5(concat(binaryMd5OfEachPart))-partCount
    const concatMd5 = new Uint8Array(validParts.length * 16)
    for (let i = 0; i < validParts.length; i++) {
      concatMd5.set(hexToBytes(validParts[i].etag), i * 16)
    }
    const finalEtag = `"${await md5(concatMd5)}-${validParts.length}"`

    await cleanupS3Multipart(
      uploadId,
      validParts.map((p) => p.partNumber),
      c.env,
      false,
      session.sequential
        ? validParts[validParts.length - 1]?.partNumber
        : undefined,
    )

    const location = `${new URL(c.req.url).origin}/s3/${encodeURIComponent(bucket)}/${encodeS3KeyForUrl(key)}`
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<CompleteMultipartUploadResult xmlns="${S3_XMLNS}">
  <Location>${xmlEscape(location)}</Location>
  <Bucket>${xmlEscape(bucket)}</Bucket>
  <Key>${xmlEscape(key)}</Key>
  <ETag>${formatXmlEtag(finalEtag)}</ETag>
</CompleteMultipartUploadResult>`
    return s3XmlResponse(xml, 200, { ETag: finalEtag }, c)
  } catch (e: any) {
    return s3Error("InternalError", safeErrorMessage(e), 500, key, c)
  }
}

async function handleAbortMultipartUpload(
  c: any,
  auth: S3AuthContext,
  bucket: string,
  key: string,
  uploadId: string,
): Promise<Response> {
  if (!canWrite(auth.user)) {
    return s3Error("AccessDenied", "Write permission required", 403, key, c)
  }
  const session = await getSessionJson<S3MultipartSession>(
    s3MpMetaKey(uploadId),
    c.env,
  )
  if (!canAccessS3Multipart(session, auth, bucket, key)) {
    return s3Error(
      "NoSuchUpload",
      "The specified multipart upload does not exist.",
      404,
      key,
      c,
    )
  }

  if (session.mode === "driver" && session.driverSession) {
    try {
      const parentDir =
        session.virtualPath.lastIndexOf("/") > 0
          ? session.virtualPath.slice(0, session.virtualPath.lastIndexOf("/"))
          : "/"
      const dirResolved = await resolvePath(parentDir, c.env)
      if (!dirResolved.isVirtual && dirResolved.storage) {
        const driver: any = await getDriver(
          dirResolved.storage.driver,
          dirResolved.storage,
        )
        if (typeof driver.abortUploadSession === "function") {
          await driver.abortUploadSession(session.driverSession)
        }
      }
    } catch {
      // 上游中止失败不阻断本地清理
    }
  }

  await cleanupS3Multipart(uploadId, [], c.env, true)
  return s3EmptyResponse(204, {}, c)
}

// =============================================================================
// Unified S3 Router Dispatcher
// =============================================================================

async function dispatchS3(c: any): Promise<Response> {
  const method = c.req.method.toUpperCase()

  // CORS 预检无需鉴权
  if (method === "OPTIONS") {
    return s3EmptyResponse(204, {}, c)
  }

  const cfg = await resolveS3Config(c)
  const authResult = await authenticateS3(c, cfg)
  if (!authResult.ok) return authResult.response
  const auth = authResult.auth

  const { bucket, key, endsWithSlash } = parseS3Path(c)
  const url = new URL(c.req.url)
  const hasQuery = (name: string) => url.searchParams.has(name)

  // Service-level: /s3 or /s3/
  if (!bucket) {
    if (method === "GET") return handleListBuckets(c, cfg, auth)
    return s3Error("MethodNotAllowed", `Method ${method} is not allowed on service root.`, 405, "/", c)
  }

  // Bucket-level: /s3/{bucket} or /s3/{bucket}/
  if (!key) {
    if (method === "HEAD") return handleHeadBucket(c, cfg, auth, bucket)
    if (method === "PUT") return handleCreateBucket(c, cfg, auth, bucket)
    if (method === "DELETE") return handleDeleteBucket(c, cfg, auth, bucket)
    if (method === "POST" && hasQuery("delete")) {
      return handleDeleteObjects(c, cfg, auth, bucket)
    }
    if (method === "GET") {
      if (hasQuery("location")) return handleGetBucketLocation(c, cfg, auth, bucket)
      if (hasQuery("versioning")) return handleGetBucketVersioning(c, cfg, auth, bucket)
      if (hasQuery("uploads")) return handleListMultipartUploads(c, cfg, auth, bucket)
      return handleListObjects(c, cfg, auth, bucket)
    }
    return s3Error("MethodNotAllowed", `Method ${method} is not allowed on bucket.`, 405, bucket, c)
  }

  // Object-level: /s3/{bucket}/{key}
  const uploadId = url.searchParams.get("uploadId") || ""
  const partNumber = url.searchParams.get("partNumber") || ""

  if (method === "HEAD") {
    return handleHeadObject(c, cfg, auth, bucket, key, endsWithSlash)
  }
  if (method === "GET") {
    if (uploadId) return handleListParts(c, auth, bucket, key, uploadId)
    return handleGetObject(c, cfg, auth, bucket, key, endsWithSlash)
  }
  if (method === "POST") {
    if (hasQuery("uploads")) {
      return handleCreateMultipartUpload(c, cfg, auth, bucket, key)
    }
    if (uploadId) {
      return handleCompleteMultipartUpload(c, auth, bucket, key, uploadId)
    }
    return s3Error("NotImplemented", "Unsupported POST operation on object.", 501, key, c)
  }
  if (method === "PUT") {
    if (uploadId && partNumber) {
      return handleUploadPart(c, cfg, auth, bucket, key, uploadId, partNumber)
    }
    const copySource = c.req.header("x-amz-copy-source")
    if (copySource) {
      return handleCopyObject(c, cfg, auth, bucket, key, copySource)
    }
    return handlePutObject(c, cfg, auth, bucket, key, endsWithSlash)
  }
  if (method === "DELETE") {
    if (uploadId) {
      return handleAbortMultipartUpload(c, auth, bucket, key, uploadId)
    }
    return handleDeleteObject(c, cfg, auth, bucket, key)
  }

  return s3Error("MethodNotAllowed", `Method ${method} is not allowed.`, 405, key, c)
}

s3Router.all("/", dispatchS3)
s3Router.all("/*", dispatchS3)

export { EMPTY_PAYLOAD_SHA256 }
