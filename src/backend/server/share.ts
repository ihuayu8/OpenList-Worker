import { Hono } from "hono"
import { getDb, saveDb } from "../internal/model/db"
import { adminAuthMiddleware, getUserFromContext } from "./middlewares"
import {
  can,
  PermissionBit,
  isAdmin,
  getActualPath,
  isWithinUserRoot,
  type UserPermissionObj,
} from "../pkg/permission"
import { canAccess, getNearestMeta } from "../pkg/meta"

export const shareRouter = new Hono<{
  Variables: { owner?: UserPermissionObj }
}>()

function sanitizePath(p: string): string {
  const normalized = (p || "").replace(/\\/g, "/").replace(/\/+/g, "/")
  const segments = normalized.split("/").filter((s) => s && s !== ".")
  if (segments.some((s) => s === "..")) {
    throw new Error("Path traversal segment '..' is not allowed")
  }
  return "/" + segments.join("/")
}

function ownedBy(share: any, owner?: UserPermissionObj) {
  return !owner || share.creator_id === owner.id
}

function present(share: any, owner?: UserPermissionObj) {
  if (!owner || isAdmin(owner)) return share
  const base = getActualPath(owner, "/")
  const files = (share.files || []).map((file: string) => {
    if (!isWithinUserRoot(owner, file)) return null
    return base === "/" ? file : file.slice(base.length) || "/"
  })
  // The root may have changed. Keep the ability to disable/delete the old
  // link without revealing paths outside the new root.
  return { ...share, files: files.includes(null) ? [] : files }
}

async function resolveFiles(input: unknown, user: UserPermissionObj, env: any) {
  if (!Array.isArray(input) || !input.length)
    throw new Error("Missing file paths")
  const files: string[] = []
  for (const file of input) {
    if (typeof file !== "string" || !file.trim() || file.includes("\0"))
      throw new Error("Invalid path")
    const clean = sanitizePath(file)
    if (clean.startsWith("/@s")) throw new Error("Invalid share path")
    const path = isAdmin(user) ? clean : getActualPath(user, clean)
    if (
      !isAdmin(user) &&
      !canAccess(user, await getNearestMeta(path, env), path)
    ) {
      throw new Error("Permission denied")
    }
    files.push(path)
  }
  return files
}

shareRouter.use("/mine/*", async (c, next) => {
  const user = await getUserFromContext(c)
  if (!user?.id || !can(user, PermissionBit.SHARE)) {
    return c.json({ code: 403, message: "Permission denied", data: null }, 403)
  }
  c.set("owner", user)
  c.header("Cache-Control", "private, no-store")
  return next()
})

// 分享管理接口需要管理员权限（list/get/update/delete）
shareRouter.use("/list", adminAuthMiddleware)
shareRouter.use("/get", adminAuthMiddleware)
shareRouter.use("/update", adminAuthMiddleware)
shareRouter.use("/delete", adminAuthMiddleware)
shareRouter.use("/cancel", adminAuthMiddleware)
shareRouter.use("/enable", adminAuthMiddleware)
shareRouter.use("/disable", adminAuthMiddleware)

// List all shares (returns full data aligned with Go backend)
shareRouter.on("GET", ["/list", "/mine/list"], async (c) => {
  const db = await getDb(c.env)
  const owner = c.get("owner")
  const shares = (db.shares || [])
    .filter((s: any) => ownedBy(s, owner))
    .map((s: any) => present(s, owner))
  return c.json({
    code: 200,
    message: "success",
    data: { content: shares, total: shares.length },
  })
})

// Get a single share
shareRouter.get("/get", async (c) => {
  const id = c.req.query("id") || ""
  const db = await getDb(c.env)
  const share = (db.shares || []).find((s: any) => s.id === id)
  if (!share) {
    return c.json({ code: 404, message: "share not found", data: null })
  }
  return c.json({ code: 200, message: "success", data: share })
})

