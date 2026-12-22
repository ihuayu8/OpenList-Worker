import {
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  ModalCloseButton,
} from "@hope-ui/solid"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { FiCopy, FiRefreshCw } from "solid-icons/fi"
import { MultiPathInput } from "~/components"
import { useRouter, useT, useUtil } from "~/hooks"
import { getSetting, selectedObjs } from "~/store"
import type { ShareInfo } from "~/types"
import {
  bus,
  getExpireDate,
  joinBase,
  makeTemplateData,
  matchTemplate,
  notify,
  pathJoin,
  r,
  randomPwd,
} from "~/utils"
import { word } from "../account/common"

export const shareLink = (id: string) =>
  location.origin + joinBase("/@s/" + encodeURIComponent(id))
export function shareSummary(share: ShareInfo) {
  const template = getSetting("share_summary_content")
  if (!template)
    return shareLink(share.id) + (share.pwd ? "  " + share.pwd : "")
  return matchTemplate(
    template,
    makeTemplateData(share, { site_title: getSetting("site_title") }),
  )
}

// The file selection and My shares use the same form and user-relative paths.
export function ShareEditor(props: {
  share?: ShareInfo
  files?: string[]
  close: () => void
  saved?: () => void
}) {
  const t = useT()
  const { copy } = useUtil()
  const source = props.share
  const [form, setForm] = createStore({
    id: source?.id ?? "",
    paths: (source?.files ?? props.files ?? []).join("\n"),
    pwd: source?.pwd ?? "",
    expires: source?.expires
      ? new Date(source.expires).toLocaleString("sv-SE")
      : "",
    max_accessed: source?.max_accessed ?? 0,
    remark: source?.remark ?? "",
    order_by: source?.order_by ?? "",
    order_direction: source?.order_direction ?? "",
    extract_folder: source?.extract_folder ?? "",
    header: source?.header ?? "",
    readme: source?.readme ?? "",
  })
  const [busy, setBusy] = createSignal(false)
  const [result, setResult] = createSignal("")
  const files = () => form.paths.split("\n").filter((p) => p.trim())
  const expires = () => (form.expires ? getExpireDate(form.expires) : null)
  const valid = () =>
    files().length &&
    (!form.expires || !Number.isNaN(expires()?.getTime())) &&
    (form.id === "" ? !source : /^[a-zA-Z0-9_-]{1,64}$/.test(form.id)) &&
    Number.isInteger(form.max_accessed) &&
    form.max_accessed >= 0
  const save = async () => {
    if (!valid() || busy()) return
    setBusy(true)
    try {
      const { paths, ...values } = form
      const resp: any = await r.post(
        source ? "/share/mine/update" : "/share/create",
        {
          ...values,
          files: files(),
          expires: expires()?.toISOString() ?? null,
          ...(source ? { id: source.id, new_id: form.id } : {}),
        },
      )
      if (resp.code !== 200) return notify.error(resp.message)
      props.saved?.()
      if (source) {
        notify.success(t("global.save_success"))
        props.close()
      } else setResult(shareSummary(resp.data))
    } finally {
      setBusy(false)
    }
  }
  const sortOptions = {
    order_by: ["name", "size", "modified"],
    order_direction: ["ASC", "DESC"],
    extract_folder: ["front", "back"],
  }
  return (
    <Modal
      opened
      onClose={() => !busy() && props.close()}
      size="2xl"
      blockScrollOnMount={false}
    >
      <ModalOverlay />
      <ModalContent>
        <ModalHeader>
          {source
            ? t("global.edit")
            : word("新建分享", "New share", "新增分享")}
        </ModalHeader>
        <ModalCloseButton />
        <ModalBody>
          <div class="ol-space ol-editor">
            <Show
              when={!result()}
              fallback={
                <textarea class="ol-field" readOnly value={result()} rows={4} />
              }
            >
              <div class="ol-form-grid">
                <div class="ol-span">
                  <label for="ol-paths">{t("shares.files")}</label>
                  <MultiPathInput
                    id="ol-paths"
                    valid={!!files().length}
                    value={form.paths}
                    onChange={(v) => setForm("paths", v)}
                  />
                </div>
                <label>
                  {t("shares.id")}
                  <input
                    class="ol-field"
                    placeholder={t("shares.id_placeholder")}
                    maxLength={64}
                    value={form.id}
                    onInput={(e) => setForm("id", e.currentTarget.value)}
                  />
                </label>
                <div>
                  <label for="ol-pwd">{t("shares.pwd")}</label>
                  <div class="ol-inline">
                    <input
                      class="ol-field"
                      id="ol-pwd"
                      value={form.pwd}
                      autocomplete="off"
                      onInput={(e) => setForm("pwd", e.currentTarget.value)}
                    />
                    <button
                      class="ol-icon"
                      aria-label={word(
                        "随机分享码",
                        "Generate code",
                        "隨機分享碼",
                      )}
                      onClick={() => setForm("pwd", randomPwd())}
                    >
                      <FiRefreshCw />
                    </button>
                  </div>
                </div>
                <label>
                  {t("shares.expires")}
                  <input
                    class="ol-field"
                    placeholder="YYYY-MM-DD HH:mm:ss / +1w"
                    aria-invalid={
                      !!form.expires && Number.isNaN(expires()?.getTime())
                    }
                    value={form.expires}
                    onInput={(e) => setForm("expires", e.currentTarget.value)}
                  />
                </label>
                <label>
                  {t("shares.max_accessed")}
                  <input
                    class="ol-field"
                    type="number"
                    min={0}
                    value={form.max_accessed}
                    onInput={(e) =>
                      setForm("max_accessed", Number(e.currentTarget.value))
                    }
                  />
                </label>
                <label class="ol-span">
                  {t("shares.remark")}
                  <textarea
                    class="ol-field"
                    rows={2}
                    value={form.remark}
                    onInput={(e) => setForm("remark", e.currentTarget.value)}
                  />
                </label>
              </div>
              <details>
                <summary>
                  {word("排序与说明", "Sorting and descriptions", "排序與說明")}
                </summary>
                <div class="ol-form-grid">
                  <For
                    each={
                      Object.keys(sortOptions) as (keyof typeof sortOptions)[]
                    }
                  >
                    {(k) => (
                      <label>
                        {t("shares." + k)}
                        <select
                          class="ol-field"
                          onChange={(e) => setForm(k, e.currentTarget.value)}
                        >
                          <option value="">—</option>
                          <For each={sortOptions[k]}>
                            {(opt) => (
                              <option value={opt} selected={form[k] === opt}>
                                {t("shares." + k + "s." + opt.toLowerCase())}
                              </option>
                            )}
                          </For>
                        </select>
                      </label>
                    )}
                  </For>
                  <For each={["header", "readme"] as const}>
                    {(k) => (
                      <label class="ol-span">
                        {t("shares." + k)}
                        <textarea
                          class="ol-field"
                          value={form[k]}
                          onInput={(e) => setForm(k, e.currentTarget.value)}
                        />
                      </label>
                    )}
                  </For>
                </div>
              </details>
            </Show>
          </div>
        </ModalBody>
        <ModalFooter>
          <div class="ol-space ol-editor ol-inline">
            <button class="ol-button" disabled={busy()} onClick={props.close}>
              {result() ? t("global.confirm") : t("global.cancel")}
            </button>
            <Show
              when={!result()}
              fallback={
                <button
                  class="ol-button primary"
                  onClick={() => copy(result())}
                >
                  <FiCopy />
                  {t("shares.copy_msg")}
                </button>
              }
            >
              <button
                class="ol-button primary"
                disabled={!valid() || busy()}
                onClick={save}
              >
                {t("global.save")}
              </button>
            </Show>
          </div>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}

export function Share() {
  const { pathname } = useRouter()
  const [paths, setPaths] = createSignal<string[]>()
  const handler = (name: string) => {
    if (name === "share")
      setPaths(selectedObjs().map((o) => pathJoin(pathname(), o.name)))
  }
  bus.on("tool", handler)
  onCleanup(() => bus.off("tool", handler))
  return (
    <Show when={paths()} keyed>
      {(files) => (
        <ShareEditor files={files} close={() => setPaths(undefined)} />
      )}
    </Show>
  )
}
