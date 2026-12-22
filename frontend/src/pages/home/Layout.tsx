import {
  createEffect,
  createSignal,
  For,
  onCleanup,
  Show,
  lazy,
  Match,
  Switch,
  Suspense,
} from "solid-js"
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  useColorMode,
} from "@hope-ui/solid"
import {
  FiDatabase,
  FiChevronDown,
  FiChevronRight,
  FiClock,
  FiFolder,
  FiGlobe,
  FiGrid,
  FiLogIn,
  FiLogOut,
  FiMenu,
  FiMoon,
  FiSearch,
  FiSettings,
  FiShare2,
  FiSidebar,
  FiStar,
  FiSun,
  FiUser,
  FiX,
  FiFile,
  FiFilm,
  FiMusic,
  FiImage,
  FiBookOpen,
  FiGitBranch,
} from "solid-icons/fi"
import {
  FolderTree,
  FolderTreeHandler,
  Markdown,
  SwitchLanguage,
  isTocVisible,
  setTocDisabled,
} from "~/components"
import { useRouter, useT, useTitle, useUtil } from "~/hooks"
import { getMainColor, getSetting, local, me, setLocal } from "~/store"
import { mediaEnabled, mediaStatus } from "~/store/media"
import { UserMethods } from "~/types"
import {
  bus,
  changeToken,
  encodePath,
  handleResp,
  notify,
  pathBase,
  r,
} from "~/utils"
import { isMac } from "~/utils/compatibility"
import { Body } from "./Body"
import { Brand } from "./Brand"
import { Footer } from "./Footer"
import { Toolbar } from "./toolbar/Toolbar"
import {
  clearVisits,
  folderLayout,
  inFolder,
  label,
  pageSearch,
  recent,
  starred,
  toggleStar,
  useShortcuts,
} from "./library"
import { LocalSettings } from "./toolbar/LocalSettings"
import "./workspace.css"

const AccountS3 = lazy(() => import("./account/S3"))
const MyShares = lazy(() => import("./account/Shares"))

function Tree() {
  const { pathname, to } = useRouter()
  let tree: FolderTreeHandler | undefined
  createEffect(() => tree?.setPath(pathname()))
  return (
    <FolderTree
      autoOpen
      showEmptyIcon
      showHiddenFolder={false}
      onChange={(path) => to(encodePath(path))}
      handle={(handler) => (tree = handler)}
    />
  )
}

function Account() {
  const t = useT()
  const { to } = useRouter()
  const logout = async () => {
    try {
      const response: any = await r.get("/auth/logout")
      handleResp(response, () => {
        clearVisits()
        changeToken()
        to("/@login?redirect=" + encodeURIComponent(location.pathname))
      })
    } catch {
      notify.error(t("home.get_current_user_failed"))
    }
  }
  return (
    <Show
      when={!UserMethods.is_guest(me())}
      fallback={
        <button
          class="ol-button primary"
          onClick={() =>
            to("/@login?redirect=" + encodeURIComponent(location.pathname))
          }
        >
          <FiLogIn />
          {t("login.login")}
        </button>
      }
    >
      <Menu>
        <MenuTrigger class="ol-account" aria-label={label("account")}>
          <span class="ol-avatar">
            {me().username?.slice(0, 1).toUpperCase()}
          </span>
          <span class="ol-user">{me().username}</span>
          <FiChevronDown />
        </MenuTrigger>
        <MenuContent>
          <MenuItem icon={<FiUser />} onSelect={() => to("/@manage")}>
            {t("manage.sidemenu.profile")}
          </MenuItem>
          <MenuItem
            icon={<FiSettings />}
            onSelect={() => bus.emit("tool", "local_settings")}
          >
            {t("home.toolbar.local_settings")}
          </MenuItem>
          <MenuItem icon={<FiLogOut />} onSelect={logout}>
            {label("logout")}
          </MenuItem>
        </MenuContent>
      </Menu>
    </Show>
  )
}

