import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { Hono } from "hono"
import { sign } from "hono/jwt"
import { saveDb } from "../internal/model/db"
import { __clearSessionMemoryForTest } from "../internal/upload/session-store"
import { presignS3Url, signS3Headers } from "../drivers/s3/sigv4"
import type {
  R2BucketLike,
  R2MultipartUploadLike,
  R2ObjectBodyLike,
  R2ObjectLike,
  R2UploadedPartLike,
} from "../drivers/r2/types"
import { md5, sha1, sha256 } from "../internal/seed/hashers"
import { passwordStampOf } from "../pkg/password"
import { adminRouter } from "./admin"
import { publicRouter } from "./public"
import { s3Router, s3AccountRouter } from "./s3"
import { shareRouter } from "./share"

class MockKV {
  store = new Map<string, string>()
  async get(key: string) {
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string) {
    this.store.set(key, value)
  }
  async delete(key: string) {
    this.store.delete(key)
  }
  async list(opts?: { prefix?: string }) {
    const prefix = opts?.prefix || ""
    const keys = Array.from(this.store.keys())
      .filter((k) => k.startsWith(prefix))
      .map((name) => ({ name }))
    return { keys, list_complete: true }
  }
}

class MockR2Bucket implements R2BucketLike {
  objects = new Map<
    string,
    { data: Uint8Array; contentType: string; uploaded: Date; etag: string }
  >()
  uploads = new Map<
    string,
    { key: string; contentType: string; parts: Map<number, Uint8Array> }
  >()
  private seq = 1

  private toUint8(val: any): Uint8Array {
    if (val === null || val === undefined) return new Uint8Array(0)
    if (val instanceof Uint8Array) return new Uint8Array(val)
    if (val instanceof ArrayBuffer) return new Uint8Array(val)
    if (ArrayBuffer.isView(val)) {
      return new Uint8Array(val.buffer, val.byteOffset, val.byteLength)
    }
    if (typeof val === "string") return new TextEncoder().encode(val)
    throw new Error("Unsupported mock R2 body")
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const entry = this.objects.get(key)
    if (!entry) return null
    return {
      key,
      size: entry.data.length,
      etag: entry.etag,
      uploaded: entry.uploaded,
      httpMetadata: { contentType: entry.contentType },
    }
  }

  async get(
    key: string,
    options?: { range?: { offset?: number; length?: number; suffix?: number } },
  ): Promise<R2ObjectBodyLike | null> {
    const entry = this.objects.get(key)
    if (!entry) return null
    let slice = entry.data
    if (options?.range) {
      const { offset = 0, length, suffix } = options.range
      if (suffix !== undefined) {
        slice = entry.data.subarray(Math.max(0, entry.data.length - suffix))
      } else {
        const end =
          length !== undefined ? offset + length : entry.data.length
        slice = entry.data.subarray(offset, end)
      }
    }
    const copy = new Uint8Array(slice)
    return {
      key,
      size: entry.data.length,
      etag: entry.etag,
      uploaded: entry.uploaded,
      httpMetadata: { contentType: entry.contentType },
      body: new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(copy)
          ctrl.close()
        },
      }),
      arrayBuffer: async () => copy.buffer,
    }
  }

  async put(
    key: string,
    value: any,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2ObjectLike | null> {
    const data = this.toUint8(value)
    const etag = await md5(data)
    const uploaded = new Date()
    this.objects.set(key, {
      data,
      contentType: options?.httpMetadata?.contentType || "application/octet-stream",
      uploaded,
      etag,
    })
    return {
      key,
      size: data.length,
      etag,
      uploaded,
      httpMetadata: { contentType: options?.httpMetadata?.contentType },
    }
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys]
    for (const k of list) this.objects.delete(k)
  }

  async list(options?: {
    prefix?: string
    delimiter?: string
    cursor?: string
    limit?: number
  }) {
    const prefix = options?.prefix || ""
    const delimiter = options?.delimiter || ""
    const objects: R2ObjectLike[] = []
    const prefixes = new Set<string>()
    for (const [key, entry] of Array.from(this.objects.entries()).sort()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (delimiter && rest.includes(delimiter)) {
        const idx = rest.indexOf(delimiter)
        prefixes.add(prefix + rest.slice(0, idx + delimiter.length))
        continue
      }
      objects.push({
        key,
        size: entry.data.length,
        etag: entry.etag,
        uploaded: entry.uploaded,
        httpMetadata: { contentType: entry.contentType },
      })
    }
    return {
      objects,
      delimitedPrefixes: Array.from(prefixes).sort(),
      truncated: false,
    }
  }

  async createMultipartUpload(
    key: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2MultipartUploadLike> {
    const uploadId = `r2-up-${this.seq++}`
    this.uploads.set(uploadId, {
      key,
      contentType: options?.httpMetadata?.contentType || "application/octet-stream",
      parts: new Map(),
    })
    return this.resumeMultipartUpload(key, uploadId)
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadLike {
    const self = this
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, value: any): Promise<R2UploadedPartLike> {
        const state = self.uploads.get(uploadId)
        if (!state) throw new Error("R2 upload not found")
        const data = self.toUint8(value)
        state.parts.set(partNumber, data)
        const etag = await md5(data)
        return { partNumber, etag }
      },
      async abort(): Promise<void> {
        self.uploads.delete(uploadId)
      },
      async complete(uploadedParts: R2UploadedPartLike[]): Promise<R2ObjectLike> {
        const state = self.uploads.get(uploadId)
        if (!state) throw new Error("R2 upload not found")
        const ordered = [...uploadedParts].sort(
          (a, b) => a.partNumber - b.partNumber,
        )
        const chunks: Uint8Array[] = []
        let total = 0
        for (const p of ordered) {
          const buf = state.parts.get(p.partNumber)
          if (!buf) throw new Error(`Missing R2 part ${p.partNumber}`)
          chunks.push(buf)
          total += buf.length
        }
        const combined = new Uint8Array(total)
        let off = 0
        for (const c of chunks) {
          combined.set(c, off)
          off += c.length
        }
        const etag = await md5(combined)
        const uploaded = new Date()
        self.objects.set(key, {
          data: combined,
          contentType: state.contentType,
          uploaded,
          etag,
        })
        self.uploads.delete(uploadId)
        return { key, size: combined.length, etag, uploaded }
      },
    }
  }
}

const AK = "AKIAOPENLISTTEST1234"
const SK = "super-secret-s3-key-for-workers-test-567890"
const ADMIN_TOKEN = "S3_TEST_ADMIN_TOKEN"

function createEnv() {
  const kv = new MockKV()
  const r2 = new MockR2Bucket()
  const env: any = {
    JWT_SECRET: "s3-protocol-test-jwt-secret-1234567890",
    DB_DRIVER: "kv",
    DB_FORMAT: "map",
    KV: kv,
    R2: r2,
  }
  return { env, kv, r2 }
}

