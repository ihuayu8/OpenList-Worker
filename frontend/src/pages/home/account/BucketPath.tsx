import {
  Button,
  HStack,
  Input,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Spinner,
  Text,
  VStack,
} from "@hope-ui/solid"
import { createSignal, For, Match, Show, Switch } from "solid-js"
import { FiArrowUp, FiChevronRight, FiFolder } from "solid-icons/fi"
import { FolderChooseInput } from "~/components"
import { useT, useUtil } from "~/hooks"
import { password } from "~/store"
import { fsDirs, pathBase, pathDir, pathJoin } from "~/utils"
import { word } from "./common"

type Props = {
  id: string
  value: string
  onChange: (path: string) => void
  // Missing for global gateway settings. Personal paths are account-relative.
  allowed?: string[]
}

export function BucketPath(props: Props) {
  if (!props.allowed) return <FolderChooseInput {...props} />

  const t = useT()
  const { isHidePath } = useUtil()
  const roots = () => props.allowed ?? []
  const [opened, setOpened] = createSignal(false)
  const [path, setPath] = createSignal("")
  const [children, setChildren] = createSignal<string[]>([])
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal("")
  const withinRoots = (value: string) =>
    value.startsWith("/") &&
    !value.startsWith("/@s") &&
    !value.includes("\\") &&
    !value.split("/").some((segment) => segment === ".." || segment === ".") &&
    roots().some(
      (root) => root === "/" || root === value || value.startsWith(root + "/"),
    )
  // An empty path is the list of allowed locations, never the global root.
  const parent = () => {
    if (!path()) return
    const dir = pathDir(path()) || "/"
    if (dir !== path() && withinRoots(dir)) return dir
    if (roots().length > 1) return ""
  }
  let request = 0
  const browse = async (next: string) => {
    const id = ++request
    setPath(next)
    setError("")
    setChildren([])
    setLoading(!!next)
    if (!next) return
    // fs/dirs applies base_path on the server. force_root is admin-only.
    const result = await fsDirs(next, password(), false)
    if (id !== request) return
    setLoading(false)
    if (result.code !== 200) {
      setError(result.message)
      return
    }
    setChildren(
      (result.data ?? [])
        .map((item) => pathJoin(next, item.name))
        .filter((child) => withinRoots(child) && !isHidePath(child)),
    )
  }
  const open = () => {
    const value = props.value.trim().replace(/\/+$/, "") || "/"
    setOpened(true)
    browse(withinRoots(value) ? value : roots().length === 1 ? roots()[0] : "")
  }
  const close = () => setOpened(false)
  return (
    <>
      <HStack w="$full" spacing="$2">
        <Input
          id={props.id}
          value={props.value}
          placeholder={t("global.choose_or_input_path")}
          onInput={(e) => props.onChange(e.currentTarget.value)}
        />
        <Button disabled={!roots().length} onClick={open}>
          {t("global.choose")}
        </Button>
      </HStack>
      <Modal size="xl" opened={opened()} onClose={close}>
        <ModalOverlay />
        <ModalContent>
          <ModalCloseButton />
          <ModalHeader>{t("global.choose_folder")}</ModalHeader>
          <ModalBody>
            <HStack spacing="$2" mb="$3">
              <Show when={parent() !== undefined}>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={word("返回上级", "Up one level", "返回上層")}
                  onClick={() => browse(parent()!)}
                >
                  <FiArrowUp />
                </Button>
              </Show>
              <Text css={{ overflowWrap: "anywhere" }}>
                {path()
                  ? word("我的文件", "My files", "我的檔案") + "  " + path()
                  : word("可映射目录", "Allowed directories", "可對應目錄")}
              </Text>
            </HStack>
            <VStack
              alignItems="stretch"
              spacing="$1"
              maxH="45vh"
              overflowY="auto"
              aria-busy={loading()}
            >
              <Switch>
                <Match when={loading()}>
                  <Spinner size="sm" mx="auto" />
                </Match>
                <Match when={error()}>
                  <Text role="alert" color="$danger10">
                    {error()}
                  </Text>
                </Match>
                <Match when={!loading()}>
                  <For
                    each={path() ? children() : roots()}
                    fallback={
                      <Text color="$neutral11" py="$3">
                        {word("没有子文件夹", "No subfolders", "沒有子資料夾")}
                      </Text>
                    }
                  >
                    {(dir) => (
                      <Button
                        variant="ghost"
                        colorScheme="neutral"
                        justifyContent="flex-start"
                        gap="$2"
                        flexShrink={0}
                        onClick={() => browse(dir)}
                      >
                        <FiFolder />
                        <Text flex="1" textAlign="start" noOfLines={1}>
                          {path() ? pathBase(dir) : dir}
                        </Text>
                        <FiChevronRight />
                      </Button>
                    )}
                  </For>
                </Match>
              </Switch>
            </VStack>
          </ModalBody>
          <ModalFooter gap="$2">
            <Button colorScheme="neutral" onClick={close}>
              {t("global.cancel")}
            </Button>
            <Button
              disabled={!path() || loading() || !!error()}
              onClick={() => {
                props.onChange(path())
                close()
              }}
            >
              {t("global.confirm")}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </>
  )
}
