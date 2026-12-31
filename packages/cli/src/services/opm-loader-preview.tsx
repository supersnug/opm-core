/** @jsxImportSource @opentui/solid */
import { logo } from "@opencode/tui/logo"
import {
  CliRenderEvents,
  createCliRenderer,
  RGBA,
  TextAttributes,
  type CliRendererFrameEvent,
  type ScrollBoxRenderable,
} from "@opentui/core"
import { render, useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { KeyFooter, keyLegend } from "./opm-startup"

export type DisplayGroup = {
  readonly id: string
  readonly representative: string
  readonly duplicates: readonly string[]
}

export type DisplayData =
  | { readonly kind: "missing"; readonly searched: readonly string[]; readonly canRetry?: boolean }
  | {
      readonly kind: "incomplete"
      readonly groups: readonly DisplayGroup[]
      readonly problems: readonly { readonly path: string; readonly reason: string }[]
      readonly canRetry?: boolean
    }
  | { readonly kind: "found"; readonly groups: readonly [DisplayGroup, ...DisplayGroup[]] }

export type Action = { action: "dismiss" } | { action: "retry" } | { action: "selected"; groupId: string }

// The same fixed startup tokens as opm-startup: base, text, focused action and warning.
const palette = {
  background: "#080808",
  text: "#ffffff",
  muted: "#808080",
  focusBackground: "#23344b",
  focusText: "#ffffff",
  warning: "#f5a742",
}

/** Show one inert inventory preview; resolve only once the terminal has been restored. */
export async function show(data: DisplayData): Promise<Action> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("OPM loader preview requires an interactive terminal.")
  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    useKittyKeyboard: { events: true },
    useMouse: false,
    openConsoleOnError: false,
    exitOnCtrlC: false,
    consoleMode: "disabled",
    backgroundColor: palette.background,
  })
  const decision = Promise.withResolvers<Action>()
  const result = Promise.race([
    decision.promise,
    renderer.closed.then(() => {
      throw new Error("OPM loader preview terminal closed unexpectedly.")
    }),
  ])
  let failure: unknown
  renderer.on(CliRenderEvents.RENDER_ERROR, ({ error }) => {
    failure ??= error
    if (!renderer.isDestroyed) renderer.destroy()
  })
  // A renderer error may settle the race before Solid has finished mounting.
  void result.catch(() => {})
  try {
    await render(() => <Preview data={data} complete={decision.resolve} />, renderer)
    return await result
  } finally {
    if (!renderer.isDestroyed) renderer.destroy()
    await renderer.closed
    if (failure) throw failure
  }
}

/** Production chooser: use the same path list, but select immediately and do not show the preview's summary. */
export function LoaderGroupPicker(props: {
  groups: readonly [DisplayGroup, DisplayGroup, ...DisplayGroup[]]
  complete: (action: Action) => void
}) {
  return <Preview data={{ kind: "found", groups: props.groups }} complete={props.complete} immediate />
}

