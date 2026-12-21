import {
  HStack,
  Progress,
  ProgressIndicator,
  ProgressLabel,
  Text,
} from "@hope-ui/solid"
import { Motion } from "solid-motionone"
import { useContextMenu } from "solid-contextmenu"
import { batch, Show } from "solid-js"
import { LinkWithPush } from "~/components"
import { usePath, useRouter, useUtil } from "~/hooks"
import {
  checkboxOpen,
  getSettingBool,
  local,
  OrderBy,
  selectIndex,
} from "~/store"
import { MountDetails, ObjType, StoreObj } from "~/types"
import {
  bus,
  formatDate,
  getFileSize,
  hoverColor,
  showDiskUsage,
  usedPercentage,
  toReadableUsage,
  nearlyFull,
} from "~/utils"
import { FiStar, FiMoreHorizontal } from "solid-icons/fi"
import { FileIcon } from "../FileIcon"
import { label, isStar, toggleStar } from "../library"
import { pathJoin } from "~/utils"
import { useT } from "~/hooks"
import { ItemCheckbox, useSelectWithMouse } from "./helper"

export interface Col {
  name: OrderBy
  textAlign: "left" | "right"
  w: any
}

export const cols: Col[] = [
  { name: "name", textAlign: "left", w: { "@initial": "76%", "@md": "50%" } },
  { name: "size", textAlign: "right", w: { "@initial": "24%", "@md": "17%" } },
  { name: "modified", textAlign: "right", w: { "@initial": 0, "@md": "33%" } },
]

