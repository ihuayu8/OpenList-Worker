import { For } from "solid-js"

// The drawing is anchored at the shoreline so changes in width leave the boat,
// sun and trees in proportion. The left end blends into the title background.
export function Lake() {
  const pines = [
    [840, 171, 28],
    [850, 169, 46],
    [864, 163, 32],
    [876, 160, 58],
    [892, 156, 41],
    [906, 151, 68],
    [915, 152, 31],
    [928, 147, 55],
    [950, 138, 88],
    [972, 137, 58],
    [984, 140, 94],
    [1000, 134, 124],
  ]
  return (
    <svg
      class="ol-lake"
      aria-hidden="true"
      viewBox="0 0 1000 210"
      fill="none"
      preserveAspectRatio="none"
    >
      <defs>
        <linearGradient id="ol-sky" x2="0" y2="1">
          <stop stop-color="#9fd6ff" />
          <stop offset=".65" stop-color="#e4f6ff" />
          <stop offset="1" stop-color="#fff5dc" />
        </linearGradient>
        <linearGradient id="ol-ridge" x2=".18" y2="1">
          <stop stop-color="#4693e4" />
          <stop offset="1" stop-color="#a4dbfa" />
        </linearGradient>
        <linearGradient id="ol-shadow" x2=".35" y2="1">
          <stop stop-color="#2565c4" />
          <stop offset="1" stop-color="#62b4ee" />
        </linearGradient>
        <linearGradient id="ol-water" x2=".15" y2="1">
          <stop stop-color="#baf2ff" />
          <stop offset="1" stop-color="#65bbf5" />
        </linearGradient>
        <linearGradient id="ol-rock" x2=".9" y2=".7">
          <stop stop-color="#367dd2" />
          <stop offset="1" stop-color="#164691" />
        </linearGradient>
        <linearGradient id="ol-sail" x2=".9" y2="1">
          <stop stop-color="#ffca57" />
          <stop offset="1" stop-color="#ff6936" />
        </linearGradient>
        <radialGradient id="ol-sun">
          <stop stop-color="#fff9d4" />
          <stop offset="1" stop-color="#fffcda" stop-opacity="0" />
        </radialGradient>
        <path
          id="ol-pine"
          d="M0 0l-5 26 3-2-8 20 5-2-9 22 6-3-10 21 6-2-9 17 19-3v6h4v-6l19 3-10-18 7 3-10-22 6 4-9-23 6 3-9-21 3 3z"
        />
        <path
          id="ol-gull"
          d="M-11-3Q-4-3 0 2Q3-4 10-6"
          stroke="#29629b"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </defs>
      <path fill="url(#ol-sky)" d="M0 0h1000v151H0z" />
      <circle cx="579" cy="85" r="128" fill="url(#ol-sun)" />
      <circle cx="579" cy="85" r="37" fill="#fffdf2" />
      <g fill="white">
        <path
          opacity=".65"
          d="M770 40q11-7 36-6 12-17 32-10 20-22 56-7 14-4 32 7l74 2v17zM297 61q41-6 77-6 13-10 23-6 26-21 55-5 29 0 36 9l47 5z"
        />
        <path
          opacity=".55"
          d="M452 73l123-5 47 4-81 2zM678 56l63-4 36 2-18 3zM820 31l137-6 43-7v13z"
        />
      </g>
      <path
        fill="#bbddf7"
        d="M0 119l274-22 51-19 49 13 23-5 31 10 57-13 51 19 41 9 57-21 24 10 38-16 40 12 36-14 57-2 73 19 98-5v62H100z"
      />
      <path
        fill="#8dc7f6"
        d="M140 104l96-21 44-5 54-22 27 14 10-1 43 22 27 8 41 22 47 8 52-14 46-19 13 2 19-11 21 12 48-27 12 6 19-14 74 29 167-19v79H140z"
      />
      <path
        fill="url(#ol-ridge)"
        d="M390 145l77-21 72 9 76-13 57-19 46-27 28-10 52-39 27 18 13 2 25 19 11-3 24 16 52-16 50 7v91H390z"
      />
      <path
        fill="#4089db"
        d="M798 25l27 18 13 2 25 19 11-3 24 16 52-16 50 7v40L917 91l-28 2-44-12-39-34 2 13-25-10z"
      />
      <path
        fill="#eaf8ff"
        d="M688 92l30-18 28-10 52-39 27 18 13 2 25 19-32-14-11 2-17-13 4 8-15-5-24 23 6-14-30 24 4-6-17 7z"
      />
      <path
        fill="#bcdefd"
        d="M798 25l-10 18 5-3-11 20-12 10 10-16 5-14zM749 70l-31 31 21-15-2 7 32-30-17 12zM821 53l21 22-18-11-11-13z"
      />
      <path
        fill="url(#ol-shadow)"
        d="M560 148l48-8 42-10 41-7 45-18 34-20 19-4 10-6 35-6 50 11 14 5 102-40v115z"
      />
      <path
        fill="url(#ol-ridge)"
        d="M0 148V70l324 12 45 24 23-1 51 19 45 7 70 14z"
      />
      <path fill="#5ba8e8" d="M0 147V78l269 13 35 18 39 3 26 13 46 6 66 16z" />
      <path
        fill="#307fd5"
        d="M626 150l81-15 38-9 50-16 24-11 31-3 54-16 27 5 69-25v99z"
      />
      <path fill="#2468ba" d="M702 150l109-21 34-14 39-4 52-23 64-16v86z" />
      <path fill="url(#ol-water)" d="M0 147h1000v63H0z" />
      <path
        fill="#4495df"
        opacity=".43"
        d="M639 148h361v62H860l-36-10 32-1-64-8 23-4-94-11 49-3-86-5 41-7zM252 148h218l-76 8 32 3-57 12-53 7z"
      />
      <path
        fill="white"
        opacity=".78"
        d="M392 148h297l-117 3zm115 7h104l-46 3zm22 9l74-2 18 2-50 2zm7 6l53 1-20 2zm-19 16l105-3-57 4zm39-10l58 2-65 1zm-102-9l54 1-16 1h-40zm-60 27l72-2 12 2zm228-35l77-1-47 3zm26 21l60 2h-55zm-54 18l84-2-34 3zm154-19l67 1-25 2zm-328 22l140-2-77 4z"
      />
      <g>
        <path fill="#2363af" d="M862 149l51-16 87-19v49l-158-2-61-6z" />
        <For each={pines}>
          {([x, y, h]) => (
            <use
              href="#ol-pine"
              fill="#235ca6"
              transform={`translate(${x - 43} ${y - h * 0.65 - 12}) scale(${h * 0.0065})`}
            />
          )}
        </For>
        <path
          fill="url(#ol-rock)"
          d="M1000 114L953 125l-38 17-39 11-22 10-37 4-16 6 96 5-21 3 75 6 49 1z"
        />
        <For each={pines}>
          {([x, y, h]) => (
            <use
              href="#ol-pine"
              fill="#194d95"
              transform={`translate(${x} ${y - h}) scale(${h * 0.01})`}
            />
          )}
        </For>
        <path fill="#143d7a" d="M901 173l17-6 12-1 14-12 28-6 28-8v45z" />
        <path
          fill="#337acc"
          opacity=".65"
          d="M805 176l195 11v23h-70l49-6-95-6 76-2-121-11 37-1z"
        />
      </g>
      <g class="ol-sail" transform="translate(675 169)">
        <path
          fill="#ffc975"
          opacity=".6"
          d="M-14 4h26L4 9l9 2-20 4 10 1-8 4 1-9z"
        />
        <path fill="white" d="M-45 1l88-1-14 2h-59z" />
        <path stroke="#184c7a" stroke-width="1.5" d="M0-48V0" />
        <path fill="url(#ol-sail)" d="M-2-47Q-17-29-21-7L-2-5z" />
        <path fill="#fff" d="M2-38Q12-25 17-7L2-5z" />
        <path fill="#ff7147" d="M-1-49l-9 3 9 2z" />
        <path fill="#163c69" d="M-24-3h46l-6 5h-33z" />
      </g>
      <use href="#ol-gull" transform="translate(475 36) rotate(9) scale(.88)" />
      <use
        href="#ol-gull"
        transform="translate(500 48) rotate(-7) scale(.57)"
      />
      <use
        href="#ol-gull"
        transform="translate(520 28) rotate(11) scale(.65)"
      />
    </svg>
  )
}