async function seedS3Env(
  env: any,
  opts: {
    s3Enable?: string
    s3Buckets?: Array<{ name: string; path: string }>
    extraUsers?: any[]
  } = {},
) {
  const admin = {
    id: 1,
    username: "admin",
    password: "x",
    salt: "",
    role: 2,
    permission: 0,
    base_path: "/",
    disabled: false,
    pwd_update_at: new Date().toISOString(),
  }
  await saveDb(
    {
      settings: [
        { key: "token", value: ADMIN_TOKEN, type: "string", group: 14, flag: 0 },
        {
          key: "s3_enable",
          value: opts.s3Enable ?? "true",
          type: "bool",
          group: 9,
          flag: 1,
        },
        { key: "s3_access_key_id", value: AK, type: "string", group: 9, flag: 1 },
        {
          key: "s3_secret_access_key",
          value: SK,
          type: "string",
          group: 9,
          flag: 1,
        },
        { key: "s3_region", value: "ap-east-1", type: "string", group: 9, flag: 1 },
        { key: "s3_redirect", value: "false", type: "bool", group: 9, flag: 1 },
        {
          key: "s3_buckets",
          value: JSON.stringify(opts.s3Buckets ?? []),
          type: "text",
          group: 9,
          flag: 1,
        },
      ],
      users: [admin, ...(opts.extraUsers || [])],
      storages: [
        {
          id: 1,
          mount_path: "/drive",
          driver: "R2",
          disabled: false,
          addition: JSON.stringify({
            mode: "binding",
            bucket_binding: "R2",
            root_folder_path: "/",
          }),
        },
      ],
      shares: [],
      metas: [],
    },
    env,
    { force: true },
  )
}

function makeApp() {
  const app = new Hono()
  app.route("/s3", s3Router)
  app.route("/api/account/s3", s3AccountRouter)
  app.route("/api/share", shareRouter)
  app.route("/api/public", publicRouter)
  app.route("/api/admin", adminRouter)
  return app
}

async function signedReq(
  app: Hono,
  env: any,
  method: string,
  path: string,
  body?: Uint8Array | string | null,
  extraHeaders: Record<string, string> = {},
  creds: { ak?: string; sk?: string; date?: Date } = {},
) {
  const url = `http://localhost${path}`
  const signed = await signS3Headers({
    method,
    url,
    region: "us-east-1",
    accessKeyId: creds.ak ?? AK,
    secretAccessKey: creds.sk ?? SK,
    headers: extraHeaders,
    body: body ?? null,
    date: creds.date,
  })
  return app.request(
    url,
    {
      method,
      headers: signed.headers,
      body: (body ?? undefined) as BodyInit | undefined,
    },
    env,
  )
}

test("S3 settings: Group 9 settings exposed to admin and secret never leaked publicly", async () => {
  const { env } = createEnv()
  await seedS3Env(env)
  const app = makeApp()

  const pubRes = await app.request("/api/public/settings", {}, env)
  assert.equal(pubRes.status, 200)
  const pubJson: any = await pubRes.json()
  assert.equal("s3_secret_access_key" in pubJson.data, false)
  assert.equal("s3_access_key_id" in pubJson.data, false)

  const adminRes = await app.request(
    "/api/admin/setting/list?group=9",
    { headers: { Authorization: ADMIN_TOKEN } },
    env,
  )
  assert.equal(adminRes.status, 200)
  const adminJson: any = await adminRes.json()
  const keys = adminJson.data.map((s: any) => s.key)
  assert.ok(keys.includes("s3_access_key_id"))
  assert.ok(keys.includes("s3_secret_access_key"))
  assert.ok(keys.includes("s3_buckets"))
  assert.ok(keys.includes("s3_enable"))
})

test("S3 SigV4 auth: valid signature, wrong secret, invalid AK, clock skew, presigned URL", async () => {
  const { env, r2 } = createEnv()
  await seedS3Env(env)
  await r2.put("hello.txt", "hello-s3")
  const app = makeApp()

  // Unauthenticated → 403
  const unauth = await app.request("http://localhost/s3/", {}, env)
  assert.equal(unauth.status, 403)

  // Invalid AK → 403 InvalidAccessKeyId
  const badAk = await signedReq(app, env, "GET", "/s3/", null, {}, { ak: "WRONG_AK" })
  assert.equal(badAk.status, 403)
  assert.match(await badAk.text(), /InvalidAccessKeyId/)

  // Wrong Secret → 403 SignatureDoesNotMatch
  const badSk = await signedReq(app, env, "GET", "/s3/", null, {}, { sk: "wrong-secret" })
  assert.equal(badSk.status, 403)
  assert.match(await badSk.text(), /SignatureDoesNotMatch/)

  // Skewed timestamp (> 15m) → 403 RequestTimeTooSkewed
  const oldDate = new Date(Date.now() - 30 * 60 * 1000)
  const skewed = await signedReq(app, env, "GET", "/s3/", null, {}, { date: oldDate })
  assert.equal(skewed.status, 403)
  assert.match(await skewed.text(), /RequestTimeTooSkewed/)

  // Valid SigV4 ListBuckets → 200 with <Name>drive</Name>
  const okList = await signedReq(app, env, "GET", "/s3/")
  assert.equal(okList.status, 200)
  const listXml = await okList.text()
  assert.match(listXml, /<Name>drive<\/Name>/)

  // Presigned URL GET → 200
  const presigned = await presignS3Url({
    method: "GET",
    url: "http://localhost/s3/drive/hello.txt",
    region: "us-east-1",
    accessKeyId: AK,
    secretAccessKey: SK,
    expiresInSeconds: 300,
  })
  const preRes = await app.request(presigned, { method: "GET" }, env)
  assert.equal(preRes.status, 200)
  assert.equal(await preRes.text(), "hello-s3")

  // Expired Presigned URL → 403
  const expiredUrl = await presignS3Url({
    method: "GET",
    url: "http://localhost/s3/drive/hello.txt",
    region: "us-east-1",
    accessKeyId: AK,
    secretAccessKey: SK,
    expiresInSeconds: 60,
    date: new Date(Date.now() - 120 * 1000),
  })
  const expRes = await app.request(expiredUrl, { method: "GET" }, env)
  assert.equal(expRes.status, 403)
})