export const ListItem = (props: { obj: StoreObj; index: number }) => {
  const { isHide } = useUtil()
  if (isHide(props.obj)) {
    return null
  }
  const { setPathAs } = usePath()
  const { show } = useContextMenu({ id: 1 })
  const { pushHref, to, pathname, isShare } = useRouter()
  const t = useT()
  const filePath = () => pathJoin(pathname(), props.obj.name)
  const saved = () => isStar(filePath())
  const starLabel = () => label(saved() ? "unstar" : "star")
  const { openWithDoubleClick, toggleWithClick, restoreSelectionCache } =
    useSelectWithMouse()
  const filenameStyle = () => local["list_item_filename_overflow"]
  return (
    <Motion.div
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.2 }}
      style={{
        width: "100%",
      }}
    >
      <div class="ol-row">
        <HStack
          classList={{ selected: !!props.obj.selected }}
          class="list-item viselect-item"
          data-index={props.index}
          w="$full"
          p="$2"
          rounded="$lg"
          transition="all 0.3s"
          _hover={{
            transform: "scale(1.01)",
            bgColor: hoverColor(),
          }}
          as={LinkWithPush}
          href={props.obj.name}
          cursor={
            openWithDoubleClick() || toggleWithClick() ? "default" : "pointer"
          }
          bgColor={props.obj.selected ? hoverColor() : undefined}
          on:dblclick={() => {
            if (!openWithDoubleClick()) return
            selectIndex(props.index, true, true)
            to(pushHref(props.obj.name))
          }}
          on:click={(e: MouseEvent) => {
            e.preventDefault()
            if (openWithDoubleClick()) return
            if (e.ctrlKey || e.metaKey || e.shiftKey) return
            if (e.detail !== 0 && !restoreSelectionCache()) return
            if (toggleWithClick())
              return selectIndex(props.index, !props.obj.selected)
            to(pushHref(props.obj.name))
          }}
          onMouseEnter={() => {
            setPathAs(props.obj.name, props.obj.is_dir, true)
          }}
          onContextMenu={(e: MouseEvent) => {
            batch(() => {
              // if (!checkboxOpen()) {
              //   toggleCheckbox();
              // }
              selectIndex(props.index, true, true)
            })
            show(e, { props: props.obj })
          }}
        >
          <HStack class="name-box" spacing="$1" w={cols[0].w}>
            <Show when={checkboxOpen()}>
              <ItemCheckbox
                // colorScheme="neutral"
                on:mousedown={(e: MouseEvent) => {
                  e.stopPropagation()
                }}
                on:click={(e: MouseEvent) => {
                  e.stopPropagation()
                }}
                checked={props.obj.selected}
                onChange={(e: any) => {
                  selectIndex(props.index, e.target.checked)
                }}
              />
            </Show>
            <span
              class="ol-icon-wrap"
              on:click={(e: MouseEvent) => {
                if (props.obj.type !== ObjType.IMAGE) return
                if (e.ctrlKey || e.metaKey || e.shiftKey) return
                if (!restoreSelectionCache()) return
                bus.emit("gallery", props.obj.name)
                e.preventDefault()
                e.stopPropagation()
              }}
            >
              <FileIcon obj={props.obj} />
            </span>
            <Text
              class="name"
              css={{
                wordBreak: "break-all",
                whiteSpace:
                  filenameStyle() === "multi_line" ? "unset" : "nowrap",
                "overflow-x":
                  filenameStyle() === "scrollable" ? "auto" : "hidden",
                textOverflow:
                  filenameStyle() === "ellipsis" ? "ellipsis" : "unset",
                "scrollbar-width": "none", // firefox
                "&::-webkit-scrollbar": {
                  // webkit
                  display: "none",
                },
              }}
              title={props.obj.name}
            >
              {props.obj.name}
            </Text>
          </HStack>
          <Show
            fallback={
              <Text
                class="size"
                w={cols[1].w}
                textAlign={cols[1].textAlign as any}
              >
                {props.obj.is_dir && props.obj.size <= 0 ? (
                  <span class="ol-desktop-dash">—</span>
                ) : props.obj.size === 0 ? (
                  "0 B"
                ) : (
                  getFileSize(props.obj.size)
                    .replace(/([KMG])$/, " $1B")
                    .replace(/(\d)B$/, "$1 B")
                )}
                <time
                  class="ol-touch-date"
                  classList={{
                    "ol-with-size": !props.obj.is_dir || props.obj.size > 0,
                  }}
                >
                  {formatDate(props.obj.modified).slice(0, 10)}
                </time>
              </Text>
            }
            when={showDiskUsage(props.obj.mount_details)}
          >
            <Show
              fallback={
                <Text
                  class="size"
                  w={cols[1].w}
                  textAlign={cols[1].textAlign as any}
                >
                  {toReadableUsage(props.obj.mount_details!)}
                </Text>
              }
              when={!getSettingBool("show_disk_usage_in_plain_text")}
            >
              <Progress
                w={cols[1].w}
                class="disk-usage-percentage"
                trackColor="$info3"
                rounded="$full"
                size="md"
                value={usedPercentage(props.obj.mount_details!)}
              >
                <ProgressIndicator
                  color={
                    nearlyFull(props.obj.mount_details!) ? "$danger6" : "$info6"
                  }
                  rounded="$md"
                />
                <ProgressLabel class="disk-usage-text">
                  {toReadableUsage(props.obj.mount_details!)}
                </ProgressLabel>
              </Progress>
            </Show>
          </Show>
          <Text
            class="modified"
            display={{ "@initial": "none", "@md": "inline" }}
            w={cols[2].w}
            textAlign={cols[2].textAlign as any}
          >
            <time title={formatDate(props.obj.modified)}>
              {formatDate(props.obj.modified).slice(0, 16)}
            </time>
          </Text>
        </HStack>
        <div
          class="ol-row-actions"
          on:mousedown={(e) => e.stopPropagation()}
          on:pointerdown={(e) => e.stopPropagation()}
        >
          <Show when={!isShare()}>
            <button
              class="ol-icon"
              classList={{ "ol-star": saved() }}
              title={starLabel()}
              aria-label={starLabel()}
              aria-pressed={saved()}
              onClick={() => toggleStar(filePath(), props.obj.is_dir)}
            >
              <FiStar />
            </button>
          </Show>
          <button
            class="ol-icon"
            title={t("home.toolbar.more")}
            aria-label={t("home.toolbar.more") + " " + props.obj.name}
            onClick={(e) => {
              selectIndex(props.index, true, true)
              show(e, { props: props.obj })
            }}
          >
            <FiMoreHorizontal />
          </button>
        </div>
      </div>
    </Motion.div>
  )
}
