import { Menu, MenuContent, MenuItem, MenuTrigger } from "@hope-ui/solid"
import {
  FiUploadCloud,
  FiPlus,
  FiChevronDown,
  FiRefreshCw,
  FiGrid,
  FiList,
  FiImage,
  FiMoreHorizontal,
  FiCheckSquare,
  FiFilePlus,
  FiFolderPlus,
  FiDownloadCloud,
  FiSettings,
} from "solid-icons/fi"
import { For, Show } from "solid-js"
import { Dynamic } from "solid-js/web"
import { usePath, useRouter, useT } from "~/hooks"
import {
  layout,
  setLayout,
  objStore,
  selectAll,
  toggleCheckbox,
  checkboxOpen,
  userCan,
} from "~/store"
import { bus } from "~/utils"
import { operations } from "./operations"
import { inFolder, label } from "../library"

const views = { list: FiList, grid: FiGrid, image: FiImage }
export const Right = () => {
  const t = useT()
  const { refresh } = usePath()
  const { isShare } = useRouter()
  const write = () => !isShare() && objStore.write
  const create = () =>
    write() && (userCan("write_content") || objStore.write_content_bypass)
  const offline = () => write() && userCan("offline_download")
  const action = (name: string) => t("home.toolbar." + name)
  return (
    <div class="ol-bar" inert={!inFolder()}>
      <Show when={create()}>
        <button
          class="ol-button primary"
          onClick={() => bus.emit("tool", "upload")}
        >
          <FiUploadCloud />
          {action("upload")}
        </button>
        <Menu>
          <MenuTrigger class="ol-button ol-new">
            <FiPlus />
            {label("new")}
            <FiChevronDown />
          </MenuTrigger>
          <MenuContent>
            <MenuItem
              icon={<FiFolderPlus />}
              onSelect={() => bus.emit("tool", "mkdir")}
            >
              {action("mkdir")}
            </MenuItem>
            <MenuItem
              icon={<FiFilePlus />}
              onSelect={() => bus.emit("tool", "new_file")}
            >
              {action("new_file")}
            </MenuItem>
          </MenuContent>
        </Menu>
      </Show>
      <Show when={offline()}>
        <button
          class="ol-button ol-offline"
          onClick={() => bus.emit("tool", "offline_download")}
        >
          <FiDownloadCloud />
          {action("offline_download")}
        </button>
      </Show>
      <Menu>
        <MenuTrigger
          class="ol-button ol-more"
          title={action("more")}
          aria-label={action("more")}
        >
          <FiMoreHorizontal />
        </MenuTrigger>
        <MenuContent>
          <Show when={offline()}>
            <MenuItem
              class="ol-offline-item"
              icon={<FiDownloadCloud />}
              onSelect={() => bus.emit("tool", "offline_download")}
            >
              {action("offline_download")}
            </MenuItem>
          </Show>
          <Show when={write() && userCan("move")}>
            <MenuItem
              icon={<Dynamic component={operations.recursive_move.icon} />}
              onSelect={() => bus.emit("tool", "recursiveMove")}
            >
              {action("recursive_move")}
            </MenuItem>
          </Show>
          <Show when={write() && userCan("delete")}>
            <MenuItem
              icon={
                <Dynamic component={operations.remove_empty_directory.icon} />
              }
              onSelect={() => bus.emit("tool", "removeEmptyDirectory")}
            >
              {action("remove_empty_directory")}
            </MenuItem>
          </Show>
          <Show when={write() && userCan("rename")}>
            <MenuItem
              icon={<Dynamic component={operations.batch_rename.icon} />}
              onSelect={() => {
                selectAll(true)
                bus.emit("tool", "batchRename")
              }}
            >
              {action("batch_rename")}
            </MenuItem>
          </Show>
          <MenuItem
            icon={
              <FiCheckSquare color={checkboxOpen() ? "#2864f5" : undefined} />
            }
            onSelect={toggleCheckbox}
          >
            {action("toggle_checkbox")}
          </MenuItem>
          <MenuItem
            icon={<FiSettings />}
            onSelect={() => bus.emit("tool", "local_settings")}
          >
            {action("local_settings")}
          </MenuItem>
        </MenuContent>
      </Menu>
      <button
        class="ol-icon ol-refresh"
        aria-label={action("refresh")}
        title={action("refresh")}
        onClick={() => refresh(undefined, true)}
      >
        <FiRefreshCw />
      </button>
      <div class="ol-views">
        <For each={Object.keys(views) as (keyof typeof views)[]}>
          {(key) => (
            <button
              class="ol-icon"
              aria-label={t("home.layouts." + key)}
              title={t("home.layouts." + key)}
              aria-pressed={layout() === key}
              onClick={() => setLayout(key)}
            >
              <Dynamic component={views[key]} />
            </button>
          )}
        </For>
      </div>
    </div>
  )
}
