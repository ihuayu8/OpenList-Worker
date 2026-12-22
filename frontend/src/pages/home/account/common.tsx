import { currentLang } from "~/app/i18n"
import { useT, useTitle } from "~/hooks"
import { getSetting } from "~/store"
import { label } from "../library"
import { FiRefreshCw } from "solid-icons/fi"
import type { JSX } from "solid-js"
import { Show } from "solid-js"
import "./account.css"

export const word = (cn: string, en: string, tw = cn) =>
  currentLang() === "zh-CN" ? cn : currentLang() === "zh-TW" ? tw : en

export function AccountPage(props: {
  name: "s3" | "shares"
  description: string
  loading: boolean
  error: string
  refresh: () => void
  actions?: JSX.Element
  children: JSX.Element
}) {
  const t = useT()
  useTitle(() => label(props.name) + " | " + getSetting("site_title"))
  return (
    <main class="ol-content ol-fluid ol-panel" aria-busy={props.loading}>
      <header class="ol-panel-head">
        <div>
          <h1>{label(props.name)}</h1>
          <p>{props.description}</p>
        </div>
        <div class="ol-inline">
          <button
            class="ol-icon"
            title={t("global.refresh")}
            aria-label={t("global.refresh")}
            disabled={props.loading}
            onClick={props.refresh}
          >
            <FiRefreshCw />
          </button>
          {props.actions}
        </div>
      </header>
      <Show
        when={!props.error}
        fallback={
          <p class="ol-notice" role="alert">
            {props.error}
          </p>
        }
      >
        <Show when={!props.loading} fallback={<div class="ol-loading-strip" />}>
          {props.children}
        </Show>
      </Show>
    </main>
  )
}
