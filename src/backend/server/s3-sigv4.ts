/**
 * AWS Signature Version 4 (SigV4) 服务端验签 + AWS Chunked Payload 解码器。
 *
 * 设计要点：
 * - 纯 WebCrypto + Uint8Array 实现，不依赖 Node `Buffer` 或 WASM，
 *   可无差异运行于 Cloudflare Workers、EdgeOne、阿里云 ESA 与 Node.js。
 * - 同时支持：
 *     1. Header 签名：`Authorization: AWS4-HMAC-SHA256 Credential=..., SignedHeaders=..., Signature=...`
 *     2. Presigned URL 查询参数签名：`?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=...`
 *     3. AWS Chunked Streaming Payload 解码（`STREAMING-AWS4-HMAC-SHA256-PAYLOAD`、
 *        `STREAMING-UNSIGNED-PAYLOAD-TRAILER` 等），兼容 AWS SDK v3 / aws-cli / rclone / mc。
 */
import {
  getSigningKey,
  hmacSha256Hex,
  rfc3986UriEncode,
  sha256Hex,
} from "../drivers/s3/sigv4"

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000 // ±15 分钟（AWS SigV4 规范）
const MAX_PRESIGN_EXPIRES_SEC = 7 * 24 * 60 * 60 // 7 天

export type SigV4VerifyResult =
  | {
      ok: true
      accessKeyId: string
      region: string
      service: string
      dateStamp: string
      amzDate: string
      payloadHash: string
      presigned: boolean
    }
  | {
      ok: false
      code:
        | "AccessDenied"
        | "InvalidAccessKeyId"
        | "SignatureDoesNotMatch"
        | "RequestTimeTooSkewed"
        | "AuthorizationHeaderMalformed"
        | "AuthorizationQueryParametersError"
      message: string
      status: number
    }

export type SecretLookup = (
  accessKeyId: string,
) => Promise<string | null> | string | null

/** 常量时间十六进制字符串比对，防止签名验证时序侧信道 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

/** 检测请求是否携带 AWS SigV4 凭证（Header 或 Presigned Query） */
export function hasSigV4Auth(req: Request): boolean {
  const auth = req.headers.get("authorization") || ""
  if (/^AWS4-HMAC-SHA256\b/i.test(auth.trim())) return true
  const url = new URL(req.url)
  return (
    (url.searchParams.get("X-Amz-Algorithm") || "").toUpperCase() ===
    "AWS4-HMAC-SHA256"
  )
}

/** 解析 `YYYYMMDDTHHMMSSZ` 为 UTC 毫秒时间戳，格式非法返回 NaN */
function parseAmzDate(amzDate: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate)
  if (!m) return Number.NaN
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  )
}

/** 将 RFC 2822 / HTTP-date 的 `Date` 请求头转为 `YYYYMMDDTHHMMSSZ` */
function httpDateToAmzDate(raw: string): string | null {
  const ts = Date.parse(raw)
  if (!Number.isFinite(ts)) return null
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, "0")
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  )
}

/**
 * 规范化 Canonical URI（按段解码再 RFC3986 编码，保留斜杠结构与已编码斜杠）。
 */
export function buildCanonicalUri(rawPathname: string): string {
  if (!rawPathname || rawPathname === "/") return "/"
  const segments = rawPathname.split("/")
  return segments
    .map((seg) => {
      if (!seg) return ""
      let decoded: string
      try {
        decoded = decodeURIComponent(seg)
      } catch {
        decoded = seg
      }
      return rfc3986UriEncode(decoded, true)
    })
    .join("/")
}

/**
 * 从原始 URL search 串构建 Canonical Query String。
 * 注意：必须从原始 search 解析（而非只用 searchParams），以便保留空值参数
 * 如 `?uploads` / `?location` / `?delete` 编码为 `uploads=`，并按编码后的
 * `(key, value)` 双重字典序排序（AWS SigV4 规范）。
 */
