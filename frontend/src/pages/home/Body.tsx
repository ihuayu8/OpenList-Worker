import { Show, createMemo } from "solid-js"
import { FiFileText, FiFolder, FiStar, FiArrowLeft } from "solid-icons/fi"
import { useRouter, useUtil, useT } from "~/hooks"
import { objStore, getSetting, local, State } from "~/store"
import { encodePath, pathDir } from "~/utils"
import { Nav } from "./Nav"
import { Obj } from "./Obj"
import { Readme } from "./Readme"
import { Lake } from "./Lake"
import { Right } from "./toolbar/Right"
import { folderLayout, inFolder, label, isStar, toggleStar } from "./library"

function Banner() {
  const { isHide } = useUtil()
  const { isShare } = useRouter()
  const t = useT()
  const counts = createMemo(() => {
    let folders = 0,
      files = 0
    for (const obj of objStore.objs) {
      if (!isHide(obj)) obj.is_dir ? folders++ : files++
    }
    return { folders, files }
  })
  return (
    <section class="ol-banner">
      <Lake />
      <div>
        <h1>
          {isShare()
            ? getSetting("share_icon") + t("manage.sidemenu.shares")
            : label("files")}
        </h1>
        <p>
          <Show when={objStore.total > objStore.objs.length}>
            {label("page")}
            <i />
          </Show>
          <span>
            <FiFolder />
            {counts().folders}{" "}
            {label(counts().folders === 1 ? "folder" : "folders")}
          </span>
          <i />
          <span>
            <FiFileText />
            {counts().files} {label(counts().files === 1 ? "item" : "items")}
          </span>
        </p>
      </div>
    </section>
  )
}

export const Body = () => {
  const { pathname, isShare, to } = useRouter()
  const canGoUp = () =>
    pathname() !== "/" &&
    (!isShare() || pathname().split("/").filter(Boolean).length > 2)
  return (
    <main
      class="body ol-content"
      classList={{
        "ol-fluid": getSetting("home_container") === "hope_container",
        "ol-folder": folderLayout(),
        "ol-pending": folderLayout() && !inFolder(),
      }}
    >
      <Readme files={["header.md", "top.md", "index.md"]} fromMeta="header" />
      <Show
        when={!canGoUp() && folderLayout()}
        fallback={
          <div
            class="ol-breadcrumb"
            classList={{ pinned: local.position_of_header_navbar !== "static" }}
          >
            <Show when={canGoUp()}>
              <button
                class="ol-icon"
                aria-label={pathDir(pathname()) || "/"}
                onClick={() => to(encodePath(pathDir(pathname()) || "/"))}
              >
                <FiArrowLeft />
              </button>
            </Show>
            <Nav />
            <Show
              when={
                !isShare() &&
                pathname() !== "/" &&
                (inFolder() || objStore.state === State.File) &&
                !objStore.err
              }
            >
              <button
                class="ol-icon"
                classList={{ "ol-star": isStar(pathname()) }}
                aria-label={label(isStar(pathname()) ? "unstar" : "star")}
                onClick={() => toggleStar(pathname(), inFolder())}
              >
                <FiStar />
              </button>
            </Show>
          </div>
        }
      >
        <Banner />
      </Show>
      <Show when={folderLayout()}>
        <Right />
      </Show>
      <Obj />
      <Readme
        files={["readme.md", "footer.md", "bottom.md"]}
        fromMeta="readme"
      />
    </main>
  )
}
