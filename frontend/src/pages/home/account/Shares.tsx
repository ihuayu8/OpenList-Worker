import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import {
  FiCopy,
  FiEye,
  FiEdit2,
  FiLink,
  FiLock,
  FiPause,
  FiPlay,
  FiPlus,
  FiSearch,
  FiShare2,
  FiTrash2,
} from "solid-icons/fi"
import { useT, useUtil } from "~/hooks"
import { userCan } from "~/store"
import type { ShareInfo } from "~/types"
import { notify, pathBase, r } from "~/utils"
import { ShareEditor, shareLink, shareSummary } from "../toolbar/Share"
import { label } from "../library"
import { AccountPage, word } from "./common"

function status(s: ShareInfo) {
  if (s.disabled) return "disabled"
  if (
    !s.files.length ||
    (s.max_accessed > 0 && s.accessed >= s.max_accessed) ||
    (s.expires && new Date(s.expires) < new Date())
  )
    return "invalid"
  return "work"
}

export default function MyShares() {
  const t = useT()
  const { copy } = useUtil()
  const [data, setData] = createSignal<ShareInfo[]>([])
  const [query, setQuery] = createSignal("")
  const [filter, setFilter] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [editing, setEditing] = createSignal<ShareInfo | "new">()
  const load = async () => {
    setLoading(true)
    setError("")
    try {
      if (!userCan("share")) return setError(t("shares.no_permission_tip"))
      const resp: any = await r.get("/share/mine/list")
      if (resp.code !== 200) return setError(resp.message)
      setData([...resp.data.content].reverse())
    } finally {
      setLoading(false)
    }
  }
  onMount(load)
  const update = async (
    s: ShareInfo,
    action: "enable" | "disable" | "delete",
  ) => {
    if (busy()) return
    if (
      action === "delete" &&
      !confirm(t("global.delete_confirm", { name: s.remark || s.id }))
    )
      return
    setBusy(true)
    try {
      const resp: any = await r.post(
        "/share/mine/" + action + "?id=" + encodeURIComponent(s.id),
        {},
      )
      if (resp.code !== 200) return notify.error(resp.message)
      setData((items) =>
        action === "delete"
          ? items.filter((v) => v !== s)
          : items.map((v) =>
              v === s ? { ...v, disabled: action === "disable" } : v,
            ),
      )
      if (action === "delete") notify.success(t("global.delete_success"))
    } finally {
      setBusy(false)
    }
  }
  const visible = createMemo(() => {
    const q = query().trim().toLowerCase()
    return data().filter(
      (s) =>
        (!filter() || status(s) === filter()) &&
        (!q ||
          [s.id, s.remark, ...s.files].some((v) =>
            v?.toLowerCase().includes(q),
          )),
    )
  })
  const all = () => word("全部", "All", "全部")
  const title = (s: ShareInfo) =>
    (s.files[0] ? pathBase(s.files[0]) || "/" : s.id) +
    (s.files.length > 1
      ? t("shares.files_etc", { more: s.files.length - 1 })
      : "")
  const actionName = (s: ShareInfo) =>
    t("global." + (s.disabled ? "enable" : "disable"))
  return (
    <>
      <AccountPage
        name="shares"
        loading={loading()}
        error={error()}
        refresh={load}
        description={word(
          "管理你创建的分享链接和访问权限。",
          "Manage links you created and who can access them.",
          "管理你建立的分享連結和存取權限。",
        )}
        actions={
          <Show when={userCan("share")}>
            <button class="ol-button primary" onClick={() => setEditing("new")}>
              <FiPlus />
              {word("新建分享", "New share", "新增分享")}
            </button>
          </Show>
        }
      >
        <div class="ol-share-filter">
          <div class="ol-inline" role="group" aria-label={t("shares.status")}>
            <For each={["", "work", "invalid", "disabled"]}>
              {(key) => (
                <button
                  aria-pressed={filter() === key}
                  onClick={() => setFilter(key)}
                >
                  {key ? t("shares.status_list." + key) : all()}
                  <span>
                    {data().filter((v) => !key || status(v) === key).length}
                  </span>
                </button>
              )}
            </For>
          </div>
          <label class="ol-field ol-inline">
            <FiSearch />
            <input
              type="search"
              placeholder={word(
                "搜索路径、备注或 ID",
                "Search paths, notes or ID",
                "搜尋路徑、備註或 ID",
              )}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
          </label>
        </div>
        <Show
          when={visible().length}
          fallback={
            <div class="ol-empty-state">
              <FiShare2 />
              <h2>
                {data().length
                  ? word(
                      "没有匹配的分享",
                      "No matching shares",
                      "沒有符合的分享",
                    )
                  : word("还没有分享", "No shares yet", "還沒有分享")}
              </h2>
              <Show when={!data().length}>
                <p>
                  {word(
                    "在文件列表中选择文件或文件夹，即可创建分享。",
                    "Select files or folders in All files to share them.",
                    "在檔案列表中選取檔案或資料夾，即可建立分享。",
                  )}
                </p>
              </Show>
            </div>
          }
        >
          <div class="ol-share-list">
            <div class="ol-share-line ol-share-head">
              <span>{t("shares.files")}</span>
              <span>{t("shares.status")}</span>
              <span>{t("shares.accessed")}</span>
              <span>{t("shares.expires")}</span>
              <span>{label("actions")}</span>
            </div>
            <For each={visible()}>
              {(s) => (
                <article class="ol-share-line">
                  <div class="ol-inline ol-share-file">
                    <span class="ol-badge-icon">
                      <FiLink />
                    </span>
                    <div>
                      <a
                        href={shareLink(s.id)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={s.files.join("\n")}
                      >
                        {title(s)}
                      </a>
                      <small title={s.remark}>
                        {s.pwd && <FiLock />}
                        {s.id}
                        {s.remark && " · " + s.remark}
                      </small>
                    </div>
                  </div>
                  <span class="ol-status" data-status={status(s)}>
                    {t("shares.status_list." + status(s))}
                  </span>
                  <span class="ol-views-count" title={t("shares.accessed")}>
                    <FiEye />
                    {s.accessed || 0}
                    {s.max_accessed > 0 ? " / " + s.max_accessed : ""}
                  </span>
                  <span
                    class="ol-share-expiry"
                    title={
                      s.expires ? new Date(s.expires).toLocaleString() : ""
                    }
                  >
                    {s.expires
                      ? new Date(s.expires).toLocaleDateString()
                      : word("永久有效", "Never expires", "永久有效")}
                  </span>
                  <div class="ol-inline ol-share-actions">
                    <button
                      class="ol-icon"
                      title={t("shares.copy_msg")}
                      aria-label={t("shares.copy_msg")}
                      onClick={() => copy(shareSummary(s))}
                    >
                      <FiCopy />
                    </button>
                    <button
                      class="ol-icon"
                      title={t("global.edit")}
                      aria-label={t("global.edit")}
                      onClick={() => setEditing(s)}
                    >
                      <FiEdit2 />
                    </button>
                    <button
                      class="ol-icon"
                      disabled={busy()}
                      title={actionName(s)}
                      aria-label={actionName(s)}
                      onClick={() =>
                        update(s, s.disabled ? "enable" : "disable")
                      }
                    >
                      {s.disabled ? <FiPlay /> : <FiPause />}
                    </button>
                    <button
                      class="ol-icon ol-danger"
                      disabled={busy()}
                      title={t("global.delete")}
                      aria-label={t("global.delete")}
                      onClick={() => update(s, "delete")}
                    >
                      <FiTrash2 />
                    </button>
                  </div>
                </article>
              )}
            </For>
          </div>
        </Show>
      </AccountPage>
      <Show when={editing()} keyed>
        {(v) => (
          <ShareEditor
            share={v === "new" ? undefined : v}
            close={() => setEditing(undefined)}
            saved={() => {
              setQuery("")
              setFilter("")
              load()
            }}
          />
        )}
      </Show>
    </>
  )
}