export function buildCanonicalQueryString(
  rawSearch: string,
  excludeLowerKeys?: ReadonlySet<string>,
): string {
  const trimmed = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch
  if (!trimmed) return ""

  const pairs: Array<[string, string]> = []
  for (const part of trimmed.split("&")) {
    if (!part) continue
    const eqIdx = part.indexOf("=")
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : ""
    let key: string
    let val: string
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "))
    } catch {
      key = rawKey
    }
    try {
      val = decodeURIComponent(rawVal.replace(/\+/g, " "))
    } catch {
      val = rawVal
    }
    if (excludeLowerKeys && excludeLowerKeys.has(key.toLowerCase())) {
      continue
    }
    pairs.push([rfc3986UriEncode(key, true), rfc3986UriEncode(val, true)])
  }

  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1
    return 0
  })

  return pairs.map(([k, v]) => `${k}=${v}`).join("&")
}

function buildCanonicalHeaders(
  req: Request,
  url: URL,
  signedHeaderNames: string[],
): string {
  let out = ""
  for (const name of signedHeaderNames) {
    let val = req.headers.get(name)
    if ((val === null || val === "") && name === "host") {
      val = url.host
    }
    const normalized = (val || "")
      .trim()
      .replace(/[ \t]+/g, " ")
    out += `${name}:${normalized}\n`
  }
  return out
}

function parseAuthorizationHeader(header: string): {
  credential: string
  signedHeaders: string
  signature: string
} | null {
  const trimmed = header.trim()
  if (!/^AWS4-HMAC-SHA256\s+/i.test(trimmed)) return null
  const rest = trimmed.replace(/^AWS4-HMAC-SHA256\s+/i, "")
  const fields: Record<string, string> = {}
  for (const part of rest.split(",")) {
    const piece = part.trim()
    const eq = piece.indexOf("=")
    if (eq <= 0) continue
    const k = piece.slice(0, eq).trim()
    const v = piece.slice(eq + 1).trim()
    fields[k] = v
  }
  if (!fields.Credential || !fields.SignedHeaders || !fields.Signature) {
    return null
  }
  return {
    credential: fields.Credential,
    signedHeaders: fields.SignedHeaders,
    signature: fields.Signature,
  }
}

function parseCredential(credential: string): {
  accessKeyId: string
  dateStamp: string
  region: string
  service: string
} | null {
  const parts = credential.split("/")
  if (parts.length !== 5 || parts[4] !== "aws4_request") return null
  const [accessKeyId, dateStamp, region, service] = parts
  if (!accessKeyId || !/^\d{8}$/.test(dateStamp) || !region || !service) {
    return null
  }
  return { accessKeyId, dateStamp, region, service }
}

/**
 * 校验 AWS SigV4 签名（自动识别 Header 签名与 Presigned URL 查询参数签名）。
 */
