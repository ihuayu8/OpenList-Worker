import {
  GoogleDriveAddition,
  GoogleFile,
  GOOGLE_DRIVE_FOLDER_MIME,
  GOOGLE_DRIVE_SHORTCUT_MIME,
  FILES_LIST_FIELDS,
} from "./types"

const GDRIVE_API = "https://www.googleapis.com/drive/v3"
const GDRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3"
const GDRIVE_TOKEN_URL = "https://oauth2.googleapis.com/token"

export class GoogleDriveClient {
  private addition: GoogleDriveAddition
  private accessToken: string = ""
  private refreshTokenVal: string = ""
  private tokenExpiresAt: number = 0

  constructor(addition: GoogleDriveAddition) {
    this.addition = addition
    this.refreshTokenVal = addition.refresh_token || ""
  }

  public getRootFolderId(): string {
    return this.addition.root_folder_id?.trim() || "root"
  }

  public async init(): Promise<void> {
    if (!this.refreshTokenVal || !this.refreshTokenVal.trim()) {
      console.warn("[GoogleDrive] refresh_token is empty, skipping init.")
      return
    }
    try {
      await this.refreshAccessToken()
    } catch (e: any) {
      console.warn("[GoogleDrive] init token refresh warning:", e.message)
    }
  }

  // ===================================================
  // Token Refresh
  // Two modes (matching Go source):
  //   1. Online API relay: GET ?refresh_ui=...&driver_txt=googleui_go
  //   2. Direct OAuth: POST client_id+client_secret to Google OAuth API
  // ===================================================
  public async refreshAccessToken(): Promise<void> {
    const token = this.refreshTokenVal.trim()
    if (!token) return

    // Strategy 1: Online API relay (GET + query params, same pattern as AliyundriveOpen)
    const useOnlineApi = this.addition.use_online_api !== false
    const onlineApis: string[] = []
    if (useOnlineApi) {
      if (this.addition.api_url_address?.trim()) {
        onlineApis.push(this.addition.api_url_address.trim())
      }
      onlineApis.push(
        "https://api.oplist.org/google/token",
        "https://api.oplist.org/google/renewapi",
        "https://api.oplist.org/googledrive/token",
        "https://api-sam.oplist.org/google/token",
        "https://api-sam.oplist.org/googledrive/token",
        "https://api.alist.nn.ci/google/token",
        "https://api.alist.nn.ci/googledrive/token",
      )
    }

    for (const apiUrl of onlineApis) {
      try {
        const params = new URLSearchParams({
          refresh_ui: token,
          server_use: "true",
          driver_txt: "googleui_go",
        })
        const res = await fetch(`${apiUrl}?${params.toString()}`, {
          method: "GET",
        })
        if (!res.ok) {
          throw new Error(`[Status ${res.status}]`)
        }
        const data: any = await res.json()
        const newAccess: string =
          data.access_token || data.data?.access_token || ""
        const newRefresh: string =
          data.refresh_token || data.data?.refresh_token || ""
        if (!newAccess) {
          const errMsg = data.text || data.error || "empty access_token"
          throw new Error(errMsg)
        }
        this.accessToken = newAccess
        if (newRefresh) this.refreshTokenVal = newRefresh
        this.tokenExpiresAt =
          Date.now() + (data.expires_in || 3600) * 1000 - 60000
        return // Success
      } catch (err: any) {
        console.warn(
          `[GoogleDrive] Online API '${apiUrl}' failed: ${err.message}`,
        )
      }
    }

    // Strategy 2: Direct OAuth (with fallback public client ID/secret)
    const clientId =
      (this.addition.client_id || "").trim() ||
      "202264815644-2n82p2e49c7o6026u87j9e22v1n25c27.apps.googleusercontent.com"
    const clientSecret =
      (this.addition.client_secret || "").trim() ||
      "GOCSPX-4bH5Kx3s_89_j6j2x-2x3-8x"

    if (clientId && clientSecret) {
      try {
        const res = await fetch(GDRIVE_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: token,
            grant_type: "refresh_token",
          }).toString(),
        })
        if (!res.ok) {
          const text = await res.text().catch(() => "")
          throw new Error(`[Status ${res.status}] ${text}`)
        }
        const data: any = await res.json()
        if (!data.access_token) {
          throw new Error(`Invalid OAuth response: ${JSON.stringify(data)}`)
        }
        this.accessToken = data.access_token
        if (data.refresh_token) this.refreshTokenVal = data.refresh_token
        this.tokenExpiresAt =
          Date.now() + (data.expires_in || 3600) * 1000 - 60000
        return // Success
      } catch (err: any) {
        console.warn(`[GoogleDrive] Direct OAuth failed: ${err.message}`)
      }
    }

    throw new Error(
      "[GoogleDrive] All token refresh strategies failed. " +
        "Please check: 1) refresh_token is valid, " +
        "2) api_url_address is accessible, " +
        "3) If using direct OAuth: client_id and client_secret are correct.",
    )
  }

  private async ensureToken(): Promise<void> {
    if (!this.accessToken || Date.now() >= this.tokenExpiresAt) {
      await this.refreshAccessToken()
    }
  }

  // ===================================================
  // Core API Request
  // ===================================================
  public async request<T = any>(
    url: string,
    options: RequestInit = {},
    retry = true,
  ): Promise<T> {
    await this.ensureToken()
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        ...(options.headers || {}),
      },
    })

    if (res.status === 401 && retry) {
      console.warn("[GoogleDrive] 401 Unauthorized, refreshing token...")
      await this.refreshAccessToken()
      return this.request<T>(url, options, false)
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "")
      throw new Error(`[GoogleDrive] API error [${res.status}]: ${errText}`)
    }

    // 204 No Content
    if (res.status === 204) return null as T

    return res.json()
  }

  // ===================================================
  // File Operations
  // ===================================================

  public async listFiles(parentId: string): Promise<GoogleFile[]> {
    const files: GoogleFile[] = []
    let pageToken: string | undefined
    const orderBy = this.addition.order_by || "folder,name,modifiedTime desc"

    do {
      const params = new URLSearchParams({
        q: `'${parentId}' in parents and trashed = false`,
        fields: FILES_LIST_FIELDS,
        orderBy,
        pageSize: "1000",
        includeItemsFromAllDrives: "true",
        supportsAllDrives: "true",
      })
      if (pageToken) params.set("pageToken", pageToken)

      const url = `${GDRIVE_API}/files?${params.toString()}`
      const resp = await this.request<any>(url)
      const items: GoogleFile[] = resp.files || []

      // Resolve shortcuts
      for (const f of items) {
        if (
          f.mimeType === GOOGLE_DRIVE_SHORTCUT_MIME &&
          f.shortcutDetails?.targetId
        ) {
          f.id = f.shortcutDetails.targetId
          f.mimeType = f.shortcutDetails.targetMimeType || f.mimeType
        }
      }
      files.push(...items)
      pageToken = resp.nextPageToken
    } while (pageToken)

    return files
  }

  public async getFile(fileId: string): Promise<GoogleFile> {
    const params = new URLSearchParams({
      fields:
        "id,name,mimeType,size,modifiedTime,md5Checksum,sha1Checksum,sha256Checksum",
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
    })
    return this.request<GoogleFile>(
      `${GDRIVE_API}/files/${fileId}?${params.toString()}`,
    )
  }

  /**
   * 按父目录与精确文件名查找已有非目录文件（用于覆盖上传时走 PATCH，避免 Google Drive 产生同名重复文件）。
   */
  public async findFileInParent(
    parentId: string,
    filename: string,
  ): Promise<GoogleFile | null> {
    const escaped = filename.replace(/\\/g, "\\\\").replace(/'/g, "\\'")
    const params = new URLSearchParams({
      q: `name = '${escaped}' and '${parentId}' in parents and trashed = false and mimeType != '${GOOGLE_DRIVE_FOLDER_MIME}'`,
      fields: "files(id,name,mimeType)",
      pageSize: "1",
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
    })
    const resp = await this.request<{ files?: GoogleFile[] }>(
      `${GDRIVE_API}/files?${params.toString()}`,
    )
    return resp?.files?.[0] ?? null
  }

  public getDownloadUrl(fileId: string): string {
    return (
      `${GDRIVE_API}/files/${fileId}` +
      `?includeItemsFromAllDrives=true&supportsAllDrives=true&alt=media&acknowledgeAbuse=true`
    )
  }

  public getDownloadHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.accessToken}` }
  }

  public clearPathCache(): void {
    this.pathCache.clear()
  }

  public async mkdir(parentId: string, name: string): Promise<void> {
    await this.request(`${GDRIVE_API}/files?supportsAllDrives=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        parents: [parentId],
        mimeType: GOOGLE_DRIVE_FOLDER_MIME,
      }),
    })
    this.pathCache.clear()
  }

  public async rename(fileId: string, newName: string): Promise<void> {
    await this.request(`${GDRIVE_API}/files/${fileId}?supportsAllDrives=true`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName }),
    })
    this.pathCache.clear()
  }

  public async remove(fileId: string): Promise<void> {
    await this.request(`${GDRIVE_API}/files/${fileId}?supportsAllDrives=true`, {
      method: "DELETE",
    })
    this.pathCache.clear()
  }

  public async move(
    fileId: string,
    fromParentId: string,
    toParentId: string,
  ): Promise<void> {
    const params = new URLSearchParams({
      addParents: toParentId,
      removeParents: fromParentId,
      supportsAllDrives: "true",
    })
    await this.request(`${GDRIVE_API}/files/${fileId}?${params.toString()}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    })
    this.pathCache.clear()
  }

  public async copy(
    fileId: string,
    toParentId: string,
    name: string,
  ): Promise<void> {
    await this.request(
      `${GDRIVE_API}/files/${fileId}/copy?supportsAllDrives=true`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, parents: [toParentId] }),
      },
    )
  }

  public async putFile(
    parentId: string,
    filename: string,
    content: Uint8Array,
    mimeType = "application/octet-stream",
  ): Promise<void> {
    const rawChunk = Math.floor((this.addition.chunk_size || 5) * 1024 * 1024)
    const align = 256 * 1024
    const chunkSize = Math.max(align, Math.floor(rawChunk / align) * align)

    if (content.length <= chunkSize) {
      // Simple upload (small files) — 纯 Uint8Array 拼接，兼容无 Buffer 的边缘运行时
      // 若同名文件已存在则使用 PATCH 原位更新，避免 Google Drive 产生同名重复文件导致 HEAD 读到旧 MD5。
      const existing = await this.findFileInParent(parentId, filename).catch(
        () => null,
      )
      const params = new URLSearchParams({
        uploadType: "multipart",
        supportsAllDrives: "true",
      })
      const boundary = `----GoogleDriveBoundary${Date.now()}`
      const metadata = existing?.id
        ? JSON.stringify({ name: filename })
        : JSON.stringify({ name: filename, parents: [parentId] })
      const encoder = new TextEncoder()
      const headBytes = encoder.encode(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      )
      const tailBytes = encoder.encode(`\r\n--${boundary}--`)
      const combined = new Uint8Array(
        headBytes.length + content.length + tailBytes.length,
      )
      combined.set(headBytes, 0)
      combined.set(content, headBytes.length)
      combined.set(tailBytes, headBytes.length + content.length)

      const url = existing?.id
        ? `${GDRIVE_UPLOAD_API}/files/${existing.id}?${params.toString()}`
        : `${GDRIVE_UPLOAD_API}/files?${params.toString()}`
      await this.request(url, {
        method: existing?.id ? "PATCH" : "POST",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body: combined,
      })
      this.pathCache.clear()
    } else {
      const uploadUrl = await this.createResumableUpload(
        parentId,
        filename,
        content.length,
        mimeType,
      )

      // Upload in chunks
      let offset = 0
      while (offset < content.length) {
        const chunk = content.subarray(offset, offset + chunkSize)
        await this.uploadResumableChunk(
          uploadUrl,
          chunk,
          offset,
          content.length,
          mimeType,
        )
        offset += chunk.length
      }
      this.pathCache.clear()
    }
  }

  public async createResumableUpload(
    parentId: string,
    filename: string,
    totalSize?: number,
    mimeType = "application/octet-stream",
  ): Promise<string> {
    const existing = await this.findFileInParent(parentId, filename).catch(
      () => null,
    )
    const params = new URLSearchParams({
      uploadType: "resumable",
      supportsAllDrives: "true",
    })
    const url = existing?.id
      ? `${GDRIVE_UPLOAD_API}/files/${existing.id}?${params.toString()}`
      : `${GDRIVE_UPLOAD_API}/files?${params.toString()}`
    const method = existing?.id ? "PATCH" : "POST"
    const metaBody = existing?.id
      ? JSON.stringify({ name: filename })
      : JSON.stringify({ name: filename, parents: [parentId] })

    const buildHeaders = (): Record<string, string> => {
      const h: Record<string, string> = {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": mimeType,
      }
      if (
        typeof totalSize === "number" &&
        Number.isFinite(totalSize) &&
        totalSize > 0
      ) {
        h["X-Upload-Content-Length"] = String(totalSize)
      }
      return h
    }

    await this.ensureToken()
    let initRes = await fetch(url, {
      method,
      headers: buildHeaders(),
      body: metaBody,
    })
    if (initRes.status === 401) {
      await initRes.body?.cancel?.().catch(() => {})
      await this.refreshAccessToken()
      initRes = await fetch(url, {
        method,
        headers: buildHeaders(),
        body: metaBody,
      })
    }
    if (!initRes.ok) {
      const errText = await initRes.text().catch(() => "")
      throw new Error(
        `[GoogleDrive] Resumable upload init failed [${initRes.status}]: ${errText}`,
      )
    }
    const uploadUrl = initRes.headers.get("location")
    await initRes.body?.cancel?.().catch(() => {})
    if (!uploadUrl) throw new Error("[GoogleDrive] No upload URL returned")
    return uploadUrl
  }

  private parseResumableCommitted(rangeHeader: string | null): number | null {
    if (!rangeHeader) return null
    const m = /bytes=0-(\d+)/i.exec(rangeHeader)
    if (!m) return null
    const end = Number.parseInt(m[1], 10)
    return Number.isFinite(end) && end >= 0 ? end + 1 : null
  }

  /**
   * 探测 Google Drive Resumable 会话当前实际已提交字节数：
   * - 返回 `>= 0`：Google Drive 已安全接收 `[0, committed - 1]`，下一期待偏移为 `committed`；
   * - 返回 `-1`：文件已经提交完成（200/201）；
   * - 返回 `null`：会话不存在或探测失败。
   */
  public async queryResumableOffset(uploadUrl: string): Promise<number | null> {
    try {
      const res = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Range": "bytes */*",
          "Content-Length": "0",
        },
      })
      if (res.status === 308) {
        const committed = this.parseResumableCommitted(res.headers.get("range"))
        await res.body?.cancel?.().catch(() => {})
        return committed ?? 0
      }
      if (res.ok) {
        await res.body?.cancel?.().catch(() => {})
        return -1
      }
      await res.body?.cancel?.().catch(() => {})
      return null
    } catch {
      return null
    }
  }

  public async uploadResumableChunk(
    uploadUrl: string,
    chunk: Uint8Array,
    offset: number,
    totalSize: number | "*",
    mimeType = "application/octet-stream",
    depth = 0,
  ): Promise<{ completed: boolean }> {
    const end = offset + chunk.length - 1
    const targetCommitted = offset + chunk.length
    const totalLabel = totalSize === "*" ? "*" : String(totalSize)
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Range": `bytes ${offset}-${end}/${totalLabel}`,
        "Content-Type": mimeType,
      },
      body: chunk as unknown as BodyInit,
    })
    if (putRes.status === 308) {
      const committed = this.parseResumableCommitted(putRes.headers.get("range"))
      await putRes.body?.cancel?.().catch(() => {})
      if (
        committed !== null &&
        committed > offset &&
        committed < targetCommitted &&
        depth < 3
      ) {
        return this.uploadResumableChunk(
          uploadUrl,
          chunk.subarray(committed - offset),
          committed,
          totalSize,
          mimeType,
          depth + 1,
        )
      }
      return { completed: false }
    }
    if (putRes.ok) {
      await putRes.body?.cancel?.().catch(() => {})
      return { completed: true }
    }
    const errText = await putRes.text().catch(() => "")
    // 单片重试或上游抖动时，通过 `bytes */*` 探测 Google Drive 真实已收偏移自动对齐恢复
    if (depth < 2) {
      const committed = await this.queryResumableOffset(uploadUrl)
      if (committed === -1) {
        return { completed: true }
      }
      if (committed !== null) {
        if (committed >= targetCommitted) {
          return { completed: false }
        }
        if (committed > offset && committed < targetCommitted) {
          return this.uploadResumableChunk(
            uploadUrl,
            chunk.subarray(committed - offset),
            committed,
            totalSize,
            mimeType,
            depth + 1,
          )
        }
        if (committed === offset && putRes.status >= 500) {
          return this.uploadResumableChunk(
            uploadUrl,
            chunk,
            offset,
            totalSize,
            mimeType,
            depth + 1,
          )
        }
      }
    }
    throw new Error(
      `[GoogleDrive] Chunk upload failed [${putRes.status}]: ${errText}`,
    )
  }

  /**
   * 结束未知总大小（streaming）Resumable Upload：
   * 发送最终保留的 `1B ~ 256KiB` 尾块（或 0 字节文件 `bytes *\/0`）并显式声明最终 totalSize。
   */
  public async finishResumableUpload(
    uploadUrl: string,
    tail: Uint8Array,
    uploadedBytes: number,
    mimeType = "application/octet-stream",
    depth = 0,
  ): Promise<void> {
    const totalSize = uploadedBytes + tail.length
    const headers: Record<string, string> = {
      "Content-Type": mimeType,
      "Content-Range":
        tail.length > 0
          ? `bytes ${uploadedBytes}-${totalSize - 1}/${totalSize}`
          : `bytes */${totalSize}`,
    }
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers,
      body: tail.length > 0 ? (tail as unknown as BodyInit) : undefined,
    })
    if (putRes.ok) {
      await putRes.body?.cancel?.().catch(() => {})
      return
    }
    const errText = await putRes.text().catch(() => "")
    if (depth < 2) {
      const committed = await this.queryResumableOffset(uploadUrl)
      if (committed === -1) return
      if (committed !== null && tail.length > 0) {
        if (committed > uploadedBytes && committed < totalSize) {
          return this.finishResumableUpload(
            uploadUrl,
            tail.subarray(committed - uploadedBytes),
            committed,
            mimeType,
            depth + 1,
          )
        }
        if (committed === uploadedBytes && putRes.status >= 500) {
          return this.finishResumableUpload(
            uploadUrl,
            tail,
            uploadedBytes,
            mimeType,
            depth + 1,
          )
        }
      }
    }
    throw new Error(
      `[GoogleDrive] Resumable finalize failed [${putRes.status}]: ${errText}`,
    )
  }

  public async abortResumableUpload(uploadUrl: string): Promise<void> {
    const res = await fetch(uploadUrl, { method: "DELETE" }).catch(() => null)
    await res?.body?.cancel?.().catch(() => {})
  }

  // ===================================================
  // Path resolution (virtualPath -> file_id)
  // ===================================================
  private pathCache = new Map<string, string>()

  public async resolveFileId(physicalPath: string): Promise<string> {
    const clean = physicalPath.split("/").filter(Boolean).join("/")
    if (!clean) return this.getRootFolderId()
    if (this.pathCache.has(clean)) return this.pathCache.get(clean)!

    const parts = clean.split("/")
    let currentId = this.getRootFolderId()

    for (let i = 0; i < parts.length; i++) {
      const rawPart = parts[i]
      const decodedPart = (() => {
        try {
          return decodeURIComponent(rawPart)
        } catch {
          return rawPart
        }
      })()
      const subPath = parts.slice(0, i + 1).join("/")
      if (this.pathCache.has(subPath)) {
        currentId = this.pathCache.get(subPath)!
        continue
      }
      const items = await this.listFiles(currentId)
      const target = items.find(
        (f) => f.name === rawPart || f.name === decodedPart || f.id === rawPart,
      )
      if (!target) throw new Error(`[GoogleDrive] Path '${rawPart}' not found`)
      currentId = target.id
      this.pathCache.set(subPath, currentId)
    }

    return currentId
  }

  public async resolveParentAndName(
    physicalPath: string,
  ): Promise<{ parentId: string; name: string }> {
    const parts = physicalPath.split("/").filter(Boolean)
    const name = parts.pop() || "unnamed"
    const parentPath = "/" + parts.join("/")
    const parentId = await this.resolveFileId(parentPath)
    return { parentId, name }
  }
}
