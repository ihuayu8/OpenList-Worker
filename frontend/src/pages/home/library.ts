import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  on,
} from "solid-js"
import { currentLang } from "~/app/i18n"
import { useRouter, useUtil } from "~/hooks"
import { me, objStore, State, getSetting } from "~/store"
import { base_path, pathJoin } from "~/utils"

const labels = {
  files: ["全部文件", "All files", "全部檔案"],
  visits: ["最近访问", "Recently opened", "最近瀏覽"],
  stars: ["我的收藏", "Favorites", "我的收藏"],
  s3: ["S3 对象存储", "S3 storage", "S3 物件儲存"],
  shares: ["我的分享", "My shares", "我的分享"],
  quick: ["快捷访问", "Quick access", "快速存取"],
  search: ["搜索文件或文件夹", "Search files and folders", "搜尋檔案或資料夾"],
  pageSearch: ["搜索当前页", "Search this page", "搜尋目前頁面"],
  new: ["新建", "New", "新增"],
  nav: ["切换侧栏", "Toggle sidebar", "切換側欄"],
  close: ["关闭", "Close", "關閉"],
  folder: ["个文件夹", "folder", "個資料夾"],
  item: ["个文件", "file", "個檔案"],
  folders: ["个文件夹", "folders", "個資料夾"],
  items: ["个文件", "files", "個檔案"],
  tree: ["目录树", "Folder tree", "目錄樹"],
  star: ["收藏", "Add to favorites", "加入收藏"],
  unstar: ["取消收藏", "Remove from favorites", "移除收藏"],
  empty: ["文件夹是空的", "This folder is empty", "資料夾是空的"],
  clear: ["清空记录", "Clear history", "清除紀錄"],
  noStars: [
    "点击文件旁的星标，即可在这里快速访问。",
    "Star a file or folder to see it here.",
    "點選檔案旁的星號，即可在這裡快速存取。",
  ],
  noVisits: [
    "本次浏览还没有访问记录。",
    "No recent items in this tab yet.",
    "這個分頁尚無瀏覽紀錄。",
  ],
  stored: [
    "仅保存在当前浏览器",
    "Saved in this browser only",
    "僅儲存在此瀏覽器",
  ],
  logout: ["退出登录", "Sign out", "登出"],
  manage: ["管理后台", "Management", "管理後台"],
  account: ["账号", "Account", "帳號"],
  page: ["当前页", "This page", "目前頁面"],
  actions: ["操作", "Actions", "操作"],
  library: ["文件管理", "Library", "檔案管理"],
  fill: [
    "打开文件夹后可在这里快速返回",
    "Open folders to add shortcuts here",
    "開啟資料夾後可在此快速返回",
  ],
}
export const label = (key: keyof typeof labels) =>
  labels[key][currentLang() === "zh-CN" ? 0 : currentLang() === "zh-TW" ? 2 : 1]

export const inFolder = () =>
  !objStore.err &&
  (objStore.state === State.Folder || objStore.state === State.FetchingMore)
// Pending folder requests must not briefly use the narrower preview layout.
export const folderLayout = () =>
  inFolder() ||
  (!objStore.err &&
    [State.Initial, State.FetchingObj, State.FetchingObjs].includes(
      objStore.state,
    ))
export const pageSearch = () => getSetting("search_index") === "none"

// Store paths only. Neither signed URLs nor share paths, queries or access
// passwords belong in the user's shortcuts. History is per browser tab.
export interface Entry {
  path: string
  directory: boolean
}
const scope = () =>
  JSON.stringify([base_path, me().id, me().username, me().base_path])
function entries(name: string, storage: Storage) {
  const [snapshot, update] = createSignal<{ key: string; items: Entry[] }>()
  const key = () => "ol:" + name + ":" + scope()
  const read = createMemo(() => {
    const id = key()
    const cached = snapshot()
    if (cached?.key === id) return cached.items
    try {
      const values: unknown = JSON.parse(storage.getItem(id) || "[]")
      if (Array.isArray(values))
        return values.filter(
          (v): v is Entry =>
            typeof v?.path === "string" &&
            /^\/(?![\/@])/.test(v.path) &&
            typeof v.directory === "boolean",
        )
    } catch {
      /* storage disabled or corrupted */
    }
    return [] as Entry[]
  })
  const write = (items: Entry[]) => {
    update({ key: key(), items })
    try {
      storage.setItem(key(), JSON.stringify(items))
    } catch {
      /* in memory */
    }
  }
  return { read, write }
}
const { stars, visits, paths } = createRoot(() => {
  const stars = entries("stars", localStorage)
  const visits = entries("visits", sessionStorage)
  const paths = createMemo(() => new Set(stars.read().map((item) => item.path)))
  return { stars, visits, paths }
})
export const starred = stars.read
export const recent = visits.read
export const clearVisits = () => visits.write([])

export const isStar = (path: string) => paths().has(path)
export function toggleStar(path: string, directory: boolean) {
  if (path === "/" || path.startsWith("/@s/")) return
  stars.write(
    isStar(path)
      ? starred().filter((item) => item.path !== path)
      : [{ path, directory }, ...starred()],
  )
}

export function useShortcuts() {
  const { pathname, isShare, searchParams } = useRouter()
  const { isHide, isHidePath } = useUtil()
  const [roots, setRoots] = createSignal<string[]>([])
  createEffect(
    on(
      () => objStore.state,
      (state) => {
        if (
          isShare() ||
          objStore.err ||
          (state !== State.Folder && state !== State.File)
        )
          return
        const path = pathname()
        if (path !== "/") {
          visits.write(
            [
              { path, directory: state === State.Folder },
              ...recent().filter((v) => v.path !== path),
            ].slice(0, 40),
          )
        }
      },
    ),
  )
  createEffect(() => {
    if (!searchParams.ol_panel && pathname() === "/" && inFolder()) {
      setRoots(
        objStore.objs
          .filter((o) => o.is_dir && !isHide(o))
          .slice(0, 5)
          .map((o) => pathJoin("/", o.name)),
      )
    }
  })
  return createMemo(() => {
    const favorites = starred()
      .filter((v) => v.directory)
      .map((v) => v.path)
    const folders = recent()
      .filter((v) => v.directory)
      .map((v) => v.path)
    return Array.from(new Set([...favorites, ...roots(), ...folders]))
      .filter((path) => !isHidePath(path))
      .slice(0, 5)
  })
}