const Index = () => {
  const t = useT()
  const { pathname, isShare, to, searchParams } = useRouter()
  const accountPage = () => {
    if (UserMethods.is_guest(me()) || isShare()) return
    const page = searchParams.ol_panel
    if (page === "shares" || page === "s3") return page
  }
  const showAccount = (page: "shares" | "s3") => {
    setDrawer(false)
    to("/?ol_panel=" + page)
  }
  const { isHidePath } = useUtil()
  const { colorMode, toggleColorMode } = useColorMode()
  const title = getSetting("site_title") || "OpenList"
  useTitle(title)
  const announcement = getSetting("announcement")
  if (announcement) notify.render(<Markdown children={announcement} />)

  const shortcuts = useShortcuts()
  const [panel, setPanel] = createSignal<"stars" | "visits">("stars")
  let dialog!: HTMLDialogElement
  const entries = () =>
    (panel() === "stars" ? starred() : recent()).filter(
      (item) => !isHidePath(item.path),
    )
  const [drawer, setDrawer] = createSignal(false)
  const [collapsed, setCollapsed] = createSignal(local["ol-compact"] === "true")
  const narrow = window.matchMedia("(max-width: 940px)")
  const [mobile, setMobile] = createSignal(narrow.matches)
  const resize = () => {
    setMobile(narrow.matches)
    setDrawer(false)
  }
  const closePanel = () => {
    if (!dialog?.hasAttribute("open")) return
    if (dialog.close) dialog.close()
    else dialog.removeAttribute("open")
  }
  const escape = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      setDrawer(false)
      closePanel()
    }
  }
  narrow.addEventListener("change", resize)
  window.addEventListener("keydown", escape)
  onCleanup(() => {
    narrow.removeEventListener("change", resize)
    window.removeEventListener("keydown", escape)
  })
  createEffect(() => {
    pathname()
    setDrawer(false)
    closePanel()
  })
  const open = (view: "stars" | "visits") => {
    setDrawer(false)
    setPanel(view)
    if (dialog.showModal) dialog.showModal()
    else dialog.setAttribute("open", "")
  }
  const go = (path: string) => {
    closePanel()
    setDrawer(false)
    to(encodePath(path))
  }
  const toggle = () => {
    if (mobile()) setDrawer(!drawer())
    else setLocal("ol-compact", String(setCollapsed(!collapsed())))
  }
  const search = () =>
    label(pageSearch() || isShare() ? "pageSearch" : "search")
  const brandColor = getMainColor()
  const showTree = () => local["show_sidebar"] !== "none"
  const menuButton = () => (
    <button
      class="ol-icon ol-menu"
      aria-label={label("nav")}
      title={label("nav")}
      onClick={toggle}
      aria-expanded={mobile() ? drawer() : !collapsed()}
    >
      {mobile() ? drawer() ? <FiX /> : <FiMenu /> : <FiSidebar />}
    </button>
  )
  return (
    <div
      class="ol-space"
      classList={{ "ol-compact": collapsed(), "ol-drawer": drawer() }}
      style={{
        "--ol-brand":
          brandColor.toLowerCase() === "#1890ff" ? "#2864f5" : brandColor,
      }}
    >
      <Show when={mobile() && drawer()}>
        <button class="ol-scrim" aria-label={label("close")} onClick={toggle} />
      </Show>
      <aside class="ol-sidebar" inert={mobile() ? !drawer() : collapsed()}>
        <div class="ol-brand-row">
          <button class="ol-brand" onClick={() => go("/")}>
            <Brand />
            <span>{title}</span>
          </button>
          {menuButton()}
        </div>
        <nav class="ol-links" aria-label={label("library")}>
          <button
            classList={{ active: !isShare() && !accountPage() }}
            onClick={() => go("/")}
          >
            <FiFolder />
            {label("files")}
          </button>
          <button onClick={() => open("visits")}>
            <FiClock />
            {label("visits")}
          </button>
          <button onClick={() => open("stars")}>
            <FiStar />
            {label("stars")}
          </button>
          <Show when={!UserMethods.is_guest(me())}>
            <button
              classList={{ active: accountPage() === "shares" }}
              onClick={() => showAccount("shares")}
            >
              <FiShare2 />
              {label("shares")}
            </button>
            <button
              classList={{ active: accountPage() === "s3" }}
              onClick={() => showAccount("s3")}
            >
              <FiDatabase />
              {label("s3")}
            </button>
          </Show>
          <Show when={mediaEnabled() && !isShare()}>
            <div class="ol-nav-heading">{t("manage.sidemenu.media")}</div>
            <For each={mediaStatus().types}>
              {(kind) => (
                <button
                  onClick={() =>
                    go("/@media/" + (kind === "book" ? "books" : kind))
                  }
                >
                  {kind === "book" ? (
                    <FiBookOpen />
                  ) : kind === "video" ? (
                    <FiFilm />
                  ) : kind === "music" ? (
                    <FiMusic />
                  ) : (
                    <FiImage />
                  )}
                  {t("home.media.nav_" + kind)}
                </button>
              )}
            </For>
          </Show>
          <Show when={!isShare()}>
            <div class="ol-nav-heading">
              <span>{label(showTree() ? "tree" : "quick")}</span>
              <button
                class="ol-icon"
                aria-label={label(showTree() ? "quick" : "tree")}
                title={label(showTree() ? "quick" : "tree")}
                onClick={() =>
                  setLocal("show_sidebar", showTree() ? "none" : "visible")
                }
              >
                {showTree() ? <FiStar /> : <FiGitBranch />}
              </button>
            </div>
            <Show
              when={showTree()}
              fallback={
                <For
                  each={shortcuts()}
                  fallback={<p class="ol-hint">{label("fill")}</p>}
                >
                  {(path) => (
                    <button
                      class="ol-quick"
                      title={path}
                      onClick={() => go(path)}
                    >
                      <FiFolder />
                      <span>{pathBase(path)}</span>
                    </button>
                  )}
                </For>
              }
            >
              <Tree />
            </Show>
          </Show>
        </nav>
        <div class="ol-side-end">
          <button
            onClick={() => {
              setDrawer(false)
              bus.emit("tool", "local_settings")
            }}
          >
            <FiSettings />
            {t("home.toolbar.local_settings")}
          </button>
          <Show when={!UserMethods.is_guest(me())}>
            <button onClick={() => go("/@manage")}>
              <FiGrid />
              {label("manage")}
              <FiChevronRight />
            </button>
          </Show>
        </div>
      </aside>
      <div class="ol-main" inert={mobile() && drawer()}>
        <header
          class="ol-top header"
          classList={{
            "ol-sticky": local.position_of_header_navbar === "sticky",
          }}
        >
          <Show when={mobile() || collapsed()}>
            {menuButton()}
            <button class="ol-brand mini" onClick={() => go("/")}>
              <Brand />
              <span>{title}</span>
            </button>
          </Show>
          <Show when={!accountPage() && folderLayout()}>
            <button
              class="ol-search"
              disabled={!inFolder()}
              aria-label={search()}
              title={search()}
              onClick={() => bus.emit("tool", "search")}
            >
              <FiSearch />
              <span>{search()}</span>
              <kbd>{isMac ? "⌘" : "Ctrl"} K</kbd>
            </button>
          </Show>
          <div class="ol-tools">
            <Show when={isTocVisible()}>
              <button
                class="ol-icon"
                aria-label={t("home.toolbar.toggle_markdown_toc")}
                title={t("home.toolbar.toggle_markdown_toc")}
                onClick={() => setTocDisabled((v) => !v)}
              >
                <FiBookOpen />
              </button>
            </Show>
            <SwitchLanguage
              class="ol-icon ol-switch-lang"
              title={t("home.toolbar.switch_lang")}
              aria-label={t("home.toolbar.switch_lang")}
            >
              <FiGlobe />
            </SwitchLanguage>
            <button
              class="ol-icon"
              title={t("home.toolbar.toggle_theme")}
              aria-label={t("home.toolbar.toggle_theme")}
              onClick={toggleColorMode}
            >
              {colorMode() === "light" ? <FiMoon /> : <FiSun />}
            </button>
            <span class="ol-divider" />
            <Account />
          </div>
        </header>
        <Show
          when={accountPage()}
          fallback={
            <>
              <Toolbar />
              <Body />
            </>
          }
        >
          <LocalSettings />
          <Suspense fallback={<main class="ol-content" aria-busy="true" />}>
            <Switch>
              <Match when={accountPage() === "s3"}>
                <AccountS3 />
              </Match>
              <Match when={accountPage() === "shares"}>
                <MyShares />
              </Match>
            </Switch>
          </Suspense>
        </Show>
        <Footer />
      </div>
      <dialog
        class="ol-dialog"
        ref={dialog}
        aria-label={label(panel())}
        onClick={(e) => {
          if (e.target === dialog) closePanel()
        }}
      >
        <div>
          <div class="ol-dialog-title">
            <h2>{label(panel())}</h2>
            <Show when={panel() === "visits" && entries().length}>
              <button class="ol-button" onClick={clearVisits}>
                {label("clear")}
              </button>
            </Show>
            <button
              class="ol-icon"
              onClick={closePanel}
              aria-label={label("close")}
            >
              <FiX />
            </button>
          </div>
          <Show when={panel() === "stars"}>
            <p class="ol-hint">{label("stored")}</p>
          </Show>
          <For
            each={entries()}
            fallback={
              <p class="ol-blank">
                {label(panel() === "stars" ? "noStars" : "noVisits")}
              </p>
            }
          >
            {(entry) => (
              <div class="ol-entry">
                <button onClick={() => go(entry.path)}>
                  {entry.directory ? <FiFolder /> : <FiFile />}
                  <span>
                    {pathBase(entry.path)}
                    <small>{entry.path}</small>
                  </span>
                </button>
                <Show when={panel() === "stars"}>
                  <button
                    class="ol-icon ol-star"
                    aria-label={label("unstar")}
                    onClick={() => toggleStar(entry.path, entry.directory)}
                  >
                    <FiStar />
                  </button>
                </Show>
              </div>
            )}
          </For>
        </div>
      </dialog>
    </div>
  )
}
export default Index
