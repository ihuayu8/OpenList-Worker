import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { sign } from "hono/jwt"
import { saveDb } from "../internal/model/db"
import { __clearMultipartMemoryForTest } from "../internal/upload/multipart"
import { __clearSessionMemoryForTest } from "../internal/upload/session-store"
import type {
  R2BucketLike,
  R2MultipartUploadLike,
  R2ObjectBodyLike,
  R2ObjectLike,
  R2UploadedPartLike,
} from "../drivers/r2/types"
import { S3Driver } from "../drivers/s3/driver"
import { md5 } from "../internal/seed/hashers"
import { passwordStampOf } from "../pkg/password"
import { meHandler } from "./auth"
import { fsRouter } from "./fs"
import { publicRouter } from "./public"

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
    return {
      keys: Array.from(this.store.keys())
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name })),
      list_complete: true,
    }
  }
}

class MockR2Bucket implements R2BucketLike {
  objects = new Map<string, Uint8Array>()
  uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>()
  aborted: string[] = []
  private seq = 1

  private toUint8(val: any): Uint8Array {
    if (val instanceof Uint8Array) return new Uint8Array(val)
    if (val instanceof ArrayBuffer) return new Uint8Array(val)
    if (ArrayBuffer.isView(val)) {
      return new Uint8Array(val.buffer, val.byteOffset, val.byteLength)
    }
    if (typeof val === "string") return new TextEncoder().encode(val)
    return new Uint8Array(0)
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const data = this.objects.get(key)
    if (!data) return null
    return { key, size: data.length, etag: await md5(data), uploaded: new Date() }
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const data = this.objects.get(key)
    if (!data) return null
    const copy = new Uint8Array(data)
    return {
      key,
      size: copy.length,
      etag: await md5(copy),
      uploaded: new Date(),
      arrayBuffer: async () => copy.buffer,
    }
  }

  async put(key: string, value: any): Promise<R2ObjectLike | null> {
    const data = this.toUint8(value)
    this.objects.set(key, data)
    return { key, size: data.length, etag: await md5(data), uploaded: new Date() }
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k)
  }

  async list(options?: { prefix?: string; delimiter?: string }) {
    const prefix = options?.prefix || ""
    const delimiter = options?.delimiter || ""
    const objects: R2ObjectLike[] = []
    const prefixes = new Set<string>()
    for (const [key, data] of this.objects.entries()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (delimiter && rest.includes(delimiter)) {
        const idx = rest.indexOf(delimiter)
        prefixes.add(prefix + rest.slice(0, idx + delimiter.length))
        continue
      }
      objects.push({ key, size: data.length, etag: "etag", uploaded: new Date() })
    }
    return { objects, delimitedPrefixes: Array.from(prefixes), truncated: false }
  }

  async createMultipartUpload(key: string): Promise<R2MultipartUploadLike> {
    const uploadId = `r2-mp-${this.seq++}`
    this.uploads.set(uploadId, { key, parts: new Map() })
    return this.resumeMultipartUpload(key, uploadId)
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadLike {
    const self = this
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, value: any): Promise<R2UploadedPartLike> {
        const st = self.uploads.get(uploadId)
        if (!st) throw new Error("upload missing")
        const data = self.toUint8(value)
        st.parts.set(partNumber, data)
        return { partNumber, etag: await md5(data) }
      },
      async abort(): Promise<void> {
        self.aborted.push(uploadId)
        self.uploads.delete(uploadId)
      },
      async complete(parts: R2UploadedPartLike[]): Promise<R2ObjectLike> {
        const st = self.uploads.get(uploadId)
        if (!st) throw new Error("upload missing")
        const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber)
        let total = 0
        const bufs: Uint8Array[] = []
        for (const p of ordered) {
          const b = st.parts.get(p.partNumber)
          if (!b) throw new Error(`missing part ${p.partNumber}`)
          bufs.push(b)
          total += b.length
        }
        const out = new Uint8Array(total)
        let off = 0
        for (const b of bufs) {
          out.set(b, off)
          off += b.length
        }
        self.objects.set(key, out)
        self.uploads.delete(uploadId)
        return { key, size: out.length, etag: await md5(out), uploaded: new Date() }
      },
    }
  }
}

const ADMIN_TOKEN = "WEB_UPLOAD_ADMIN_TOKEN"