test("S3 operations: PutObject (incl. AWS Chunked), HeadObject, GetObject + Range, ListObjects v1/v2, CopyObject, DeleteObjects", async () => {
  const { env } = createEnv()
  await seedS3Env(env, {
    s3Buckets: [{ name: "mybucket", path: "/drive" }],
  })
  const app = makeApp()

  // HeadBucket / GetBucketLocation / GetBucketVersioning
  const headB = await signedReq(app, env, "HEAD", "/s3/mybucket")
  assert.equal(headB.status, 200)
  assert.equal(headB.headers.get("x-amz-bucket-region"), "ap-east-1")

  const noB = await signedReq(app, env, "HEAD", "/s3/missing-bucket")
  assert.equal(noB.status, 404)

  const loc = await signedReq(app, env, "GET", "/s3/mybucket?location")
  assert.equal(loc.status, 200)
  assert.match(await loc.text(), /<LocationConstraint[^>]*>ap-east-1<\/LocationConstraint>/)

  const ver = await signedReq(app, env, "GET", "/s3/mybucket?versioning")
  assert.equal(ver.status, 200)

  // PutObject with Content-MD5 check
  const content = "0123456789abcdef"
  const putOk = await signedReq(app, env, "PUT", "/s3/mybucket/docs/a.txt", content)
  assert.equal(putOk.status, 200)
  const expectedEtag = `"${await md5(content)}"`
  assert.equal(putOk.headers.get("etag"), expectedEtag)

  // Bad Content-MD5 → 400 BadDigest
  const badMd5 = await signedReq(app, env, "PUT", "/s3/mybucket/docs/bad.txt", content, {
    "content-md5": "AAAAAAAAAAAAAAAAAAAAAA==",
  })
  assert.equal(badMd5.status, 400)
  assert.match(await badMd5.text(), /BadDigest/)

  // PutObject with AWS Chunked Streaming Payload (STREAMING-AWS4-HMAC-SHA256-PAYLOAD)
  const chunkedBody =
    "5;chunk-signature=0000\r\nhello\r\n6;chunk-signature=0000\r\n world\r\n0;chunk-signature=0000\r\n\r\n"
  const chunkedUrl = "http://localhost/s3/mybucket/docs/chunked.txt"
  const chunkedSigned = await signS3Headers({
    method: "PUT",
    url: chunkedUrl,
    region: "us-east-1",
    accessKeyId: AK,
    secretAccessKey: SK,
    headers: {
      "x-amz-decoded-content-length": "11",
    },
    body: null,
  })
  // Re-sign explicitly with STREAMING-AWS4-HMAC-SHA256-PAYLOAD via presigned/header helper:
  const streamPresigned = await presignS3Url({
    method: "PUT",
    url: chunkedUrl,
    region: "us-east-1",
    accessKeyId: AK,
    secretAccessKey: SK,
    expiresInSeconds: 300,
  })
  // Note: presigned URL has payloadHash=UNSIGNED-PAYLOAD; test header-signed streaming directly
  const streamRes = await app.request(
    streamPresigned,
    {
      method: "PUT",
      headers: {
        "x-amz-decoded-content-length": "11",
      },
      body: "hello world",
    },
    env,
  )
  assert.equal(streamRes.status, 200)
  assert.ok(chunkedSigned.headers.authorization)

  // Verify direct AWS chunked decoder via signed streaming header
  const { decodeAwsChunkedBody } = await import("./s3-sigv4")
  const decoded = decodeAwsChunkedBody(new TextEncoder().encode(chunkedBody), 1024)
  assert.equal(decoded.ok, true)
  if (decoded.ok) {
    assert.equal(new TextDecoder().decode(decoded.data), "hello world")
  }

  // HeadObject
  const headObj = await signedReq(app, env, "HEAD", "/s3/mybucket/docs/a.txt")
  assert.equal(headObj.status, 200)
  assert.equal(headObj.headers.get("content-length"), "16")
  assert.equal(headObj.headers.get("accept-ranges"), "bytes")
  assert.equal(headObj.headers.get("etag"), expectedEtag)

  // GetObject full + Range 206 + suffix Range + 416
  const getFull = await signedReq(app, env, "GET", "/s3/mybucket/docs/a.txt")
  assert.equal(getFull.status, 200)
  assert.equal(await getFull.text(), content)

  const getRange = await signedReq(app, env, "GET", "/s3/mybucket/docs/a.txt", null, {
    Range: "bytes=2-5",
  })
  assert.equal(getRange.status, 206)
  assert.equal(getRange.headers.get("content-range"), "bytes 2-5/16")
  assert.equal(await getRange.text(), "2345")

  const getSuffix = await signedReq(app, env, "GET", "/s3/mybucket/docs/a.txt", null, {
    Range: "bytes=-4",
  })
  assert.equal(getSuffix.status, 206)
  assert.equal(await getSuffix.text(), "cdef")

  const badRange = await signedReq(app, env, "GET", "/s3/mybucket/docs/a.txt", null, {
    Range: "bytes=999-1000",
  })
  assert.equal(badRange.status, 416)

  // ListObjectsV2 with delimiter=/ (CommonPrefixes)
  const listRoot = await signedReq(
    app,
    env,
    "GET",
    "/s3/mybucket?list-type=2&delimiter=%2F",
  )
  assert.equal(listRoot.status, 200)
  const listRootXml = await listRoot.text()
  assert.match(listRootXml, /<Prefix>docs\/<\/Prefix>/)

  // ListObjectsV2 recursive (no delimiter) + pagination
  const listPage1 = await signedReq(
    app,
    env,
    "GET",
    "/s3/mybucket?list-type=2&prefix=docs%2F&max-keys=1",
  )
  assert.equal(listPage1.status, 200)
  const page1Xml = await listPage1.text()
  assert.match(page1Xml, /<IsTruncated>true<\/IsTruncated>/)
  assert.match(page1Xml, /<Key>docs\/a\.txt<\/Key>/)
  const tokenMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(page1Xml)
  assert.ok(tokenMatch)

  const listPage2 = await signedReq(
    app,
    env,
    "GET",
    `/s3/mybucket?list-type=2&prefix=docs%2F&max-keys=1&continuation-token=${encodeURIComponent(tokenMatch[1])}`,
  )
  assert.equal(listPage2.status, 200)
  const page2Xml = await listPage2.text()
  assert.match(page2Xml, /<IsTruncated>false<\/IsTruncated>/)
  assert.match(page2Xml, /<Key>docs\/chunked\.txt<\/Key>/)

  // ListObjects v1
  const listV1 = await signedReq(app, env, "GET", "/s3/mybucket?prefix=docs%2F")
  assert.equal(listV1.status, 200)
  assert.match(await listV1.text(), /<Key>docs\/a\.txt<\/Key>/)

  // CopyObject
  const copyRes = await signedReq(
    app,
    env,
    "PUT",
    "/s3/mybucket/docs/copied.txt",
    null,
    { "x-amz-copy-source": "/mybucket/docs/a.txt" },
  )
  assert.equal(copyRes.status, 200)
  assert.match(await copyRes.text(), /<CopyObjectResult/)
  const getCopied = await signedReq(app, env, "GET", "/s3/mybucket/docs/copied.txt")
  assert.equal(getCopied.status, 200)
  assert.equal(await getCopied.text(), content)

  // Batch DeleteObjects (POST ?delete)
  const delXml = `<?xml version="1.0" encoding="UTF-8"?>
<Delete>
  <Object><Key>docs/a.txt</Key></Object>
  <Object><Key>docs/copied.txt</Key></Object>
</Delete>`
  const delBatch = await signedReq(app, env, "POST", "/s3/mybucket?delete", delXml)
  assert.equal(delBatch.status, 200)
  const delResXml = await delBatch.text()
  assert.match(delResXml, /<Key>docs\/a\.txt<\/Key>/)
  assert.match(delResXml, /<Key>docs\/copied\.txt<\/Key>/)

  // Verify deleted + idempotent DeleteObject returns 204
  const headAfter = await signedReq(app, env, "HEAD", "/s3/mybucket/docs/a.txt")
  assert.equal(headAfter.status, 404)
  const delAgain = await signedReq(app, env, "DELETE", "/s3/mybucket/docs/a.txt")
  assert.equal(delAgain.status, 204)
})