export async function verifySigV4Request(
  req: Request,
  lookupSecret: SecretLookup,
  opts: { nowMs?: number } = {},
): Promise<SigV4VerifyResult> {
  const nowMs = opts.nowMs ?? Date.now()
  const url = new URL(req.url)
  const authHeader = req.headers.get("authorization") || ""

  // 分支 1：Header SigV4
  if (/^AWS4-HMAC-SHA256\b/i.test(authHeader.trim())) {
    const parsed = parseAuthorizationHeader(authHeader)
    if (!parsed) {
      return {
        ok: false,
        code: "AuthorizationHeaderMalformed",
        message: "The authorization header is malformed.",
        status: 400,
      }
    }
    const cred = parseCredential(parsed.credential)
    if (!cred) {
      return {
        ok: false,
        code: "AuthorizationHeaderMalformed",
        message: "The Credential component of the authorization header is malformed.",
        status: 400,
      }
    }
    if (cred.service !== "s3") {
      return {
        ok: false,
        code: "AuthorizationHeaderMalformed",
        message: "Credential scope service must be s3.",
        status: 400,
      }
    }

    const amzDate =
      req.headers.get("x-amz-date")?.trim() ||
      (req.headers.get("date")
        ? httpDateToAmzDate(req.headers.get("date")!)
        : null)
    if (!amzDate) {
      return {
        ok: false,
        code: "AccessDenied",
        message: "AWS authentication requires a valid Date or x-amz-date header.",
        status: 403,
      }
    }
    const reqTs = parseAmzDate(amzDate)
    if (!Number.isFinite(reqTs) || amzDate.slice(0, 8) !== cred.dateStamp) {
      return {
        ok: false,
        code: "AuthorizationHeaderMalformed",
        message: "x-amz-date does not match credential scope date.",
        status: 400,
      }
    }
    if (Math.abs(nowMs - reqTs) > MAX_CLOCK_SKEW_MS) {
      return {
        ok: false,
        code: "RequestTimeTooSkewed",
        message:
          "The difference between the request time and the current time is too large.",
        status: 403,
      }
    }

    const secretKey = await lookupSecret(cred.accessKeyId)
    if (!secretKey) {
      return {
        ok: false,
        code: "InvalidAccessKeyId",
        message: "The AWS Access Key Id you provided does not exist in our records.",
        status: 403,
      }
    }

    const signedHeaderNames = parsed.signedHeaders
      .split(";")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    if (signedHeaderNames.length === 0) {
      return {
        ok: false,
        code: "AuthorizationHeaderMalformed",
        message: "SignedHeaders must not be empty.",
        status: 400,
      }
    }

    const payloadHash =
      req.headers.get("x-amz-content-sha256")?.trim() || "UNSIGNED-PAYLOAD"
    const canonicalUri = buildCanonicalUri(url.pathname)
    const canonicalQuery = buildCanonicalQueryString(url.search)
    const canonicalHeaders = buildCanonicalHeaders(req, url, signedHeaderNames)
    const signedHeadersStr = signedHeaderNames.join(";")

    const canonicalRequest = [
      req.method.toUpperCase(),
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeadersStr,
      payloadHash,
    ].join("\n")

    const credentialScope = `${cred.dateStamp}/${cred.region}/${cred.service}/aws4_request`
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      await sha256Hex(canonicalRequest),
    ].join("\n")

    const signingKey = await getSigningKey(
      secretKey,
      cred.dateStamp,
      cred.region,
      cred.service,
    )
    const expectedSig = await hmacSha256Hex(signingKey, stringToSign)

    if (!timingSafeEqualStr(expectedSig, parsed.signature.toLowerCase())) {
      return {
        ok: false,
        code: "SignatureDoesNotMatch",
        message:
          "The request signature we calculated does not match the signature you provided.",
        status: 403,
      }
    }

    return {
      ok: true,
      accessKeyId: cred.accessKeyId,
      region: cred.region,
      service: cred.service,
      dateStamp: cred.dateStamp,
      amzDate,
      payloadHash,
      presigned: false,
    }
  }

  // 分支 2：Presigned URL 查询参数 SigV4
  const algo = (url.searchParams.get("X-Amz-Algorithm") || "").toUpperCase()
  if (algo === "AWS4-HMAC-SHA256") {
    const credential = url.searchParams.get("X-Amz-Credential") || ""
    const amzDate = url.searchParams.get("X-Amz-Date") || ""
    const expiresRaw = url.searchParams.get("X-Amz-Expires") || ""
    const signedHeaders = url.searchParams.get("X-Amz-SignedHeaders") || ""
    const signature = url.searchParams.get("X-Amz-Signature") || ""

    if (!credential || !amzDate || !expiresRaw || !signedHeaders || !signature) {
      return {
        ok: false,
        code: "AuthorizationQueryParametersError",
        message: "Missing required X-Amz query parameters.",
        status: 400,
      }
    }

    const cred = parseCredential(credential)
    if (!cred || cred.service !== "s3") {
      return {
        ok: false,
        code: "AuthorizationQueryParametersError",
        message: "X-Amz-Credential is malformed.",
        status: 400,
      }
    }

    const reqTs = parseAmzDate(amzDate)
    const expiresSec = Number.parseInt(expiresRaw, 10)
    if (
      !Number.isFinite(reqTs) ||
      amzDate.slice(0, 8) !== cred.dateStamp ||
      !Number.isFinite(expiresSec) ||
      expiresSec <= 0 ||
      expiresSec > MAX_PRESIGN_EXPIRES_SEC
    ) {
      return {
        ok: false,
        code: "AuthorizationQueryParametersError",
        message: "Invalid X-Amz-Date or X-Amz-Expires.",
        status: 400,
      }
    }

    if (nowMs > reqTs + expiresSec * 1000 || reqTs - nowMs > MAX_CLOCK_SKEW_MS) {
      return {
        ok: false,
        code: "AccessDenied",
        message: "Request has expired.",
        status: 403,
      }
    }

    const secretKey = await lookupSecret(cred.accessKeyId)
    if (!secretKey) {
      return {
        ok: false,
        code: "InvalidAccessKeyId",
        message: "The AWS Access Key Id you provided does not exist in our records.",
        status: 403,
      }
    }

    const signedHeaderNames = signedHeaders
      .split(";")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    const canonicalUri = buildCanonicalUri(url.pathname)
    const canonicalQuery = buildCanonicalQueryString(
      url.search,
      new Set(["x-amz-signature"]),
    )
    const canonicalHeaders = buildCanonicalHeaders(req, url, signedHeaderNames)
    const signedHeadersStr = signedHeaderNames.join(";")
    const payloadHash = "UNSIGNED-PAYLOAD"

    const canonicalRequest = [
      req.method.toUpperCase(),
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeadersStr,
      payloadHash,
    ].join("\n")

    const credentialScope = `${cred.dateStamp}/${cred.region}/${cred.service}/aws4_request`
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      await sha256Hex(canonicalRequest),
    ].join("\n")

    const signingKey = await getSigningKey(
      secretKey,
      cred.dateStamp,
      cred.region,
      cred.service,
    )
    const expectedSig = await hmacSha256Hex(signingKey, stringToSign)

    if (!timingSafeEqualStr(expectedSig, signature.toLowerCase())) {
      return {
        ok: false,
        code: "SignatureDoesNotMatch",
        message:
          "The request signature we calculated does not match the signature you provided.",
        status: 403,
      }
    }

    return {
      ok: true,
      accessKeyId: cred.accessKeyId,
      region: cred.region,
      service: cred.service,
      dateStamp: cred.dateStamp,
      amzDate,
      payloadHash,
      presigned: true,
    }
  }

  return {
    ok: false,
    code: "AccessDenied",
    message: "Authentication required",
    status: 403,
  }
}