// Create a new share (requires logged-in user with SHARE permission; admins always allowed)
shareRouter.post("/create", async (c) => {
  const user = await getUserFromContext(c)
  if (!user || user.disabled) {
    return c.json({ code: 401, message: "Unauthorized", data: null }, 401)
  }

  // 检查分享权限位
  if (!isAdmin(user) && !can(user, PermissionBit.SHARE)) {
    return c.json({ code: 403, message: "Permission denied", data: null }, 403)
  }

  const body = await c.req.json().catch(() => ({}))
  const db = await getDb(c.env)

  // 校验并清理分享路径
  let files: string[]
  try {
    files = await resolveFiles(body.files, user, c.env)
  } catch (err: any) {
    return c.json(
      { code: 400, message: err.message || "Invalid file path", data: null },
      400,
    )
  }

  // 校验自定义 ID 格式
  const rawId = body.id ? String(body.id).trim() : ""
  if (rawId && !/^[a-zA-Z0-9_-]{1,64}$/.test(rawId)) {
    return c.json(
      {
        code: 400,
        message:
          "Invalid share id format (only alphanumeric, _ and - allowed, max 64 chars)",
        data: null,
      },
      400,
    )
  }

  const shareId = rawId || generateShareId()

  if ((db.shares || []).some((s: any) => s.id === shareId)) {
    return c.json(
      {
        code: 400,
        message: "share id already exists",
        data: null,
      },
      400,
    )
  }

  const restoring = isAdmin(user) && !!body.creator
  const creator = restoring ? body.creator : user.username
  const newShare = {
    id: shareId,
    new_id: shareId,
    creator,
    creator_id: restoring
      ? (db.users.find((u: any) => u.username === creator)?.id ?? -1)
      : (user.id ?? -1),
    creator_role: restoring ? (body.creator_role ?? user.role) : user.role,
    accessed: isAdmin(user) ? (body.accessed ?? 0) : 0,
    expires: body.expires || null,
    pwd: body.pwd || "",
    max_accessed: body.max_accessed ?? 0,
    disabled: body.disabled ?? false,
    order_by: body.order_by || "",
    order_direction: body.order_direction || "",
    extract_folder: body.extract_folder || "",
    files,
    remark: body.remark || "",
    readme: body.readme || "",
    header: body.header || "",
  }

  if (!db.shares) db.shares = []
  db.shares.push(newShare)
  await saveDb(db, c.env)
  return c.json({
    code: 200,
    message: "success",
    data: present(newShare, user),
  })
})

/** Generate a random 16-char share id using Web Crypto (Workers-compatible) */
export function generateShareId(): string {
  const uuid = crypto.randomUUID().replace(/-/g, "")
  return uuid.slice(0, 16)
}

// Update an existing share
shareRouter.on("POST", ["/update", "/mine/update"], async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const db = await getDb(c.env)

  if (!body.id) {
    return c.json({ code: 400, message: "share id is required", data: null })
  }

  const owner = c.get("owner")
  const idx = (db.shares || []).findIndex(
    (s: any) => s.id === body.id && ownedBy(s, owner),
  )
  if (idx === -1) {
    return c.json({ code: 404, message: "share not found", data: null })
  }

  // Support renaming via new_id (must not collide with another share)
  const newId =
    body.new_id && String(body.new_id).trim() !== ""
      ? String(body.new_id).trim()
      : body.id
  if (newId !== body.id) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(newId)) {
      return c.json({ code: 400, message: "Invalid share id", data: null })
    }
    const collision = (db.shares || []).some(
      (s: any) => s.id === newId && s.id !== body.id,
    )
    if (collision) {
      return c.json({
        code: 400,
        message: "share id already exists",
        data: null,
      })
    }
  }

  if (
    owner &&
    body.files === undefined &&
    !present(db.shares[idx], owner).files?.length
  ) {
    return c.json({
      code: 403,
      message: "Select files within your current root",
      data: null,
    })
  }
  if (owner && body.files !== undefined) {
    try {
      body.files = await resolveFiles(body.files, owner, c.env)
    } catch (err: any) {
      return c.json({
        code: 400,
        message: err.message || "Invalid path",
        data: null,
      })
    }
  }
  db.shares[idx] = {
    ...db.shares[idx],
    id: newId,
    new_id: newId,
    expires: body.expires !== undefined ? body.expires : db.shares[idx].expires,
    pwd: body.pwd !== undefined ? body.pwd : db.shares[idx].pwd,
    max_accessed:
      body.max_accessed !== undefined
        ? body.max_accessed
        : db.shares[idx].max_accessed,
    disabled:
      body.disabled !== undefined ? body.disabled : db.shares[idx].disabled,
    order_by:
      body.order_by !== undefined ? body.order_by : db.shares[idx].order_by,
    order_direction:
      body.order_direction !== undefined
        ? body.order_direction
        : db.shares[idx].order_direction,
    extract_folder:
      body.extract_folder !== undefined
        ? body.extract_folder
        : db.shares[idx].extract_folder,
    files: body.files !== undefined ? body.files : db.shares[idx].files,
    remark: body.remark !== undefined ? body.remark : db.shares[idx].remark,
    readme: body.readme !== undefined ? body.readme : db.shares[idx].readme,
    header: body.header !== undefined ? body.header : db.shares[idx].header,
  }
  await saveDb(db, c.env)
  return c.json({ code: 200, message: "success", data: null })
})

for (const action of ["delete", "enable", "disable"]) {
  shareRouter.on("POST", ["/" + action, "/mine/" + action], async (c) => {
    const id = c.req.query("id")
    const db = await getDb(c.env)
    const owner = c.get("owner")
    const share = db.shares.find((s: any) => s.id === id && ownedBy(s, owner))
    if (!share)
      return c.json({ code: 404, message: "share not found", data: null })
    if (owner && action === "enable" && !present(share, owner).files?.length) {
      return c.json({
        code: 403,
        message: "Select files within your current root",
        data: null,
      })
    }
    if (action === "delete")
      db.shares = db.shares.filter((s: any) => s !== share)
    else share.disabled = action === "disable"
    await saveDb(db, c.env)
    return c.json({ code: 200, message: "success", data: null })
  })
}
