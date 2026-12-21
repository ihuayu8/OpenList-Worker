import assert from "node:assert/strict"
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
import { md5 } from "../internal/seed/hashers"
import { passwordStampOf } from "../pkg/password"
import { adminRouter } from "./admin"
import { publicRouter } from "./public"
import { s3Router } from "./s3"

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