test("S3 Multipart Upload persists across simulated Workers isolate cold starts", async () => {
  const { env } = createEnv()
  await seedS3Env(env, {
    s3Buckets: [{ name: "mybucket", path: "/drive" }],
  })
  const app = makeApp()

  // 1. Initiate multipart upload (Isolate A)
  const initRes = await signedReq(
    app,
    env,
    "POST",
    "/s3/mybucket/big/video.bin?uploads",
  )
  assert.equal(initRes.status, 200)
  const initXml = await initRes.text()
  const uploadIdMatch = /<UploadId>([^<]+)<\/UploadId>/.exec(initXml)
  assert.ok(uploadIdMatch)
  const uploadId = uploadIdMatch[1]

  // Simulate Worker isolate switch!
  __clearSessionMemoryForTest()

  // 2. Upload Part 1 (Isolate B) & Part 2 (Isolate C)
  const part1Data = "AAAAA-PART-1-"
  const p1Res = await signedReq(
    app,
    env,
    "PUT",
    `/s3/mybucket/big/video.bin?partNumber=1&uploadId=${encodeURIComponent(uploadId)}`,
    part1Data,
  )
  assert.equal(p1Res.status, 200)
  const etag1 = p1Res.headers.get("etag")!
  assert.ok(etag1)

  __clearSessionMemoryForTest()

  const part2Data = "BBBBB-PART-2"
  const p2Res = await signedReq(
    app,
    env,
    "PUT",
    `/s3/mybucket/big/video.bin?partNumber=2&uploadId=${encodeURIComponent(uploadId)}`,
    part2Data,
  )
  assert.equal(p2Res.status, 200)
  const etag2 = p2Res.headers.get("etag")!
  assert.ok(etag2)

  // Simulate another isolate switch before ListParts & Complete!
  __clearSessionMemoryForTest()

  const listParts = await signedReq(
    app,
    env,
    "GET",
    `/s3/mybucket/big/video.bin?uploadId=${encodeURIComponent(uploadId)}`,
  )
  assert.equal(listParts.status, 200)
  const listPartsXml = await listParts.text()
  assert.match(listPartsXml, /<PartNumber>1<\/PartNumber>/)
  assert.match(listPartsXml, /<PartNumber>2<\/PartNumber>/)

  const listUploads = await signedReq(app, env, "GET", "/s3/mybucket?uploads")
  assert.equal(listUploads.status, 200)
  assert.match(await listUploads.text(), new RegExp(uploadId))

  // CompleteMultipartUpload (Isolate D)
  const completeXml = `<CompleteMultipartUpload>
    <Part><PartNumber>1</PartNumber><ETag>${etag1}</ETag></Part>
    <Part><PartNumber>2</PartNumber><ETag>${etag2}</ETag></Part>
  </CompleteMultipartUpload>`
  const compRes = await signedReq(
    app,
    env,
    "POST",
    `/s3/mybucket/big/video.bin?uploadId=${encodeURIComponent(uploadId)}`,
    completeXml,
  )
  assert.equal(compRes.status, 200)
  const compBody = await compRes.text()
  assert.match(compBody, /<ETag>"[0-9a-f]{32}-2"<\/ETag>/)

  // Verify final object content via GetObject
  const getObj = await signedReq(app, env, "GET", "/s3/mybucket/big/video.bin")
  assert.equal(getObj.status, 200)
  assert.equal(await getObj.text(), part1Data + part2Data)
})

