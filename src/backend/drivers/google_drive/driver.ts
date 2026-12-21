import { StorageDriver, FileItem } from "../../internal/driver/base"
import { sortFileItems } from "../../internal/driver/sort"
import {
  GoogleDriveAddition,
  GoogleFile,
  GOOGLE_DRIVE_FOLDER_MIME,
} from "./types"
import { GoogleDriveClient } from "./util"

function googleFileToFileItem(f: GoogleFile): FileItem {
  return {
    name: f.name,
    size: f.size ? parseInt(f.size, 10) : 0,
    is_dir: f.mimeType === GOOGLE_DRIVE_FOLDER_MIME,
    modified: f.modifiedTime || f.createdTime || new Date().toISOString(),
    sign: "",
    type: f.mimeType === GOOGLE_DRIVE_FOLDER_MIME ? 1 : 0,
    thumb: f.thumbnailLink || "",
    raw_url: "",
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
   * Google Drive 原生 Resumable 分片上传会话：
   * session 为自包含 JSON（uploadUrl + totalSize + chunkSize），跨 Workers Isolate 无状态续传。
   */
  async createUploadSession(
    _virtualDir: string,
    physicalDir: string,
    fileName: string,
    fileSize = 0,
    _md5 = "",
    chunkSize = 0,
  ): Promise<{ session: string; reuse?: boolean }> {
    if (!Number.isFinite(fileSize) || fileSize <= 0 || chunkSize <= 0) {
      throw new Error("GoogleDrive resumable upload requires known file size")
    }
    const parentId = await this.client.resolveFileId(physicalDir || "/")
    const uploadUrl = await this.client.createResumableUpload(
      parentId,
      fileName,
      fileSize,
    )
    return {
      session: JSON.stringify({
        uploadUrl,
        totalSize: fileSize,
        chunkSize,
        mimeType: "application/octet-stream",
      }),
    }
  }

  async uploadPart(
    session: string,
    partNumber: number,
    chunk: Uint8Array,
  ): Promise<{ partMd5: string }> {
    const parsed = JSON.parse(session) as {
      uploadUrl: string
      totalSize: number
      chunkSize: number
      mimeType: string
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

  async completeUploadSession(_session: string): Promise<void> {
    // Google Drive 在最后一片 Content-Range 送达时已自动完成提交
    this.client.clearPathCache()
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