function createEnv(extra: Record<string, any> = {}) {
  const kv = new MockKV()
  const r2 = new MockR2Bucket()
  const env: any = {
    JWT_SECRET: "web-upload-test-jwt-secret-1234567890",
    DB_DRIVER: "kv",
    DB_FORMAT: "map",
    KV: kv,
    R2: r2,
    ...extra,
  }
  return { env, kv, r2 }
}

async function seedUploadEnv(
  env: any,
  opts: { storages?: any[]; users?: any[]; metas?: any[] } = {},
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
      ],
      users: [admin, ...(opts.users || [])],
      storages: opts.storages ?? [
        {
          id: 1,
          mount_path: "/r2",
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
      metas: opts.metas ?? [],
    },
    env,
    { force: true },
  )
}

function makeApp() {
  const app = new Hono()
  app.get("/api/me", meHandler)
  app.route("/api/public", publicRouter)
  app.route("/api/fs", fsRouter)
  return app
}

test("Public settings exposes multipart_enabled and multipart_chunk_size for Web UI", async () => {
  const { env } = createEnv()
  await seedUploadEnv(env)
  const app = makeApp()

  const res = await app.request("/api/public/settings", {}, env)
  assert.equal(res.status, 200)
  const json: any = await res.json()
  assert.equal(json.data.multipart_enabled, "true")
  assert.equal(json.data.multipart_chunk_size, "10")
})

test("Web StreamUpload (/fs/put) and FormUpload (/fs/form): upload, Overwrite:false, and meta write_content_bypass + Password", async () => {
  const { env, r2 } = createEnv()
  const guest = {
    id: 2,
    username: "guest",
    password: "",
    salt: "",
    role: 1,
    permission: 0,
    base_path: "/",
    disabled: false,
    pwd_update_at: new Date().toISOString(),
  }
  await seedUploadEnv(env, {
    users: [guest],
    metas: [
      {
        id: 1,
        path: "/r2/drop",
        password: "drop-secret",
        p_sub: true,
        write: true,
        w_sub: true,
        read_users: [],
        read_users_sub: false,
        write_users: [],
        write_users_sub: false,
        hide: "",
        h_sub: false,
        readme: "",
        r_sub: false,
        header: "",
        header_sub: false,
      },
    ],
  })
  const app = makeApp()

  // 1. StreamUpload (/fs/put)
  const putRes = await app.request(
    "/api/fs/put",
    {
      method: "PUT",
      headers: {
        Authorization: ADMIN_TOKEN,
        "File-Path": encodeURIComponent("/r2/hello.txt"),
        Overwrite: "false",
      },
      body: "stream-content",
    },
    env,
  )
  assert.equal(putRes.status, 200)
  assert.equal(new TextDecoder().decode(r2.objects.get("hello.txt")), "stream-content")

  // 2. Overwrite: false rejects existing file with 403
  const conflictRes = await app.request(
    "/api/fs/put",
    {
      method: "PUT",
      headers: {
        Authorization: ADMIN_TOKEN,
        "File-Path": encodeURIComponent("/r2/hello.txt"),
        Overwrite: "false",
      },
      body: "overwrite-blocked",
    },
    env,
  )
  assert.equal(conflictRes.status, 403)
  assert.equal((await conflictRes.json() as any).message, "file exists")
  assert.equal(new TextDecoder().decode(r2.objects.get("hello.txt")), "stream-content")

  // 3. Overwrite: true replaces existing file
  const overwriteRes = await app.request(
    "/api/fs/put",
    {
      method: "PUT",
      headers: {
        Authorization: ADMIN_TOKEN,
        "File-Path": encodeURIComponent("/r2/hello.txt"),
        Overwrite: "true",
      },
      body: "stream-updated",
    },
    env,
  )
  assert.equal(overwriteRes.status, 200)
  assert.equal(new TextDecoder().decode(r2.objects.get("hello.txt")), "stream-updated")

  // 4. FormUpload (/fs/form)
  const form = new FormData()
  form.append("file", new File(["form-file-body"], "note.txt", { type: "text/plain" }))
  const formRes = await app.request(
    "/api/fs/form",
    {
      method: "PUT",
      headers: {
        Authorization: ADMIN_TOKEN,
        "File-Path": encodeURIComponent("/r2/form/note.txt"),
        Overwrite: "false",
      },
      body: form,
    },
    env,
  )
  assert.equal(formRes.status, 200)
  assert.equal(
    new TextDecoder().decode(r2.objects.get("form/note.txt")),
    "form-file-body",
  )

  // 5. Guest with meta write_content_bypass: wrong password denied, right password allowed
  const guestBadPwd = await app.request(
    "/api/fs/put",
    {
      method: "PUT",
      headers: {
        "File-Path": encodeURIComponent("/r2/drop/guest.txt"),
        Password: "wrong",
      },
      body: "blocked",
    },
    env,
  )
  assert.equal(guestBadPwd.status, 403)

  const guestOk = await app.request(
    "/api/fs/put",
    {
      method: "PUT",
      headers: {
        "File-Path": encodeURIComponent("/r2/drop/guest.txt"),
        Password: "drop-secret",
      },
      body: "guest-uploaded",
    },
    env,
  )
  assert.equal(guestOk.status, 200)
  assert.equal(
    new TextDecoder().decode(r2.objects.get("drop/guest.txt")),
    "guest-uploaded",
  )
})