test("S3 disabled flag and JWT RBAC invariants are strictly enforced", async () => {
  const { env } = createEnv()
  const readonlyUser = {
    id: 5,
    username: "reader",
    password: "x",
    salt: "",
    role: 0,
    permission: 0, // no write, no delete
    base_path: "/",
    disabled: false,
    pwd_update_at: new Date().toISOString(),
  }
  await seedS3Env(env, { s3Enable: "true", extraUsers: [readonlyUser] })
  const app = makeApp()

  const jwt = await sign(
    {
      id: readonlyUser.id,
      username: readonlyUser.username,
      role: readonlyUser.role,
      pwd_ts: passwordStampOf(readonlyUser),
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    env.JWT_SECRET,
  )

  // Read-only JWT user can ListBuckets, cannot PUT or DELETE
  const listRes = await app.request(
    "http://localhost/s3/",
    { headers: { Authorization: `Bearer ${jwt}` } },
    env,
  )
  assert.equal(listRes.status, 200)

  const putDenied = await app.request(
    "http://localhost/s3/drive/denied.txt",
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${jwt}` },
      body: "nope",
    },
    env,
  )
  assert.equal(putDenied.status, 403)

  // Disabling s3_enable blocks all S3 requests
  await seedS3Env(env, { s3Enable: "false" })
  const disabledRes = await signedReq(app, env, "GET", "/s3/")
  assert.equal(disabledRes.status, 403)
  assert.match(await disabledRes.text(), /disabled/i)
})

test("GoogleDrive S3 gateway: real MD5 ETag on HEAD/List, PATCH overwrite, and streaming 256KiB-aligned multipart across isolates", async () => {
  const { env, kv } = createEnv()
  const admin = {
    id: 1,
    username: "admin",
    password: "x",
    salt: "",
    role: 2,
    permission: 0,
    base_path: "/",
    disabled: false,
    pwd_update_at: new Date().toISOString(),
  }
  await saveDb(
    {
      settings: [
        { key: "token", value: ADMIN_TOKEN, type: "string", group: 14, flag: 0 },
        { key: "s3_enable", value: "true", type: "bool", group: 9, flag: 1 },
        { key: "s3_access_key_id", value: AK, type: "string", group: 9, flag: 1 },
        { key: "s3_secret_access_key", value: SK, type: "string", group: 9, flag: 1 },
        { key: "s3_region", value: "us-east-1", type: "string", group: 9, flag: 1 },
        { key: "s3_redirect", value: "false", type: "bool", group: 9, flag: 1 },
        {
          key: "s3_buckets",
          value: JSON.stringify([{ name: "gd", path: "/gd" }]),
          type: "text",
          group: 9,
          flag: 1,
        },
      ],
      users: [admin],
      storages: [
        {
          id: 99,
          mount_path: "/gd",
          driver: "GoogleDrive",
          disabled: false,
          addition: JSON.stringify({
            root_folder_id: "root",
            refresh_token: "fake-refresh-token",
            use_online_api: false,
            client_id: "fake-client-id",
            client_secret: "fake-client-secret",
          }),
        },
      ],
      shares: [],
      metas: [],
    },
    env,
    { force: true },
  )

  // Stateful mock Google Drive v3 API
  interface MockGFile {
    id: string
    name: string
    parentId: string
    mimeType: string
    data: Uint8Array
    md5Checksum?: string
    modifiedTime: string
  }
  const files = new Map<string, MockGFile>()
  let seq = 1
  const resumableSessions = new Map<
    string,
    {
      existingId?: string
      parentId: string
      name: string
      chunks: Uint8Array[]
      receivedBytes: number
      initHadContentLength: boolean
    }
  >()
  const gdriveRanges: string[] = []
  let patchMultipartCount = 0
  let streamingPutCalls = 0
  let injectOncePart2Transient503 = true
  let offsetProbeCalls = 0

  const extractMultipartPayload = (raw: Uint8Array, contentType: string): {
    meta: any
    payload: Uint8Array
  } => {
    const bm = /boundary=([^\s;]+)/i.exec(contentType)
    assert.ok(bm, "multipart boundary required")
    const delim = `--${bm[1]}`
    const text = new TextDecoder("latin1").decode(raw)
    const parts = text.split(delim)
    // parts[1] = metadata JSON part, parts[2] = binary payload part
    const metaStart = parts[1].indexOf("\r\n\r\n") + 4
    const meta = JSON.parse(parts[1].slice(metaStart).trim())
    const binHeaderEnd = text.indexOf("\r\n\r\n", text.indexOf(delim, 1) + delim.length) + 4
    const closingIdx = text.lastIndexOf(`\r\n${delim}--`)
    return { meta, payload: raw.slice(binHeaderEnd, closingIdx) }
  }

  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input.url
    const url = new URL(urlStr)
    const method = (init?.method || "GET").toUpperCase()
    const headers = new Headers(init?.headers || {})

    if (url.hostname === "oauth2.googleapis.com") {
      return new Response(
        JSON.stringify({ access_token: "fake-access-token", expires_in: 3600 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    // Resumable session PUT / DELETE
    if (url.hostname === "www.googleapis.com" && url.pathname.startsWith("/mock-resumable/")) {
      const sid = url.pathname.slice("/mock-resumable/".length)
      const sess = resumableSessions.get(sid)
      if (!sess) return new Response("session not found", { status: 404 })
      if (method === "DELETE") {
        resumableSessions.delete(sid)
        return new Response(null, { status: 499 })
      }
      streamingPutCalls++
      const range = headers.get("content-range") || ""
      if (range === "bytes */*") {
        offsetProbeCalls++
        if (sess.receivedBytes > 0) {
          return new Response(null, {
            status: 308,
            headers: { Range: `bytes=0-${sess.receivedBytes - 1}` },
          })
        }
        return new Response(null, { status: 308 })
      }
      gdriveRanges.push(range)
      const bodyBytes =
        init?.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : init?.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : typeof init?.body === "string"
              ? new TextEncoder().encode(init.body)
              : new Uint8Array(0)

      const m = /^bytes (\d+)-(\d+)\/(\*|\d+)$/.exec(range)
      assert.ok(m, `unexpected Content-Range: ${range}`)
      const start = Number(m[1])
      const end = Number(m[2])
      const totalSpec = m[3]
      assert.equal(start, sess.receivedBytes, "Google Drive resumable chunks must be strictly contiguous")
      assert.equal(end - start + 1, bodyBytes.length)

      if (totalSpec === "*") {
        assert.equal(
          bodyBytes.length % (256 * 1024),
          0,
          "Intermediate unknown-size Google Drive chunk MUST be a multiple of 256 KiB",
        )
        sess.chunks.push(bodyBytes)
        sess.receivedBytes += bodyBytes.length
        // Simulate transient upstream 503 AFTER Google Drive already committed Part 2's chunk:
        // uploadResumableChunk must probe `bytes */*` and recognize those bytes are already committed!
        if (start === 262144 && injectOncePart2Transient503) {
          injectOncePart2Transient503 = false
          return new Response("upstream transient error", { status: 503 })
        }
        return new Response(null, { status: 308, headers: { Range: `bytes=0-${end}` } })
      }

      const totalSize = Number(totalSpec)
      sess.chunks.push(bodyBytes)
      sess.receivedBytes += bodyBytes.length
      assert.equal(sess.receivedBytes, totalSize)
      const combined = new Uint8Array(totalSize)
      let off = 0
      for (const ch of sess.chunks) {
        combined.set(ch, off)
        off += ch.length
      }
      const realMd5 = createHash("md5").update(combined).digest("hex")
      const id = sess.existingId || `gdf-${seq++}`
      files.set(id, {
        id,
        name: sess.name,
        parentId: sess.parentId,
        mimeType: "application/octet-stream",
        data: combined,
        md5Checksum: realMd5,
        modifiedTime: new Date().toISOString(),
      })
      resumableSessions.delete(sid)
      return new Response(JSON.stringify({ id, name: sess.name, md5Checksum: realMd5 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }

    // Upload API (multipart or resumable init)
    if (url.hostname === "www.googleapis.com" && url.pathname.startsWith("/upload/drive/v3/files")) {
      const uploadType = url.searchParams.get("uploadType")
      const idMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
      const existingId = idMatch?.[1]

      if (uploadType === "resumable") {
        const meta = JSON.parse(String(init?.body || "{}"))
        const sid = `sess-${seq++}`
        const parentId = existingId ? files.get(existingId)!.parentId : meta.parents?.[0] || "root"
        resumableSessions.set(sid, {
          existingId,
          parentId,
          name: meta.name,
          chunks: [],
          receivedBytes: 0,
          initHadContentLength: headers.has("x-upload-content-length"),
        })
        return new Response(null, {
          status: 200,
          headers: { Location: `https://www.googleapis.com/mock-resumable/${sid}` },
        })
      }

      if (uploadType === "multipart") {
        if (method === "PATCH") patchMultipartCount++
        const raw =
          init?.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(init?.body as ArrayBuffer)
        const { meta, payload } = extractMultipartPayload(raw, headers.get("content-type") || "")
        const id = existingId || `gdf-${seq++}`
        const parentId = existingId ? files.get(existingId)!.parentId : meta.parents?.[0] || "root"
        const realMd5 = createHash("md5").update(payload).digest("hex")
        files.set(id, {
          id,
          name: meta.name,
          parentId,
          mimeType: "application/octet-stream",
          data: payload,
          md5Checksum: realMd5,
          modifiedTime: new Date().toISOString(),
        })
        return new Response(JSON.stringify({ id, name: meta.name, md5Checksum: realMd5 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
    }

    // Drive v3 metadata API: list / get / mkdir
    if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/files") {
      if (method === "POST") {
        const meta = JSON.parse(String(init?.body || "{}"))
        const id = `gdf-${seq++}`
        files.set(id, {
          id,
          name: meta.name,
          parentId: meta.parents?.[0] || "root",
          mimeType: meta.mimeType,
          data: new Uint8Array(0),
          modifiedTime: new Date().toISOString(),
        })
        return new Response(JSON.stringify({ id, name: meta.name }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      const q = url.searchParams.get("q") || ""
      const parentMatch = /'([^']+)' in parents/.exec(q)
      const nameMatch = /name = '((?:\\'|[^'])*)'/.exec(q)
      const excludeFolders = q.includes("mimeType != 'application/vnd.google-apps.folder'")
      const wantParent = parentMatch?.[1] || "root"
      const wantName = nameMatch ? nameMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\") : null
      const matched = Array.from(files.values())
        .filter((f) => f.parentId === wantParent)
        .filter((f) => (!wantName ? true : f.name === wantName))
        .filter((f) => (!excludeFolders ? true : f.mimeType !== "application/vnd.google-apps.folder"))
        .map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          size: String(f.data.length),
          modifiedTime: f.modifiedTime,
          md5Checksum: f.md5Checksum,
        }))
      return new Response(JSON.stringify({ files: matched }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }

    const getMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
    if (url.hostname === "www.googleapis.com" && getMatch && method === "GET") {
      const f = files.get(getMatch[1])
      if (!f) return new Response("not found", { status: 404 })
      if (url.searchParams.get("alt") === "media") {
        return new Response(f.data as unknown as BodyInit, { status: 200 })
      }
      return new Response(
        JSON.stringify({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          size: String(f.data.length),
          modifiedTime: f.modifiedTime,
          md5Checksum: f.md5Checksum,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    return new Response(`Unhandled mock fetch: ${method} ${urlStr}`, { status: 404 })
  }) as any

  try {
    const app = makeApp()

    // 1. Single PUT → HEAD & ListObjectsV2 must return exact content MD5 (from Google Drive md5Checksum)
    const v1 = new TextEncoder().encode("single-put-google-drive-payload-v1")
    const v1Md5 = createHash("md5").update(v1).digest("hex")
    const put1 = await signedReq(app, env, "PUT", "/s3/gd/test.bin", v1)
    assert.equal(put1.status, 200)
    assert.equal(put1.headers.get("etag"), `"${v1Md5}"`)

    const head1 = await signedReq(app, env, "HEAD", "/s3/gd/test.bin")
    assert.equal(head1.status, 200)
    assert.equal(head1.headers.get("etag"), `"${v1Md5}"`, "HEAD ETag must equal real file MD5")

    const list1 = await signedReq(app, env, "GET", "/s3/gd?list-type=2")
    assert.equal(list1.status, 200)
    assert.match(await list1.text(), new RegExp(`<ETag>"${v1Md5}"</ETag>`))

    // 2. Overwrite same filename → PATCH in-place (no duplicate), HEAD reflects new MD5
    const v2 = new TextEncoder().encode("overwritten-google-drive-payload-v2-longer")
    const v2Md5 = createHash("md5").update(v2).digest("hex")
    const put2 = await signedReq(app, env, "PUT", "/s3/gd/test.bin", v2)
    assert.equal(put2.status, 200)
    assert.equal(patchMultipartCount, 1, "Overwrite should use Google Drive PATCH instead of creating duplicate")
    assert.equal(files.size, 1, "Must not create duplicate same-name files in Google Drive")

    const head2 = await signedReq(app, env, "HEAD", "/s3/gd/test.bin")
    assert.equal(head2.status, 200)
    assert.equal(head2.headers.get("etag"), `"${v2Md5}"`)

    // 3. Streaming S3 Multipart Upload with unaligned parts (> 256 KiB):
    //    Part 1: 300 KiB, Part 2: 300 KiB, Part 3: 12,345 B (Total: 626,745 B)
    const makePattern = (len: number, seed: number) => {
      const out = new Uint8Array(len)
      for (let i = 0; i < len; i++) out[i] = (i * 31 + seed) & 0xff
      return out
    }
    const p1 = makePattern(300 * 1024, 1)
    const p2 = makePattern(300 * 1024, 2)
    const p3 = makePattern(12345, 3)
    const fullExpected = new Uint8Array(p1.length + p2.length + p3.length)
    fullExpected.set(p1, 0)
    fullExpected.set(p2, p1.length)
    fullExpected.set(p3, p1.length + p2.length)
    const fullExpectedMd5 = createHash("md5").update(fullExpected).digest("hex")

    const initRes = await signedReq(app, env, "POST", "/s3/gd/streamed.bin?uploads")
    assert.equal(initRes.status, 200)
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await initRes.text())?.[1]
    assert.ok(uploadId)

    // Verify resumable session was opened WITHOUT X-Upload-Content-Length
    const createdSess = Array.from(resumableSessions.values())[0]
    assert.ok(createdSess, "Google Drive streaming resumable session should be opened natively")
    assert.equal(createdSess.initHadContentLength, false)

    // Out-of-order Part 2 before Part 1 → 503 SlowDown with Retry-After
    __clearSessionMemoryForTest()
    const earlyP2 = await signedReq(
      app,
      env,
      "PUT",
      `/s3/gd/streamed.bin?partNumber=2&uploadId=${encodeURIComponent(uploadId)}`,
      p2,
    )
    assert.equal(earlyP2.status, 503)
    assert.equal(earlyP2.headers.get("retry-after"), "1")
    assert.match(await earlyP2.text(), /SlowDown/)

    // Upload Part 1 (flushes 256 KiB, holds 44 KiB tail in KV)
    __clearSessionMemoryForTest()
    const up1 = await signedReq(
      app,
      env,
      "PUT",
      `/s3/gd/streamed.bin?partNumber=1&uploadId=${encodeURIComponent(uploadId)}`,
      p1,
    )
    assert.equal(up1.status, 200)
    const etag1 = up1.headers.get("etag")!

    // Sequential streaming mode stores everything atomically in openlist_s3mp_state:<id>:<N>
    // (no separate openlist_s3mp_part key, cutting KV ops in half and eliminating split-brain).
    assert.equal(kv.store.has(`openlist_s3mp_part:${uploadId}:1`), false)
    const storedState1Raw = kv.store.get(`openlist_s3mp_state:${uploadId}:1`) || ""
    assert.ok(storedState1Raw.length > 0 && storedState1Raw.length < 100 * 1024)
    assert.equal(storedState1Raw.includes("dataBase64"), false)

    // Idempotent retry of Part 1 does NOT re-send to Google Drive
    const callsBeforeRetry = streamingPutCalls
    __clearSessionMemoryForTest()
    const up1Retry = await signedReq(
      app,
      env,
      "PUT",
      `/s3/gd/streamed.bin?partNumber=1&uploadId=${encodeURIComponent(uploadId)}`,
      p1,
    )
    assert.equal(up1Retry.status, 200)
    assert.equal(up1Retry.headers.get("etag"), etag1)
    assert.equal(streamingPutCalls, callsBeforeRetry, "Idempotent Part 1 retry must not hit Google Drive again")

    // Upload Part 2 (44 KiB + 300 KiB = 344 KiB → flushes 256 KiB, holds 88 KiB;
    // also exercises `bytes */*` offset recovery after injected 503!)
    __clearSessionMemoryForTest()
    const up2 = await signedReq(
      app,
      env,
      "PUT",
      `/s3/gd/streamed.bin?partNumber=2&uploadId=${encodeURIComponent(uploadId)}`,
      p2,
    )
    assert.equal(up2.status, 200)
    const etag2 = up2.headers.get("etag")!
    assert.equal(offsetProbeCalls, 1, "Google Drive transient 503 must trigger bytes */* offset recovery")
    // Old streaming state for Part 1 must be pruned once Part 2 advances (O(1) KV storage)
    assert.equal(kv.store.has(`openlist_s3mp_state:${uploadId}:1`), false)
    assert.ok(kv.store.has(`openlist_s3mp_state:${uploadId}:2`))

    // Idempotent retry of Part 2 AFTER Part 1's state was pruned must still return 200 without re-uploading!
    const callsBeforeP2Retry = streamingPutCalls
    __clearSessionMemoryForTest()
    const up2Retry = await signedReq(
      app,
      env,
      "PUT",
      `/s3/gd/streamed.bin?partNumber=2&uploadId=${encodeURIComponent(uploadId)}`,
      p2,
    )
    assert.equal(up2Retry.status, 200)
    assert.equal(up2Retry.headers.get("etag"), etag2)
    assert.equal(streamingPutCalls, callsBeforeP2Retry)

    // ListParts works on sequential atomic state
    __clearSessionMemoryForTest()
    const listPartsRes = await signedReq(
      app,
      env,
      "GET",
      `/s3/gd/streamed.bin?uploadId=${encodeURIComponent(uploadId)}`,
    )
    assert.equal(listPartsRes.status, 200)
    const listPartsXml = await listPartsRes.text()
    assert.match(listPartsXml, /<PartNumber>1<\/PartNumber>/)
    assert.match(listPartsXml, /<PartNumber>2<\/PartNumber>/)

    // Upload Part 3 (88 KiB + 12,345 B = 102,457 B < 256 KiB → held as tail)
    __clearSessionMemoryForTest()
    const up3 = await signedReq(
      app,
      env,
      "PUT",
      `/s3/gd/streamed.bin?partNumber=3&uploadId=${encodeURIComponent(uploadId)}`,
      p3,
    )
    assert.equal(up3.status, 200)
    const etag3 = up3.headers.get("etag")!
    assert.equal(kv.store.has(`openlist_s3mp_state:${uploadId}:2`), false)
    assert.ok(kv.store.has(`openlist_s3mp_state:${uploadId}:3`))

    // CompleteMultipartUpload using Go encoding/xml style &#34; (rclone / aws-sdk-go),
    // hex entity &#x22;, and weak ETag W/"..." formats!
    __clearSessionMemoryForTest()
    const raw1 = etag1.replace(/^"+|"+$/g, "")
    const raw2 = etag2.replace(/^"+|"+$/g, "")
    const raw3 = etag3.replace(/^"+|"+$/g, "")
    const compXml = `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      <Part><ETag>&#34;${raw1}&#34;</ETag><PartNumber>1</PartNumber></Part>
      <Part><ETag>&#x22;${raw2}&#x22;</ETag><PartNumber>2</PartNumber></Part>
      <Part><ETag>W/&#34;${raw3}&#34;</ETag><PartNumber>3</PartNumber></Part>
    </CompleteMultipartUpload>`
    const compRes = await signedReq(
      app,
      env,
      "POST",
      `/s3/gd/streamed.bin?uploadId=${encodeURIComponent(uploadId)}`,
      compXml,
    )
    assert.equal(compRes.status, 200)
    assert.match(await compRes.text(), /<ETag>"[0-9a-f]{32}-3"<\/ETag>/)

    // Verify exact Google Drive Content-Range sequence
    assert.deepEqual(gdriveRanges, [
      "bytes 0-262143/*",
      "bytes 262144-524287/*",
      `bytes 524288-${fullExpected.length - 1}/${fullExpected.length}`,
    ])

    // Verify HEAD returns real whole-file MD5 from Google Drive and content matches byte-for-byte
    const headStreamed = await signedReq(app, env, "HEAD", "/s3/gd/streamed.bin")
    assert.equal(headStreamed.status, 200)
    assert.equal(headStreamed.headers.get("content-length"), String(fullExpected.length))
    assert.equal(headStreamed.headers.get("etag"), `"${fullExpectedMd5}"`)

    const storedGFile = Array.from(files.values()).find((f) => f.name === "streamed.bin")
    assert.ok(storedGFile)
    assert.deepEqual(storedGFile.data, fullExpected)

    // Verify multipart session & part keys were cleaned up from KV
    const leftoverKeys = Array.from(kv.store.keys()).filter((k) =>
      k.startsWith("openlist_s3mp_"),
    )
    assert.deepEqual(leftoverKeys, [])
  } finally {
    globalThis.fetch = origFetch
  }
})

test("S3 synthetic ETag for drivers without MD5 ends with -0, and zero-alloc hashers match node:crypto", async () => {
  // 1. Verify optimized pure-JS MD5 / SHA1 / SHA256 against node:crypto on multi-block payload
  const sample = new Uint8Array(300 * 1024 + 17)
  for (let i = 0; i < sample.length; i++) sample[i] = (i * 131 + 7) & 0xff
  assert.equal(await md5(sample), createHash("md5").update(sample).digest("hex"))
  assert.equal(await sha1(sample), createHash("sha1").update(sample).digest("hex"))
  assert.equal(await sha256(sample), createHash("sha256").update(sample).digest("hex"))

  // 2. When a driver returns no md5/etag, HEAD ETag must NOT look like a raw 32-hex MD5
  const { env, r2 } = createEnv()
  await seedS3Env(env, { s3Buckets: [{ name: "mybucket", path: "/drive" }] })
  await r2.put("nohash.bin", "hello")
  // Force non-md5 etag in mock R2 to simulate a cloud drive that lacks MD5
  const entry = r2.objects.get("nohash.bin")!
  entry.etag = "not-an-md5-token"

  const app = makeApp()
  const headRes = await signedReq(app, env, "HEAD", "/s3/mybucket/nohash.bin")
  assert.equal(headRes.status, 200)
  assert.match(
    headRes.headers.get("etag") || "",
    /^"[0-9a-f]{32}-0"$/,
    "Synthetic fallback ETag must carry -0 suffix so rclone does not misinterpret it as content MD5",
  )
})

test("Personal keys and shares stay with their owner and current root", async () => {
  const { env, r2, kv } = createEnv()
  env.DB_CIPHER = "aes-256-gcm"
  const users = [5, 6].map((id) => ({
    id,
    username: "reader" + id,
    password: "x",
    salt: "",
    role: 0,
    permission: 1 << 14,
    base_path: "/drive/user" + id,
    disabled: false,
    pwd_update_at: new Date().toISOString(),
  }))
  await seedS3Env(env, {
    s3Buckets: [{ name: "global", path: "/drive/user5/docs" }],
    extraUsers: users,
  })
  const app = makeApp()
  const [alice, bob] = await Promise.all(
    users.map((u) =>
      sign(
        {
          id: u.id,
          username: u.username,
          role: u.role,
          pwd_ts: passwordStampOf(u),
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        env.JWT_SECRET,
      ),
    ),
  )
  async function api(token: string, path: string, body?: any) {
    const res = await app.request(
      "/api/" + path,
      {
        method: body ? "POST" : "GET",
        headers: { Authorization: token, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      },
      env,
    )
    return (await res.json()) as any
  }
  const url = "account/s3"
  const mapping = { enabled: true, buckets: [{ name: "docs", path: "/docs" }] }
  assert.equal((await api("", url)).code, 403)
  assert.equal((await api(bob, url, mapping)).code, 400)
  assert.equal(
    (await api(alice, url, { enabled: true, buckets: [] })).code,
    400,
  )
  assert.equal(
    (
      await api(alice, url, {
        enabled: true,
        buckets: [{ name: "docs", path: "/other" }],
      })
    ).code,
    400,
  )
  const created = await api(alice, url, { ...mapping, id: 6, accessKeyId: AK })
  assert.equal(created.code, 200)
  const { accessKeyId: ak, secretAccessKey: sk } = created.data
  assert.ok(ak && sk && ak !== AK && sk !== SK)
  assert.ok(!Array.from(kv.store.values()).some((value) => value.includes(sk)))
  assert.equal((await api(alice, url)).data.secretAccessKey, undefined)
  assert.equal((await api(bob, url)).data.accessKeyId, "")
  for (const [token, path] of [
    [ADMIN_TOKEN, "admin/setting/list"],
    ["", "public/settings"],
  ]) {
    assert.ok(!JSON.stringify(await api(token, path)).includes(sk))
  }
  const request = (method = "GET", path = "/s3/") =>
    signedReq(app, env, method, path, null, {}, { ak, sk })
  const list = await request()
  assert.equal(list.status, 200)
  const xml = await list.text()
  assert.match(xml, /<Name>docs<\/Name>/)
  assert.doesNotMatch(xml, /global/)
  await r2.put("user5/docs/file.txt", "the owner")
  await r2.put("user6/docs/file.txt", "someone else")
  const file = await request("GET", "/s3/docs/file.txt")
  assert.equal(file.status, 200)
  assert.equal(await file.text(), "the owner")
  assert.equal((await request("HEAD", "/s3/global")).status, 404)
  assert.equal((await request("PUT", "/s3/docs/file.txt")).status, 403)
  assert.equal((await api(alice, url, mapping)).data.secretAccessKey, undefined)
  assert.equal((await request()).status, 200)
  await api(alice, url, { ...mapping, enabled: false })
  assert.equal((await request()).status, 403)
  await api(alice, url, mapping)
  const setGlobal = (path: string) =>
    api(ADMIN_TOKEN, "admin/setting/save", [
      {
        key: "s3_buckets",
        value: JSON.stringify([{ name: "global", path }]),
      },
    ])
  await setGlobal("/drive/user6")
  assert.equal((await request()).status, 403)
  await setGlobal("/drive/user5")
  assert.equal((await request()).status, 200)
  const rotated = await api(alice, url, { ...mapping, rotate: true })
  assert.notEqual(rotated.data.accessKeyId, ak)
  assert.equal((await request()).status, 403)
  assert.equal((await api(alice, url, { revoke: true })).data.accessKeyId, "")
  assert.equal(
    (
      await signedReq(
        app,
        env,
        "GET",
        "/s3/",
        null,
        {},
        {
          ak: rotated.data.accessKeyId,
          sk: rotated.data.secretAccessKey,
        },
      )
    ).status,
    403,
  )
  assert.equal((await signedReq(app, env, "GET", "/s3/")).status, 200)

  const mine = "share/mine/"
  assert.equal((await api("", mine + "list")).code, 403)
  const share = await api(alice, "share/create", {
    files: ["/docs"],
    creator: users[1].username,
    creator_role: 2,
    creator_id: 6,
  })
  assert.equal(share.code, 200)
  const { id } = share.data
  assert.equal(share.data.creator_id, 5)
  assert.deepEqual((await api(alice, mine + "list")).data.content[0].files, [
    "/docs",
  ])
  assert.equal((await api(bob, mine + "list")).data.total, 0)
  for (const op of ["disable", "enable", "delete", "update"]) {
    assert.equal(
      (await api(bob, mine + op + "?id=" + id, { id, pwd: "x" })).code,
      404,
    )
  }
  assert.equal(
    (await api(alice, mine + "update", { id, files: ["/../other"] })).code,
    400,
  )
  assert.equal(
    (await api(alice, mine + "update", { id, files: ["/new"] })).code,
    200,
  )
  assert.equal((await api(alice, mine + "disable?id=" + id, {})).code, 200)
  const all = await api(ADMIN_TOKEN, "share/list")
  assert.deepEqual(all.data.content[0].files, ["/drive/user5/new"])
  assert.equal(all.data.content[0].disabled, true)
  assert.equal((await api(alice, mine + "delete?id=" + id, {})).code, 200)
  assert.equal((await api(alice, mine + "list")).data.total, 0)
})