function Preview(props: { data: DisplayData; complete: (action: Action) => void; immediate?: boolean }) {
  const data = props.data
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const fits = () => dimensions().width >= 44 && dimensions().height >= 14
  const groups = data.kind === "missing" ? [] : data.groups
  const choosing = data.kind === "found" && groups.length > 1
  const canRetry = data.kind !== "found" && data.canRetry === true
  const [cursor, setCursor] = createSignal(0)
  const [retry, setRetry] = createSignal(false)
  const [picked, setPicked] = createSignal<number | undefined>(data.kind === "found" && !choosing ? 0 : undefined)
  const picker = () => choosing && picked() === undefined
  const title = () => {
    if (data.kind === "missing") return "No OPM loader found"
    if (data.kind === "incomplete") return "OPM loader scan incomplete"
    const selected = picked()
    return selected === undefined ? "Multiple OPM loaders found" : `Selected group ${selected + 1} of ${groups.length}`
  }
  const rows = createMemo(() => {
    if (data.kind === "missing")
      return [
        { text: "No loader was found in the checked locations." },
        ...data.searched.map((path) => ({ text: plain(path) })),
      ]
    if (data.kind === "incomplete")
      return [
        { text: "Some locations could not be checked. No loader was selected." },
        ...data.problems.map((problem) => ({ text: `${plain(problem.path)}: ${plain(problem.reason)}` })),
        ...groups.map((group) => ({ text: `Known representative: ${plain(group.representative)}` })),
      ]
    const selected = picked()
    if (selected === undefined) return groups.map((group) => ({ text: plain(group.representative) }))
    const group = groups[selected]
    const copies = group.duplicates.length
    return [
      ...(!choosing && copies
        ? [{ text: `Identical copies: ${copies} other ${copies === 1 ? "location" : "locations"}.`, warning: true }]
        : []),
      { text: `Representative: ${plain(group.representative)}` },
    ]
  })
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const [measurement, setMeasurement] = createSignal<{
    items: ReturnType<typeof rows>
    size: ReturnType<typeof dimensions>
    height: number
    oversizedIndex?: number
  }>()
  const measured = () => {
    const value = measurement()
    return value?.items === rows() && value.size === dimensions() ? value : undefined
  }
  const longRow = () => measured()?.oversizedIndex === cursor()
  const paneLimit = () => Math.min(8, dimensions().height - 9)
  const paneHeight = () => Math.min(paneLimit(), measured()?.height ?? paneLimit())
  const scrolls = () => (measured()?.height ?? 0) > paneHeight()
  const essential = () =>
    !fits()
      ? ["q Close"]
      : [
          picker() || canRetry ? "Enter Select" : picked() === undefined ? "Enter Close" : "Enter Done",
          choosing && !picker() ? "Esc Back" : "Esc Close",
        ]
  const hints = () => {
    if (!fits()) return essential()
    if (picker()) return ["↑/↓ Move", ...(longRow() ? ["PgUp/PgDn Path"] : []), ...essential()]
    return [...(canRetry ? ["←/→ Move"] : []), ...(scrolls() ? ["↑/↓ Scroll"] : []), ...essential()]
  }
  let paintAfter = renderer.frameId
  let painted = false
  const invalidate = () => {
    // Buffering Enter with a navigation key must not activate a preview that has not been painted.
    paintAfter = renderer.frameId
    painted = false
    renderer.requestRender()
  }
  const onFrame = (event: CliRendererFrameEvent) => {
    if (event.frameId > paintAfter) painted = true
  }
  renderer.on(CliRenderEvents.FRAME, onFrame)
  onCleanup(() => renderer.off(CliRenderEvents.FRAME, onFrame))
  createEffect(() => {
    const size = dimensions()
    const items = rows()
    const index = cursor()
    const choosingRow = picker()
    const pane = scroll()
    invalidate()
    if (!fits() || !pane || pane.isDestroyed) return
    pane.afterLayout(() => {
      if (rows() !== items || dimensions() !== size || cursor() !== index) return
      const children = pane.getChildren()
      const height = children.reduce((sum, row) => sum + row.height, 0)
      const row = choosingRow ? children[index] : undefined
      const oversized = !!row && row.height > paneLimit()
      setMeasurement({ items, size, height, oversizedIndex: oversized ? index : undefined })
      if (row) pane.scrollChildIntoView(row, { align: oversized ? "start" : "nearest" })
    })
  })
  const changeScreen = (selected?: number) => {
    const pane = scroll()
    if (pane && !pane.isDestroyed) pane.scrollTo(0)
    setPicked(selected)
    invalidate()
  }
  useKeyboard((key) => {
    if (key.eventType !== "press" || key.repeated) return
    if (key.ctrl && key.name === "c") return props.complete({ action: "dismiss" })
    if (key.ctrl || key.meta || key.shift || key.option || key.super || key.hyper) return
    if (key.name === "q") return props.complete({ action: "dismiss" })
    const selected = picked()
    if (key.name === "escape") {
      if (fits() && choosing && selected !== undefined) return changeScreen()
      return props.complete({ action: "dismiss" })
    }
    if (!fits() || !painted) return
    const pane = scroll()
    const arrow = key.name === "up" || key.name === "down"
    const page = key.name === "pageup" || key.name === "pagedown"
    const direction = key.name === "up" || key.name === "pageup" ? -1 : 1
    if (picker()) {
      if (arrow) {
        const next = Math.max(0, Math.min(groups.length - 1, cursor() + direction))
        if (next !== cursor()) {
          setCursor(next)
          invalidate()
        }
      }
      if (page && longRow() && pane) {
        const row = pane.getChildren()[cursor()]
        if (!row) return
        // A path larger than the viewport can be paged without hiding the active choice.
        const start = pane.scrollTop + row.y - pane.viewport.y
        const end = start + row.height - pane.viewport.height
        pane.scrollTo(Math.max(start, Math.min(end, pane.scrollTop + direction * pane.viewport.height)))
        invalidate()
      }
      if (key.name === "return") {
        if (props.immediate) return props.complete({ action: "selected", groupId: groups[cursor()].id })
        changeScreen(cursor())
      }
      return
    }
    if ((arrow || page) && scrolls()) return pane?.scrollBy(direction, page ? "viewport" : "step")
    if (canRetry && (key.name === "left" || key.name === "right")) {
      const next = key.name === "right"
      if (next !== retry()) {
        setRetry(next)
        invalidate()
      }
      return
    }
    if (key.name !== "return") return
    if (selected !== undefined) return props.complete({ action: "selected", groupId: groups[selected].id })
    props.complete({ action: retry() ? "retry" : "dismiss" })
  })
  return (
    <box width="100%" height="100%" alignItems="center" backgroundColor={palette.background}>
      <box
        width="100%"
        height={props.immediate ? Math.max(0, dimensions().height - 1) : "100%"}
        justifyContent="center"
        alignItems="center"
        overflow={props.immediate ? "hidden" : undefined}
      >
        <Show
          when={fits()}
          fallback={
            <box height="100%" justifyContent="center" alignItems="center" paddingX={1}>
              <text fg={palette.text} attributes={TextAttributes.BOLD}>
                OpenCode
              </text>
              <text fg={palette.text}>Resize to 44×14, or press q to close.</text>
            </box>
          }
        >
          <box width="100%" maxWidth={72} paddingX={1} flexDirection="column" alignItems="center">
            <box height={4} flexShrink={0} alignItems="center">
              <For each={logo.left}>
                {(line, index) => (
                  <box flexDirection="row" gap={1}>
                    <LogoLine line={line} color={palette.muted} />
                    <LogoLine line={logo.right[index()]} color={palette.text} />
                  </box>
                )}
              </For>
            </box>
            <text fg={data.kind === "found" ? palette.text : palette.warning} attributes={TextAttributes.BOLD}>
              {title()}
            </text>
            <scrollbox
              ref={setScroll}
              width="100%"
              height={paneHeight()}
              flexShrink={0}
              marginY={1}
              verticalScrollbarOptions={{ visible: false }}
            >
              <For each={rows()}>
                {(line, index) => (
                  <box
                    width="100%"
                    flexShrink={0}
                    paddingX={picker() ? 1 : 0}
                    backgroundColor={picker() && cursor() === index() ? palette.focusBackground : undefined}
                  >
                    <text
                      width="100%"
                      fg={"warning" in line ? palette.warning : palette.text}
                      wrapMode="char"
                      selectable={false}
                    >
                      {line.text}
                    </text>
                  </box>
                )}
              </For>
            </scrollbox>
            <Show when={!picker()}>
              <box height={1} flexShrink={0} flexDirection="row" gap={2}>
                <PreviewAction label={picked() === undefined ? "Close" : "Done"} focused={!retry()} />
                <Show when={canRetry}>
                  <PreviewAction label="Retry scan" focused={retry()} />
                </Show>
              </box>
            </Show>
            <Show when={!props.immediate}>
              <text fg={palette.muted} wrapMode="none">
                {keyLegend(Math.min(72, dimensions().width) - 2, hints(), essential())}
              </text>
            </Show>
          </box>
        </Show>
      </box>
      <Show when={props.immediate}>
        <KeyFooter hints={hints()} essential={essential()} />
      </Show>
    </box>
  )
}

function PreviewAction(props: { label: string; focused: boolean }) {
  return (
    <box
      width={props.label.length + 2}
      paddingX={1}
      backgroundColor={props.focused ? palette.focusBackground : undefined}
    >
      <text fg={props.focused ? palette.focusText : palette.text} wrapMode="none">
        {props.label}
      </text>
    </box>
  )
}

function plain(value: string) {
  // Filesystem strings are data; make control characters visible instead of interpreting them.
  return value.replace(
    /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
}

function LogoLine(props: { line: string; color: string }) {
  const ink = RGBA.fromHex(props.color)
  const base = RGBA.fromHex(palette.background)
  const shadow = RGBA.fromValues(
    base.r + (ink.r - base.r) / 4,
    base.g + (ink.g - base.g) / 4,
    base.b + (ink.b - base.b) / 4,
  )
  return (
    <text fg={ink} selectable={false} wrapMode="none">
      <For each={Array.from(props.line)}>
        {(char) => {
          if (char === "_") return <span style={{ bg: shadow }}> </span>
          if (char === "^") return <span style={{ bg: shadow }}>▀</span>
          if (char === "~") return <span style={{ fg: shadow }}>▀</span>
          return char
        }}
      </For>
    </text>
  )
}