export function isAwsChunkedPayload(payloadHash: string): boolean {
  return payloadHash.toUpperCase().startsWith("STREAMING-")
}

/**
 * 解码 AWS Chunked Transfer Encoding 载荷（纯 Uint8Array，不依赖 Node Buffer）。
 *
 * 帧格式：
 *   `<hex-len>[;chunk-signature=<hex>]\r\n<chunk-bytes>\r\n` ... `0[;chunk-signature=<hex>]\r\n[trailers]\r\n`
 */
export function decodeAwsChunkedBody(
  raw: Uint8Array,
  maxBytes: number,
):
  | { ok: true; data: Uint8Array }
  | { ok: false; code: "EntityTooLarge" | "IncompleteBody"; message: string } {
  const chunks: Uint8Array[] = []
  let total = 0
  let pos = 0
  const decoder = new TextDecoder()

  const findCrLf = (start: number): number => {
    for (let i = start; i + 1 < raw.length; i++) {
      if (raw[i] === 0x0d && raw[i + 1] === 0x0a) return i
    }
    return -1
  }

  while (pos < raw.length) {
    const lineEnd = findCrLf(pos)
    if (lineEnd === -1) {
      return {
        ok: false,
        code: "IncompleteBody",
        message: "Malformed AWS chunked payload header.",
      }
    }
    const headerLine = decoder.decode(raw.subarray(pos, lineEnd)).trim()
    const semiIdx = headerLine.indexOf(";")
    const sizeHex = (semiIdx >= 0 ? headerLine.slice(0, semiIdx) : headerLine).trim()
    if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
      return {
        ok: false,
        code: "IncompleteBody",
        message: "Invalid chunk size in AWS chunked payload.",
      }
    }
    const chunkSize = Number.parseInt(sizeHex, 16)
    pos = lineEnd + 2

    if (chunkSize === 0) {
      break
    }

    if (total + chunkSize > maxBytes) {
      return {
        ok: false,
        code: "EntityTooLarge",
        message: `Object exceeds the ${maxBytes} byte limit`,
      }
    }

    if (pos + chunkSize > raw.length) {
      return {
        ok: false,
        code: "IncompleteBody",
        message: "Truncated AWS chunked payload.",
      }
    }

    chunks.push(raw.subarray(pos, pos + chunkSize))
    total += chunkSize
    pos += chunkSize

    // 跳过分片尾部 CRLF
    if (pos + 1 < raw.length && raw[pos] === 0x0d && raw[pos + 1] === 0x0a) {
      pos += 2
    }
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return { ok: true, data: out }
}
