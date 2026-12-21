import { StorageDriver, FileItem } from "../../internal/driver/base"
import { sortFileItems } from "../../internal/driver/sort"
import {
  GoogleDriveAddition,
  GoogleFile,
  GOOGLE_DRIVE_FOLDER_MIME,
} from "./types"
import { GoogleDriveClient } from "./util"

/** Google Drive Resumable Upload 中间块必须为 256 KiB 的整数倍 */
const GDRIVE_CHUNK_ALIGN = 256 * 1024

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

type GoogleDriveUploadSessionState =
  | {
      mode?: "fixed"
      uploadUrl: string
      totalSize: number
      chunkSize: number
      mimeType: string
    }
  | {
      mode: "streaming"
      uploadUrl: string
      uploadedBytes: number
      tailBase64: string
      mimeType: string
    }

function googleFileToFileItem(f: GoogleFile): FileItem {
  const hashes: NonNullable<FileItem["hashes"]> = {}
  if (f.md5Checksum) hashes.md5 = f.md5Checksum.toLowerCase()
  if (f.sha1Checksum) hashes.sha1 = f.sha1Checksum.toLowerCase()
  if (f.sha256Checksum) hashes.sha256 = f.sha256Checksum.toLowerCase()
  const hasHashes = Object.keys(hashes).length > 0
  return {
    name: f.name,
    size: f.size ? parseInt(f.size, 10) : 0,
    is_dir: f.mimeType === GOOGLE_DRIVE_FOLDER_MIME,
    modified: f.modifiedTime || f.createdTime || new Date().toISOString(),
    sign: "",
    type: f.mimeType === GOOGLE_DRIVE_FOLDER_MIME ? 1 : 0,
    thumb: f.thumbnailLink || "",
    raw_url: "",
    ...(hashes.md5 ? { hash: hashes.md5 } : {}),
    ...(hasHashes ? { hashes } : {}),
  }
}

export class GoogleDrive implements StorageDriver {
  private client: GoogleDriveClient
  private addition: GoogleDriveAddition

  constructor(addition: GoogleDriveAddition) {
    this.addition = addition
    this.client = new GoogleDriveClient(addition)
  }

  async init(): Promise<void> {
    await this.client.init()
  }

  async list(_virtualPath: string, physicalPath: string): Promise<FileItem[]> {
    const folderId = await this.client.resolveFileId(physicalPath)
    const files = await this.client.listFiles(folderId)
    const items = files.map(googleFileToFileItem)
    return sortFileItems(
      items,
      this.addition.order_by,
      this.addition.order_direction,
    )
  }

  async get(_virtualPath: string, physicalPath: string): Promise<FileItem> {
    const fileId = await this.client.resolveFileId(physicalPath)
    const file = await this.client.getFile(fileId).catch(() => null)
    if (file) {
      const item = googleFileToFileItem(file)
      // Attach download URL + auth header
      item.raw_url = this.client.getDownloadUrl(fileId)
      item.raw_url_headers = this.client.getDownloadHeaders()
      return item
    }
    // Fallback: the path may be a folder that isn't found via getFile
    // (e.g. the storage root). Probe it by listing.
    const parts = physicalPath.split("/").filter(Boolean)
    const name = parts[parts.length - 1] || "root"
    try {
      await this.client.listFiles(fileId)
      return {
        name,
        size: 0,
        is_dir: true,
        modified: new Date().toISOString(),
        sign: "",
        type: 1,
        raw_url: "",
      }
    } catch {}
    return {
      name,
      size: 0,
      is_dir: false,
      modified: new Date().toISOString(),
      sign: "",
      type: 0,
      raw_url: "",
    }
  }

  async mkdir(_virtualPath: string, physicalPath: string): Promise<void> {
    const { parentId, name } =
      await this.client.resolveParentAndName(physicalPath)
    await this.client.mkdir(parentId, name)
  }

  async rename(
    _virtualPath: string,
    physicalPath: string,
    newName: string,
  ): Promise<void> {
    const fileId = await this.client.resolveFileId(physicalPath)
    await this.client.rename(fileId, newName)
  }

  async remove(
    _virtualPath: string,
    physicalPath: string,
    _names: string[],
  ): Promise<void> {
    const fileId = await this.client.resolveFileId(physicalPath)
    await this.client.remove(fileId)
  }

  async move(
    _srcDir: string,
    _dstDir: string,
    _names: string[],
    srcPhysical: string,
    dstPhysical: string,
  ): Promise<void> {
    const fileId = await this.client.resolveFileId(srcPhysical)
    const srcParts = srcPhysical.split("/").filter(Boolean)
    srcParts.pop()
    const srcParentId = await this.client.resolveFileId(
      "/" + srcParts.join("/"),
    )
    // dstPhysical 是目标项自身的物理路径，父目录去掉末段即得；
    // dstDir 是虚拟路径（含挂载前缀），而 resolveFileId 期望物理路径，直接用会错位。
    const { parentId: dstParentId } =
      await this.client.resolveParentAndName(dstPhysical)
    await this.client.move(fileId, srcParentId, dstParentId)
  }

  async copy(
    _srcDir: string,
    _dstDir: string,
    _names: string[],
    srcPhysical: string,
    dstPhysical: string,
  ): Promise<void> {
    const fileId = await this.client.resolveFileId(srcPhysical)
    // 目标父目录与目标名字均以 dstPhysical（目标项自身路径）为准。
    const { parentId: dstParentId, name } =
      await this.client.resolveParentAndName(dstPhysical)
    await this.client.copy(fileId, dstParentId, name)
  }

