import { Show } from "solid-js"
import { getSetting } from "~/store"
import { useColorModeValue } from "@hope-ui/solid"

export function Brand() {
  const logos = getSetting("logo")
    .split("\n")
    .map((v) => v.trim())
    .filter(Boolean)
  const source = useColorModeValue(logos[0], logos[logos.length - 1])
  const custom = () =>
    source() &&
    !/^https:\/\/res\.oplist\.org\/logo\/logo\.(svg|png)$/.test(source())
  return (
    <Show
      when={custom()}
      fallback={
        <svg viewBox="0 0 40 40" class="ol-mark" aria-hidden="true">
          <path
            fill="#2260f4"
            d="M3 11Q3 7 7 7H15Q17 7 19 9L22 12H33Q37 12 37 16V30Q37 34 33 34H7Q3 34 3 30Z"
          />
          <path fill="#81beff" d="M7 17L32 9Q35 8 35 12V29L7 33Z" />
          <path fill="#45a1ff" d="M6 21L32 14Q36 13 36 17V30Q36 34 32 34H6Z" />
          <path
            fill="#2564fa"
            d="M2 21Q1 18 5 18H34Q39 18 38 22L36 31Q35 35 31 35H8Q5 35 4 31Z"
          />
          <path
            stroke="white"
            stroke-width="2.5"
            stroke-linecap="round"
            d="M15 24H26M15 29H22M10.5 24H11M10.5 29H11"
          />
        </svg>
      }
    >
      <img class="ol-mark" src={source()} alt="" />
    </Show>
  )
}