test("Web Multipart Upload (/fs/multipart/*) works across Workers isolate cold starts and enforces owner isolation", async () => {
  const { env, r2 } = createEnv({ MAX_UPPART: String(2 * 1024 * 1024) })
  const otherUser = {
    id: 9,
    username: "bob",
    password: "x",
    salt: "",
    role: 0,
    permission: 1 << 3, // WRITE_CONTENT
    base_path: "/",
    disabled: false,
    pwd_update_at: new Date().toISOString(),
  }
  await seedUploadEnv(env, { users: [otherUser] })
  const app = makeApp()

  const bobJwt = await sign(
    {
      id: otherUser.id,
      username: otherUser.username,
      role: otherUser.role,
      pwd_ts: passwordStampOf(otherUser),
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    env.JWT_SECRET,
  )

  const chunkA = new Uint8Array(1024 * 1024).fill(0x41) // 1 MiB of 'A'
  const chunkB = new Uint8Array(512 * 1024).fill(0x42) // 512 KiB of 'B'
  const totalSize = chunkA.length + chunkB.length

  // 1. Init (requesting 10 MiB chunk_size, capped by MAX_UPPART=2 MiB; using 1 MiB explicitly here)
  const initRes = await app.request(
    "/api/fs/multipart/init",
    {
      method: "POST",
      headers: {
        Authorization: ADMIN_TOKEN,
        "File-Path": encodeURIComponent("/r2/uploads/archive.bin"),
        "X-File-Size": String(totalSize),
        "X-Chunk-Size": String(1024 * 1024),
        Overwrite: "false",
      },
    },
    env,
  )
  assert.equal(initRes.status, 200)
  const initJson: any = await initRes.json()
  assert.equal(initJson.code, 200)
  const uploadId = initJson.data.upload_id
  assert.equal(initJson.data.total_chunks, 2)
  assert.equal(initJson.data.chunk_size, 1024 * 1024)

  // Simulate Worker isolate switch before uploading chunks!
  __clearMultipartMemoryForTest()
  __clearSessionMemoryForTest()

  // Another user must NOT see or touch admin's session
  const bobStatus = await app.request(
    `/api/fs/multipart/status?upload_id=${encodeURIComponent(uploadId)}`,
    { headers: { Authorization: `Bearer ${bobJwt}` } },
    env,
  )
  assert.equal(bobStatus.status, 404)

  // 2. Upload Chunk 0 (Isolate B)
  const c0Res = await app.request(
    "/api/fs/multipart/chunk",
    {
      method: "PUT",
      headers: {
        Authorization: ADMIN_TOKEN,
        "X-Upload-Id": uploadId,
        "X-Chunk-Index": "0",
      },
      body: chunkA,
    },
    env,
  )
  assert.equal(c0Res.status, 200)

  // Simulate another isolate switch before Chunk 1!
  __clearMultipartMemoryForTest()
  __clearSessionMemoryForTest()

  // 3. Upload Chunk 1 (Isolate C)
  const c1Res = await app.request(
    "/api/fs/multipart/chunk",
    {
      method: "PUT",
      headers: {
        Authorization: ADMIN_TOKEN,
        "X-Upload-Id": uploadId,
        "X-Chunk-Index": "1",
      },
      body: chunkB,
    },
    env,
  )
  assert.equal(c1Res.status, 200)

  // Simulate another isolate switch before status & complete!
  __clearMultipartMemoryForTest()
  __clearSessionMemoryForTest()

  const statusRes = await app.request(
    `/api/fs/multipart/status?upload_id=${encodeURIComponent(uploadId)}`,
    { headers: { Authorization: ADMIN_TOKEN } },
    env,
  )
  assert.equal(statusRes.status, 200)
  const statusJson: any = await statusRes.json()
  assert.deepEqual(statusJson.data.received, [[0, 1]])
  assert.equal(statusJson.data.received_bytes, totalSize)

  // 4. Complete (Isolate D)
  const compRes = await app.request(
    "/api/fs/multipart/complete",
    {
      method: "POST",
      headers: {
        Authorization: ADMIN_TOKEN,
        "X-Upload-Id": uploadId,
      },
    },
    env,
  )
  assert.equal(compRes.status, 200)
  const stored = r2.objects.get("uploads/archive.bin")
  assert.ok(stored)
  assert.equal(stored.length, totalSize)
  assert.equal(stored[0], 0x41)
  assert.equal(stored[chunkA.length], 0x42)

  // 5. Overwrite: false on multipart/init rejects already existing file
  const conflictInit = await app.request(
    "/api/fs/multipart/init",
    {
      method: "POST",
      headers: {
        Authorization: ADMIN_TOKEN,
        "File-Path": encodeURIComponent("/r2/uploads/archive.bin"),
        "X-File-Size": String(totalSize),
        Overwrite: "false",
      },
    },
    env,
  )
  assert.equal(conflictInit.status, 403)

  // 6. Abort cleans up R2 multipart upload & session
  const abortInit = await app.request(
    "/api/fs/multipart/init",
    {
      method: "POST",
      headers: {
        Authorization: ADMIN_TOKEN,
        "File-Path": encodeURIComponent("/r2/uploads/to-abort.bin"),
        "X-File-Size": String(totalSize),
      },
    },
    env,
  )
  const abortId = ((await abortInit.json()) as any).data.upload_id
  const abortRes = await app.request(
    "/api/fs/multipart/abort",
    {
      method: "POST",
      headers: {
        Authorization: ADMIN_TOKEN,
        "X-Upload-Id": abortId,
      },
    },
    env,
  )
  assert.equal(abortRes.status, 200)
  assert.equal(r2.aborted.length, 1)
})

test("/fs/list advertises HttpDirect only when enable_direct_upload is enabled", async () => {
  const { env } = createEnv()
  await seedUploadEnv(env, {
    storages: [
      {
        id: 1,
        mount_path: "/r2-bind",
        driver: "R2",
        disabled: false,
        addition: JSON.stringify({
          mode: "binding",
          bucket_binding: "R2",
          enable_direct_upload: true,
        }),
      },
      {
        id: 2,
        mount_path: "/s3-off",
        driver: "S3",
        disabled: false,
        addition: JSON.stringify({
          bucket: "b",
          endpoint: "https://s3.example.com",
          access_key_id: "ak",
          secret_access_key: "sk",
          enable_direct_upload: false,
        }),
      },
    ],
  })
  const app = makeApp()

  const r2List = await app.request(
    "/api/fs/list",
    {
      method: "POST",
      headers: {
        Authorization: ADMIN_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: "/r2-bind" }),
    },
    env,
  )
  assert.equal(r2List.status, 200)
  const r2Json: any = await r2List.json()
  assert.deepEqual(r2Json.data.direct_upload_tools, [])
})

