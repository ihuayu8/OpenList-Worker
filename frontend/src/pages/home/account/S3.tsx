import { createSignal, Index, onMount, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import {
  FiArrowRight,
  FiCheck,
  FiCopy,
  FiDatabase,
  FiEye,
  FiEyeOff,
  FiKey,
  FiPlus,
  FiRefreshCw,
  FiServer,
  FiTrash2,
} from "solid-icons/fi"
import { BucketPath } from "./BucketPath"
import { useT, useUtil } from "~/hooks"
import { me } from "~/store"
import { UserMethods, type SettingItem } from "~/types"
import { api, notify, r } from "~/utils"
import { AccountPage, word } from "./common"

type Bucket = { name: string; path: string }
type Config = {
  enabled: boolean
  region: string
  redirect: boolean
  accessKeyId: string
  secretAccessKey: string
  buckets: Bucket[]
  allowed: string[]
  gatewayEnabled: boolean
}
const endpoint = new URL(api + "/s3", location.origin).href
const defaults: Config = {
  enabled: false,
  region: "us-east-1",
  redirect: false,
  accessKeyId: "",
  secretAccessKey: "",
  buckets: [],
  allowed: ["/"],
  gatewayEnabled: true,
}

function parseSettings(settings: SettingItem[]): Config {
  const get = (key: string) =>
    settings.find((i) => i.key === "s3_" + key)?.value || ""
  const buckets = JSON.parse(get("buckets") || "[]")
  if (!Array.isArray(buckets))
    throw new Error("Invalid S3 bucket configuration")
  return {
    ...defaults,
    enabled: !["false", "off", "0"].includes(get("enable")),
    redirect: ["true", "1"].includes(get("redirect")),
    region: get("region"),
    accessKeyId: get("access_key_id"),
    secretAccessKey: get("secret_access_key"),
    buckets,
  }
}

function toSettings(cfg: Config) {
  const values = {
    s3_enable: String(cfg.enabled),
    s3_redirect: String(cfg.redirect),
    s3_region: cfg.region.trim(),
    s3_access_key_id: cfg.accessKeyId.trim(),
    s3_secret_access_key: cfg.secretAccessKey.trim(),
    s3_buckets: JSON.stringify(cfg.buckets),
  }
  return Object.entries(values).map(([key, value]) => ({
    key,
    value,
    group: 9,
    flag: 1,
  }))
}

function randomKey(n: number) {
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("")
}

export default function S3() {
  const t = useT()
  const { copy } = useUtil()
  const admin = UserMethods.is_admin(me())
  const [form, setForm] = createStore<Config>({ ...defaults })
  const [loading, setLoading] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [reveal, setReveal] = createSignal(false)
  const [dirty, setDirty] = createSignal(false)
  const [issued, setIssued] = createSignal(false)
  const personal = "/account/s3"
  const init = (cfg: Partial<Config>) => {
    const next = { ...defaults, ...cfg }
    if (!admin && !next.accessKeyId && next.allowed.length)
      next.buckets = [{ name: "files", path: next.allowed[0] }]
    setForm(reconcile(next))
    setReveal(false)
    setIssued(!admin && !!next.secretAccessKey)
    setDirty(false)
  }
  const load = async () => {
    if (busy() || (dirty() && !confirm(t("global.unsaved_changes_confirm"))))
      return
    setLoading(true)
    setError("")
    try {
      const resp: any = await r.get(
        admin ? "/admin/setting/list?group=9" : personal,
      )
      if (resp.code !== 200) return setError(resp.message)
      init(admin ? parseSettings(resp.data) : resp.data)
    } catch (e) {
      setError(String(e))
    } finally {
      setLoading(false)
    }
  }
  onMount(load)
  const badMapping = () =>
    word(
      "请检查桶名、重复项和目录范围。",
      "Check bucket names, duplicates and allowed paths.",
      "請檢查儲存桶名稱、重複項和目錄範圍。",
    )
  const save = async (action: "save" | "rotate" | "revoke" = "save") => {
    if (busy() || loading()) return
    const revoke = action === "revoke"
    const first = !admin && !form.accessKeyId
    const buckets = form.buckets.map((b) => ({
      name: b.name.trim(),
      path: b.path.trim(),
    }))
    if (!revoke) {
      const names = new Set(buckets.map((b) => b.name))
      if (
        names.size !== buckets.length ||
        buckets.some(
          ({ name, path }) =>
            !name ||
            /[\\/]/.test(name) ||
            !path.startsWith("/") ||
            path.split("/").includes(".."),
        ) ||
        (!admin && (first || form.enabled) && !buckets.length)
      )
        return notify.error(badMapping())
    }
    if (
      action === "rotate" &&
      !confirm(
        word(
          "保存当前设置并轮换密钥？原密钥将立即失效。",
          "Save and rotate keys? The old key will stop working immediately.",
          "儲存設定並輪換金鑰？原金鑰將立即失效。",
        ),
      )
    )
      return
    if (
      revoke &&
      !confirm(
        word(
          "撤销密钥并删除个人映射？",
          "Revoke the key and remove your mappings?",
          "撤銷金鑰並刪除個人映射？",
        ),
      )
    )
      return
    setBusy(true)
    try {
      const resp: any = admin
        ? await r.post("/admin/setting/save", toSettings({ ...form, buckets }))
        : await r.post(personal, {
            enabled: first || form.enabled,
            buckets,
            rotate: action === "rotate",
            revoke,
          })
      if (resp.code !== 200)
        return notify.error(
          resp.message?.includes("bucket mapping")
            ? badMapping()
            : resp.message,
        )
      if (admin)
        init({
          ...form,
          buckets,
          accessKeyId: form.accessKeyId.trim(),
          secretAccessKey: form.secretAccessKey.trim(),
          region: form.region.trim(),
        })
      else init(resp.data)
      notify.success(t("global.save_success"))
    } finally {
      setBusy(false)
    }
  }
  const generate = () => {
    setForm({
      accessKeyId: randomKey(10).toUpperCase(),
      secretAccessKey: randomKey(20),
    })
    setReveal(false)
    setDirty(true)
  }
  const copyButton = (value: string) => (
    <button
      class="ol-icon"
      aria-label={t("global.copy")}
      title={t("global.copy")}
      disabled={!value}
      onClick={() => copy(value)}
    >
      <FiCopy />
    </button>
  )
  const toggle = (key: "enabled" | "redirect", title: string) => (
    <label class="ol-toggle">
      {title}
      <input
        type="checkbox"
        role="switch"
        checked={form[key]}
        onChange={(e) => {
          setForm(key, e.currentTarget.checked)
          setDirty(true)
        }}
      />
    </label>
  )
  const create = () => !admin && !form.accessKeyId
  const add = () => {
    setForm("buckets", (b) => [
      ...b,
      { name: "", path: form.allowed[0] || "/" },
    ])
    setDirty(true)
  }
  return (
    <AccountPage
      name="s3"
      loading={loading()}
      error={error()}
      refresh={load}
      description={
        admin
          ? word(
              "管理全站 S3 网关、访问密钥和存储桶。",
              "Manage the site gateway, access keys and buckets.",
              "管理全站 S3 閘道、存取金鑰和儲存桶。",
            )
          : word(
              "使用个人密钥连接 S3 客户端，读写权限与当前账号一致。",
              "Use your own key with your account’s file permissions.",
              "使用個人金鑰連接 S3 用戶端，讀寫權限與目前帳號一致。",
            )
      }
      actions={
        <button
          class="ol-button primary"
          disabled={
            loading() ||
            busy() ||
            !!error() ||
            (create() && !form.allowed.length)
          }
          onClick={() => save()}
        >
          {create() ? <FiKey /> : <FiCheck />}
          {create()
            ? word("生成并启用", "Create & enable", "產生並啟用")
            : t("global.save")}
        </button>
      }
    >
      <Show when={!form.gatewayEnabled}>
        <p class="ol-notice">
          {word(
            "管理员已关闭全站 S3 网关，个人密钥暂时无法使用。",
            "The site gateway is off. Personal keys are currently inactive.",
            "管理員已關閉全站 S3 閘道，個人金鑰暫時無法使用。",
          )}
        </p>
      </Show>
      <div class="ol-settings" inert={busy()} onInput={() => setDirty(true)}>
        <section class="ol-section">
          <div class="ol-section-title">
            <FiServer />
            <h2>{word("连接设置", "Connection", "連線設定")}</h2>
            <Show when={!create()}>
              {toggle(
                "enabled",
                admin
                  ? word("启用网关", "Enable gateway", "啟用閘道")
                  : word("启用密钥", "Enable key", "啟用金鑰"),
              )}
            </Show>
          </div>
          <div class="ol-form-grid ol-connect">
            <div>
              <label for="ol-endpoint">Endpoint</label>
              <div class="ol-field ol-inline">
                <input id="ol-endpoint" readonly value={endpoint} />
                {copyButton(endpoint)}
              </div>
            </div>
            <label>
              {word("区域", "Region", "區域")}
              <input
                class="ol-field"
                placeholder="us-east-1"
                readOnly={!admin}
                value={form.region}
                onInput={(e) => setForm("region", e.currentTarget.value)}
              />
            </label>
          </div>
          <Show when={admin}>
            <div class="ol-redirect">
              {toggle(
                "redirect",
                word(
                  "下载时重定向至源站",
                  "Redirect downloads to origin",
                  "下載時重新導向至來源站",
                ),
              )}
            </div>
          </Show>
        </section>

        <section class="ol-section">
          <div class="ol-section-title">
            <FiKey />
            <h2>{word("访问密钥", "Access keys", "存取金鑰")}</h2>
            <Show when={admin}>
              <button class="ol-button" onClick={generate}>
                <FiRefreshCw />
                {word("生成密钥", "Generate keys", "產生金鑰")}
              </button>
            </Show>
            <Show when={!admin && !create()}>
              <button class="ol-button" onClick={() => save("rotate")}>
                <FiRefreshCw />
                {word("轮换密钥", "Rotate keys", "輪換金鑰")}
              </button>
              <button
                class="ol-icon ol-danger"
                aria-label={word("撤销密钥", "Revoke key", "撤銷金鑰")}
                title={word("撤销密钥", "Revoke key", "撤銷金鑰")}
                onClick={() => save("revoke")}
              >
                <FiTrash2 />
              </button>
            </Show>
          </div>
          <Show when={create() || issued()}>
            <p class="ol-notice">
              {word(
                "Secret Key 仅在生成或轮换后显示一次，请及时复制并妥善保存。",
                "The secret is shown only when created or rotated. Copy and store it securely.",
                "Secret Key 僅在產生或輪換後顯示一次，請及時複製並妥善儲存。",
              )}
            </p>
          </Show>
          <Show when={!create()}>
            <div class="ol-form-grid">
              <div>
                <label for="ol-ak">Access Key ID</label>
                <div class="ol-field ol-inline">
                  <input
                    id="ol-ak"
                    autocomplete="off"
                    readonly={!admin}
                    value={form.accessKeyId}
                    onInput={(e) =>
                      setForm("accessKeyId", e.currentTarget.value)
                    }
                  />
                  {copyButton(form.accessKeyId)}
                </div>
              </div>
              <div>
                <label for="ol-sk">Secret Access Key</label>
                <div class="ol-field ol-inline">
                  <input
                    id="ol-sk"
                    type={reveal() ? "text" : "password"}
                    autocomplete="new-password"
                    readonly={!admin}
                    placeholder={
                      admin
                        ? ""
                        : word(
                            "已保存，轮换可获取新密钥",
                            "Saved. Rotate to get a new secret.",
                            "已儲存，輪換可取得新金鑰",
                          )
                    }
                    value={form.secretAccessKey}
                    onInput={(e) =>
                      setForm("secretAccessKey", e.currentTarget.value)
                    }
                  />
                  <Show when={admin || issued()}>
                    <button
                      class="ol-icon"
                      aria-label={word(
                        "显示或隐藏密钥",
                        "Show or hide secret",
                        "顯示或隱藏金鑰",
                      )}
                      aria-pressed={reveal()}
                      onClick={() => setReveal(!reveal())}
                    >
                      {reveal() ? <FiEyeOff /> : <FiEye />}
                    </button>
                    {copyButton(form.secretAccessKey)}
                  </Show>
                </div>
              </div>
            </div>
          </Show>
          <Show when={admin}>
            <p>
              {word(
                "全站密钥具有管理员权限。留空时使用服务器环境变量，修改后请保存。",
                "Site keys have admin privileges. Empty fields fall back to server variables. Save to apply changes.",
                "全站金鑰具有管理員權限。留空時使用伺服器環境變數，修改後請儲存。",
              )}
            </p>
          </Show>
        </section>

        <section class="ol-section ol-buckets">
          <div class="ol-section-title">
            <FiDatabase />
            <h2>{word("存储桶映射", "Bucket mappings", "儲存桶對應")}</h2>
            <button
              class="ol-button"
              onClick={add}
              disabled={!form.allowed.length}
            >
              <FiPlus />
              {word("添加映射", "Add mapping", "新增對應")}
            </button>
          </div>
          <p>
            {admin
              ? word(
                  "留空时优先使用服务器配置，否则将根目录下的一级文件夹作为存储桶。",
                  "Without mappings the gateway uses server settings or top-level folders.",
                  "留空時優先使用伺服器設定，否則使用根目錄下的第一層資料夾。",
                )
              : word(
                  "桶名为 3–63 位小写字母、数字、点或短横线。可映射目录",
                  "Use 3–63 lowercase letters, numbers, dots or hyphens. Allowed paths",
                  "桶名為 3–63 位小寫字母、數字、點或短橫線。可對應目錄",
                ) +
                "  " +
                (form.allowed.join(" · ") || word("暂无", "None", "暫無"))}
          </p>
          <Index each={form.buckets}>
            {(bucket, i) => (
              <div class="ol-bucket-row">
                <label>
                  {word("桶名称", "Bucket name", "儲存桶名稱")}
                  <input
                    class="ol-field"
                    placeholder="my-bucket"
                    value={bucket().name}
                    onInput={(e) =>
                      setForm("buckets", i, "name", e.currentTarget.value)
                    }
                  />
                </label>
                <FiArrowRight />
                <div>
                  <label for={"ol-dir-" + i}>
                    {word("目录路径", "Directory path", "目錄路徑")}
                  </label>
                  <BucketPath
                    allowed={admin ? undefined : form.allowed}
                    id={"ol-dir-" + i}
                    value={bucket().path}
                    onChange={(path) => {
                      setForm("buckets", i, "path", path)
                      setDirty(true)
                    }}
                  />
                </div>
                <button
                  class="ol-icon ol-danger"
                  aria-label={t("global.delete")}
                  onClick={() => {
                    setForm("buckets", (b) => b.filter((_, j) => i !== j))
                    setDirty(true)
                  }}
                >
                  <FiTrash2 />
                </button>
              </div>
            )}
          </Index>
        </section>
      </div>
    </AccountPage>
  )
}