  /** Google Drive Resumable Upload 要求按序上传分片 */
  readonly sequentialUpload = true

  async put(
    _virtualPath: string,
    physicalPath: string,
    content: Uint8Array,
  ): Promise<void> {
    const { parentId, name } =
      await this.client.resolveParentAndName(physicalPath)
    await this.client.putFile(parentId, name, content)
  }

  /**
   * Google Drive 原生 Resumable 分片上传会话（跨 Workers Isolate 无状态续传）：
   * - 已知总大小与定长分片（Web `/fs/multipart/*`）：使用 `mode: "fixed"`，
   *   携带 `X-Upload-Content-Length`，每片直接按 `(partNumber-1)*chunkSize` 提交；
   * - 未知总大小（S3 `CreateMultipartUpload`）：使用 `mode: "streaming"`，
   *   省略 `X-Upload-Content-Length`，每片流式推送 maximal 256 KiB 对齐前缀（`bytes start-end/*`），
   *   仅在会话状态中保留末尾 `1B ~ 256KiB` 尾块，于 `completeUploadSession` 一次性提交收尾，
   *   彻底避免把整文件缓存进 KV 或 Worker 内存。
   */
  async createUploadSession(
    _virtualDir: string,
    physicalDir: string,
    fileName: string,
    fileSize = 0,
    _md5 = "",
    chunkSize = 0,
  ): Promise<{ session: string; reuse?: boolean }> {
    const parentId = await this.client.resolveFileId(physicalDir || "/")
    if (
      Number.isFinite(fileSize) &&
      fileSize > 0 &&
      Number.isFinite(chunkSize) &&
      chunkSize > 0
    ) {
      const uploadUrl = await this.client.createResumableUpload(
        parentId,
        fileName,
        fileSize,
      )
      return {
        session: JSON.stringify({
          mode: "fixed",
          uploadUrl,
          totalSize: fileSize,
          chunkSize,
          mimeType: "application/octet-stream",
        } satisfies GoogleDriveUploadSessionState),
      }
    }

    const uploadUrl = await this.client.createResumableUpload(
      parentId,
      fileName,
      undefined,
    )
    return {
      session: JSON.stringify({
        mode: "streaming",
        uploadUrl,
        uploadedBytes: 0,
        tailBase64: "",
        mimeType: "application/octet-stream",
      } satisfies GoogleDriveUploadSessionState),
    }
  }

  async uploadPart(
    session: string,
    partNumber: number,
    chunk: Uint8Array,
  ): Promise<{ partMd5: string; nextSession?: string }> {
    const parsed = JSON.parse(session) as GoogleDriveUploadSessionState
    if (parsed.mode === "streaming") {
      const prevTail = base64ToBytes(parsed.tailBase64 || "")
      let buf: Uint8Array
      if (prevTail.length === 0) {
        buf = chunk
      } else {
        buf = new Uint8Array(prevTail.length + chunk.length)
        buf.set(prevTail, 0)
        buf.set(chunk, prevTail.length)
      }

      // 始终保留至少 1 字节（最多 256 KiB）作为尾块，保证：
      // 1) 所有中间块严格满足 Google Drive 256 KiB 对齐要求；
      // 2) Complete 时始终能通过 `bytes offset-(total-1)/total` 稳定提交任意大小文件。
      const flushLen =
        buf.length > GDRIVE_CHUNK_ALIGN
          ? Math.floor((buf.length - 1) / GDRIVE_CHUNK_ALIGN) * GDRIVE_CHUNK_ALIGN
          : 0

      let uploadedBytes = parsed.uploadedBytes || 0
      if (flushLen > 0) {
        await this.client.uploadResumableChunk(
          parsed.uploadUrl,
          buf.subarray(0, flushLen),
          uploadedBytes,
          "*",
          parsed.mimeType,
        )
        uploadedBytes += flushLen
      }

      const newTail = buf.subarray(flushLen)
      const nextSession = JSON.stringify({
        mode: "streaming",
        uploadUrl: parsed.uploadUrl,
        uploadedBytes,
        tailBase64: bytesToBase64(newTail),
        mimeType: parsed.mimeType,
      } satisfies GoogleDriveUploadSessionState)

      return {
        partMd5: `${partNumber}:${uploadedBytes}:${chunk.length}`,
        nextSession,
      }
    }

    const offset = (partNumber - 1) * parsed.chunkSize
    await this.client.uploadResumableChunk(
      parsed.uploadUrl,
      chunk,
      offset,
      parsed.totalSize,
      parsed.mimeType,
    )
    return { partMd5: `${partNumber}:${offset}:${chunk.length}` }
  }

  async completeUploadSession(session: string): Promise<void> {
    try {
      const parsed = JSON.parse(session) as GoogleDriveUploadSessionState
      if (parsed.mode === "streaming") {
        const tail = base64ToBytes(parsed.tailBase64 || "")
        await this.client.finishResumableUpload(
          parsed.uploadUrl,
          tail,
          parsed.uploadedBytes || 0,
          parsed.mimeType || "application/octet-stream",
        )
      }
    } finally {
      this.client.clearPathCache()
    }
  }

  async abortUploadSession(session: string): Promise<void> {
    try {
      const parsed = JSON.parse(session) as { uploadUrl?: string }
      if (parsed.uploadUrl) {
        await this.client.abortResumableUpload(parsed.uploadUrl)
      }
    } catch {}
  }
}