test("S3Driver native multipart upload (createUploadSession / uploadPart / completeUploadSession / abortUploadSession)", async () => {
  const calls: Array<{ method: string; url: string; body: string }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url
    const method = (init?.method || "GET").toUpperCase()
    const body =
      init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : typeof init?.body === "string"
          ? init.body
          : ""
    calls.push({ method, url, body })

    if (method === "POST" && url.includes("uploads")) {
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>up-123</UploadId></InitiateMultipartUploadResult>`,
        { status: 200 },
      )
    }
    if (method === "PUT" && url.includes("partNumber=")) {
      const m = /partNumber=(\d+)/.exec(url)
      return new Response(null, {
        status: 200,
        headers: { ETag: `"etag-part-${m?.[1]}"` },
      })
    }
    if (method === "POST" && url.includes("uploadId=up-123")) {
      return new Response(`<CompleteMultipartUploadResult/>`, { status: 200 })
    }
    if (method === "DELETE" && url.includes("uploadId=up-123")) {
      return new Response(null, { status: 204 })
    }
    return new Response("not found", { status: 404 })
  }) as any

  try {
    const driver = new S3Driver({
      bucket: "test-bucket",
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      access_key_id: "AK",
      secret_access_key: "SK",
      force_path_style: true,
    })

    const created = await driver.createUploadSession("/s3", "/folder", "movie.mp4", 100)
    assert.ok(created.session)

    const p1 = await driver.uploadPart(
      created.session,
      1,
      new TextEncoder().encode("part-one"),
    )
    assert.equal(p1.etag, "etag-part-1")
    const p2 = await driver.uploadPart(
      created.session,
      2,
      new TextEncoder().encode("part-two"),
    )
    assert.equal(p2.etag, "etag-part-2")

    await driver.completeUploadSession(created.session, [p1.partMd5, p2.partMd5])
    const completeCall = calls.find(
      (c) => c.method === "POST" && c.url.includes("uploadId=up-123"),
    )
    assert.ok(completeCall)
    assert.match(completeCall.body, /<PartNumber>1<\/PartNumber><ETag>"etag-part-1"<\/ETag>/)
    assert.match(completeCall.body, /<PartNumber>2<\/PartNumber><ETag>"etag-part-2"<\/ETag>/)

    await driver.abortUploadSession(created.session)
    assert.ok(
      calls.some((c) => c.method === "DELETE" && c.url.includes("uploadId=up-123")),
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test("/api/me returns full permission mask for admin even when persisted permission=0, and /fs/mkdir works", async () => {
  const { env, r2 } = createEnv()
  const guest = {
    id: 2,
    username: "guest",
    password: "",
    salt: "",
    role: 1,
    permission: 0,
    base_path: "/",
    disabled: false,
    pwd_update_at: new Date().toISOString(),
  }
  await seedUploadEnv(env, {
    users: [guest],
    metas: [
      {
        id: 1,
        path: "/r2/open-drop",
        password: "secret",
        p_sub: true,
        write: true,
        w_sub: true,
        read_users: [],
        read_users_sub: false,
        write_users: [],
        write_users_sub: false,
        hide: "",
        h_sub: false,
        readme: "",
        r_sub: false,
        header: "",
        header_sub: false,
      },
    ],
  })
  const app = makeApp()

  // Admin persisted with permission=0 must still get all permission bits (write_content=bit 3, delete=bit 7, share=bit 14...)
  const meRes = await app.request(
    "/api/me",
    { headers: { Authorization: ADMIN_TOKEN } },
    env,
  )
  assert.equal(meRes.status, 200)
  const meJson: any = await meRes.json()
  assert.equal((meJson.data.permission >> 3) & 1, 1, "admin must have write_content bit")
  assert.equal((meJson.data.permission >> 7) & 1, 1, "admin must have delete bit")
  assert.equal((meJson.data.permission >> 14) & 1, 1, "admin must have share bit")

  // Guest /fs/list on meta.write=true directory reports BOTH write:true and write_content_bypass:true
  const listRes = await app.request(
    "/api/fs/list",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/r2/open-drop", password: "secret" }),
    },
    env,
  )
  assert.equal(listRes.status, 200)
  const listJson: any = await listRes.json()
  assert.equal(listJson.data.write, true)
  assert.equal(listJson.data.write_content_bypass, true)

  // Admin POST /api/fs/mkdir creates directory
  const mkdirAdmin = await app.request(
    "/api/fs/mkdir",
    {
      method: "POST",
      headers: {
        Authorization: ADMIN_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: "/r2/new-folder" }),
    },
    env,
  )
  assert.equal(mkdirAdmin.status, 200)
  assert.ok(r2.objects.has("new-folder/.openlist"))

  // Guest mkdir on write_content_bypass dir: wrong password 403, right password 200
  const mkdirBad = await app.request(
    "/api/fs/mkdir",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Password: "wrong" },
      body: JSON.stringify({ path: "/r2/open-drop/sub1" }),
    },
    env,
  )
  assert.equal(mkdirBad.status, 403)

  const mkdirGuestOk = await app.request(
    "/api/fs/mkdir",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Password: "secret" },
      body: JSON.stringify({ path: "/r2/open-drop/sub1" }),
    },
    env,
  )
  assert.equal(mkdirGuestOk.status, 200)
  assert.ok(r2.objects.has("open-drop/sub1/.openlist"))
})
