import { createMemo, Match, Switch } from "solid-js"
import { Obj, ObjType } from "~/types"
import { ext } from "~/utils"
import { getIconByObj } from "~/utils/icon"
import { Dynamic } from "solid-js/web"

function kind(o: Obj) {
  if (o.is_dir) return "folder"
  const suffix = ext(o.name).toLowerCase()
  if (["doc", "docx", "rtf"].includes(suffix)) return "word"
  if (["xls", "xlsx", "csv"].includes(suffix)) return "sheet"
  if (["ppt", "pptx"].includes(suffix)) return "slides"
  if (["zip", "rar", "7z", "gz", "tar", "xz"].includes(suffix)) return "zip"
  if (suffix === "pdf") return "pdf"
  if (o.type === ObjType.IMAGE) return "image"
  if (o.type === ObjType.VIDEO) return "video"
  if (o.type === ObjType.AUDIO) return "audio"
  if (o.type === ObjType.TEXT) return "text"
  return "other"
}
export function FileIcon(props: { obj: Obj; size?: string }) {
  const type = createMemo(() => kind(props.obj))
  return (
    <span
      class="ol-fileicon"
      data-type={type()}
      style={{ width: props.size, height: props.size }}
      aria-hidden="true"
    >
      <Switch fallback={<Dynamic component={getIconByObj(props.obj)} />}>
        <Match when={type() === "folder"}>
          <svg viewBox="0 0 36 32" fill="none">
            <path
              fill="#3981f6"
              d="M1.5 6q0-3.5 3.5-3.5h8q1.6 0 2.8 1.2L18.5 6h12.3q3.7 0 3.7 3.5v16q0 3.5-3.5 3.5H5q-3.5 0-3.5-3.5z"
            />
            <rect x="4" y="8" width="28" height="10" rx="1.8" fill="#d4edff" />
            <path
              d="M1 13q0-3.5 3.5-3.5h27q3.5 0 3.5 3.5l-1 13q-.3 3.5-3.7 3.5H5.7q-3.4 0-3.7-3.5z"
              fill="#56a7ff"
            />
            <path
              fill="#3386f6"
              opacity=".38"
              d="M2 26l32-11v11q0 3.5-3.5 3.5h-25Q2 29.5 2 26"
            />
          </svg>
        </Match>
        <Match when={type() !== "other"}>
          <svg viewBox="0 0 32 34" fill="currentColor">
            <path d="M4 5q0-3.5 3.5-3.5H20l8 8v19q0 3.5-3.5 3.5h-17Q4 32 4 28.5Z" />
            <path fill="#fff" opacity=".48" d="M20 1.5v6q0 2 2 2h6z" />
            <g fill="white">
              <Switch
                fallback={
                  <text
                    x="16"
                    y="24"
                    text-anchor="middle"
                    font-size={type() === "pdf" ? "9" : "14"}
                    font-weight="800"
                    font-family="Arial"
                  >
                    {
                      (
                        {
                          word: "W",
                          sheet: "X",
                          slides: "P",
                          pdf: "PDF",
                        } as Record<string, string>
                      )[type()]
                    }
                  </text>
                }
              >
                <Match when={type() === "image"}>
                  <circle cx="12" cy="14" r="2.4" />
                  <path d="M7 25l5-6 3 3 5-7 5 10Z" />
                </Match>
                <Match when={type() === "video"}>
                  <path d="M12 12q0-1 1-.5l10 6q1 .6 0 1.3l-10 6q-1 .6-1-.5Z" />
                </Match>
                <Match when={type() === "audio"}>
                  <path d="M13 12l10-2v12c0 4-7 5-7 1q0-3 5-3v-6l-6 1v9c0 4-7 5-7 1q0-3 5-3z" />
                </Match>
                <Match when={type() === "zip"}>
                  <path
                    d="M12 2h3v3h-3zm3 3h3v3h-3zm-3 3h3v3h-3zm3 3h3v3h-3zm-3 3h3v3h-3zm-1 4h8v9h-8zm2 5v2h4v-2z"
                    fill-rule="evenodd"
                  />
                </Match>
                <Match when={type() === "text"}>
                  <path
                    d="M9 14h14m-14 5h14M9 24h8"
                    stroke="#fff"
                    stroke-width="2"
                    stroke-linecap="round"
                  />
                </Match>
              </Switch>
            </g>
          </svg>
        </Match>
      </Switch>
    </span>
  )
}
