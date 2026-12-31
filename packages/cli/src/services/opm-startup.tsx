/** @jsxImportSource @opentui/solid */
import { logo } from "@opencode/tui/logo"
import type { TuiTerminalHandoff } from "@opencode/tui"
import {
  BoxRenderable,
  CliRenderEvents,
  createCliRenderer,
  RGBA,
  TextAttributes,
  TextRenderable,
  type CliRenderer,
  type CliRendererFrameEvent,
  type KeyEvent,
  type PasteEvent,
  type TextOptions,
} from "@opentui/core"
import { render, useKeyboard, useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import { stripVTControlCharacters } from "node:util"
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"

// The built-in OpenCode dark base, text, action.primary.focused and feedback.warning
// colors. Startup deliberately does not load theme discovery or TUI providers.
const palette = {
  background: "#080808",
  text: "#ffffff",
  muted: "#808080",
  focusBackground: "#23344b",
  focusText: "#ffffff",
  warning: "#f5a742",
}

const options = [
  { label: "Quit", choice: "quit" },
  { label: "Launch stock", choice: "stock" },
  { label: "Switch to OPM", choice: "confirm" },
] as const
const confirmation = [
  { label: "Go back", choice: "back" },
  { label: "Confirm switch", choice: "switch" },
] as const
const warning = "Switching can interrupt active work and disconnect clients."

export type Choice = "quit" | "stock" | "switch"
export type Conflict = {
  readonly pid: number
  readonly version: string
  /** Optional verified foreground session count; does not inventory all work or clients. */
  readonly activeSessions?: number
}
const stages = {
  checking: "Checking the local service…",
  waiting: "Waiting for the local service…",
  launching: "Launching OPM…",
  switching: "Switching from stock OpenCode to OPM…",
  loading: "Opening the terminal interface…",
} as const
export type Stage = keyof typeof stages
export type StartupProgress =
  | { readonly type: "stage"; readonly stage: Stage }
  | { readonly type: "service"; readonly message: string }
  | { readonly type: "terminal"; readonly message: string }

export type StartupHost = {
  readonly renderer: CliRenderer
  readonly root: BoxRenderable
  readonly signal: AbortSignal
  text(options: TextOptions): TextRenderable
  onKey(handler: (event: KeyEvent) => void): () => void
  onResize(handler: (width: number, height: number) => void): () => void
  onFrame(fps: number, handler: (deltaTime: number) => void): () => void
  onProgress(handler: (event: StartupProgress) => void): () => void
  onCleanup(cleanup: () => void): void
}

export type StartupScreenHandle = {
  progress(event: Exclude<StartupProgress, { type: "stage" }>): void
}

export type Handle = {
  progress(stage: Stage): void
  status(message: string): void
  choose(conflict: Conflict): Promise<Choice>
  takeover(mount: (host: StartupHost) => void | Promise<void>): Promise<StartupScreenHandle>
  handoff(): TuiTerminalHandoff
  close(): Promise<void>
}

export async function open({ intro = true }: { intro?: boolean } = {}): Promise<Handle> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("OPM startup requires an interactive terminal.")
  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    useKittyKeyboard: { events: true },
    useMouse: false,
    autoFocus: false,
    openConsoleOnError: false,
    exitOnCtrlC: false,
    consoleMode: "disabled",
    backgroundColor: palette.background,
  })
  const [stage, progress] = createSignal<Stage>("checking")
  const [status, setStatus] = createSignal("")
  const [conflict, show] = createSignal<Conflict>()
  let pending: PromiseWithResolvers<Choice> | undefined
  let switching = false
  let active: ReturnType<typeof loaderSurface> | undefined
  let transferred = false
  let closing = false
  let failure: Error | undefined

  function releaseScreen() {
    const screen = active
    active = undefined
    screen?.dispose()
  }
  const fail = (cause: unknown) => {
    failure ??= cause instanceof Error ? cause : new Error(String(cause))
    pending?.reject(failure)
    pending = undefined
    if (!renderer.isDestroyed) renderer.destroy()
    return failure
  }
  const onRenderError = (event: { error: Error }) => fail(event.error)
  const onDestroy = () => {
    releaseScreen()
    if (!closing) fail(new Error("OPM startup terminal closed unexpectedly."))
  }
  renderer.on(CliRenderEvents.RENDER_ERROR, onRenderError)
  renderer.once(CliRenderEvents.DESTROY, onDestroy)
  // Observe native errors even when a service operation is in flight; close() surfaces them.
  void renderer.closed.catch((error) => {
    if (!transferred) fail(error)
  })
  const check = () => {
    if (failure) throw failure
    if (closing || renderer.isDestroyed) throw new Error("OPM startup terminal is closed.")
  }
  const select = (choice: Choice) => {
    if (!pending) return
    pending.resolve(choice)
    pending = undefined
    show(undefined)
  }
  const [view, setView] = createSignal<(() => JSX.Element) | undefined>(
    intro ? () => <StartupScreen stage={stage()} status={status()} conflict={conflict()} select={select} /> : undefined,
  )
  try {
    check()
    const frame = new Promise<void>((resolve) => renderer.once(CliRenderEvents.FRAME, resolve))
    // Keep one public Solid root for the terminal lifetime; only its keyed branch changes.
    await render(
      () => (
        <Show when={view()} keyed>
          {(body) => body()}
        </Show>
      ),
      renderer,
    )
    renderer.requestRender()
    await Promise.race([frame, renderer.closed])
    check()
  } catch (error) {
    fail(error)
    await renderer.closed.catch(() => {})
    throw error
  }
  return {
    progress(next) {
      check()
      setStatus("")
      progress(next)
      active?.progress({ type: "stage", stage: next })
    },
    status(message) {
      check()
      setStatus(cleanStatus(message))
    },
    async choose(owner) {
      check()
      if (active || switching || transferred) throw new Error("OPM no longer owns the startup choice screen.")
      if (pending) throw new Error("OPM is already waiting for a service choice.")
      const decision = Promise.withResolvers<Choice>()
      pending = decision
      show(owner)
      return decision.promise
    },
    async takeover(mount) {
      check()
      if (switching || active || transferred || pending) throw new Error("OPM startup ownership is not available.")
      switching = true
      try {
        setView(undefined)
        const screen = loaderSurface(renderer, fail)
        active = screen
        await Promise.race([Promise.resolve(mount(screen.host)), renderer.closed])
        check()
        await nextFrame(renderer)
        check()
        return {
          progress(event) {
            screen.progress({ ...event, message: cleanStatus(event.message) })
          },
        }
      } catch (error) {
        const failed = fail(error)
        await renderer.closed.catch(() => {})
        throw failed
      } finally {
        switching = false
      }
    },
    handoff() {
      check()
      if (switching || pending || transferred) throw new Error("OPM startup handoff is not available.")
      return {
        renderer,
        mode: renderer.themeMode,
        complete() {},
        mount(app) {
          check()
          if (transferred) throw new Error("OPM startup handoff has already been used.")
          releaseScreen()
          check()
          renderer.off(CliRenderEvents.RENDER_ERROR, onRenderError)
          renderer.off(CliRenderEvents.DESTROY, onDestroy)
          transferred = true
          setView(() => app)
        },
      }
    },
    async close() {
      if (transferred) return
      closing = true
      select("quit")
      releaseScreen()
      if (!renderer.isDestroyed) renderer.destroy()
      await renderer.closed
      if (failure) throw failure
    },
  }
}

function cleanStatus(message: string) {
  return stripVTControlCharacters(message)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim()
    .slice(0, 160)
}

async function nextFrame(renderer: CliRenderer) {
  const after = renderer.frameId
  const frame = Promise.withResolvers<void>()
  const listener = (event: CliRendererFrameEvent) => {
    if (event.frameId > after) frame.resolve()
  }
  renderer.on(CliRenderEvents.FRAME, listener)
  try {
    renderer.requestRender()
    await Promise.race([frame.promise, renderer.closed])
  } finally {
    renderer.off(CliRenderEvents.FRAME, listener)
  }
}

function loaderSurface(renderer: CliRenderer, fail: (cause: unknown) => void) {
  const root = new BoxRenderable(renderer, {
    position: "absolute",
    left: 0,
    top: 0,
    width: "100%",
    height: "100%",
    flexDirection: "column",
    backgroundColor: palette.background,
    overflow: "hidden",
  })
  const controller = new AbortController()
  const cleanups = new Set<() => void>()
  const keys = new Set<(event: KeyEvent) => void>()
  const progress = new Set<(event: StartupProgress) => void>()
  const live = () => !controller.signal.aborted && !renderer.isDestroyed
  const guard = (fn: () => void) => {
    if (!live()) return
    try {
      fn()
    } catch (error) {
      fail(error)
    }
  }
  function own(cleanup: () => void) {
    if (!live()) cleanup()
    else cleanups.add(cleanup)
    return () => {
      if (cleanups.delete(cleanup)) cleanup()
    }
  }
  const onKey = (event: KeyEvent) => {
    guard(() => {
      for (const handler of keys) handler(event)
      if (event.eventType === "press" && event.ctrl && event.name === "c" && !event.defaultPrevented)
        fail(new Error("OPM startup cancelled."))
    })
    event.preventDefault()
    event.stopPropagation()
  }
  const onPaste = (event: PasteEvent) => {
    event.preventDefault()
    event.stopPropagation()
  }
  renderer.root.add(root)
  renderer.keyInput.prependListener("keypress", onKey)
  renderer.keyInput.prependListener("keyrelease", onKey)
  renderer.keyInput.prependListener("paste", onPaste)
  own(() => {
    renderer.keyInput.off("keypress", onKey)
    renderer.keyInput.off("keyrelease", onKey)
    renderer.keyInput.off("paste", onPaste)
    root.destroyRecursively()
  })
  const host: StartupHost = {
    renderer,
    root,
    signal: controller.signal,
    text(options) {
      if (!live()) throw new Error("OPM loader startup surface is closed.")
      const text = new TextRenderable(renderer, options)
      root.add(text)
      return text
    },
    onKey(handler) {
      if (live()) keys.add(handler)
      return own(() => keys.delete(handler))
    },
    onResize(handler) {
      if (!live()) return () => {}
      const resize = (width: number, height: number) => guard(() => handler(width, height))
      renderer.on(CliRenderEvents.RESIZE, resize)
      return own(() => renderer.off(CliRenderEvents.RESIZE, resize))
    },
    onFrame(fps, handler) {
      if (!live()) return () => {}
      return own(renderer.onAnimationTick(fps, (deltaTime) => guard(() => handler(deltaTime))))
    },
    onProgress(handler) {
      if (live()) progress.add(handler)
      return own(() => progress.delete(handler))
    },
    onCleanup: own,
  }
  return {
    host,
    progress(event: StartupProgress) {
      guard(() => {
        for (const handler of progress) handler(event)
      })
    },
    dispose() {
      controller.abort()
      let error: unknown
      for (const cleanup of [...cleanups].reverse()) {
        if (!cleanups.delete(cleanup)) continue
        try {
          cleanup()
        } catch (cause) {
          error ??= cause
        }
      }
      if (error !== undefined) fail(error)
    },
  }
}

function StartupScreen(props: { stage: Stage; status: string; conflict?: Conflict; select: (choice: Choice) => void }) {
  const dimensions = useTerminalDimensions()
  const fits = () => dimensions().width >= 44 && dimensions().height >= 14
  const [confirm, setConfirm] = createSignal(false)
  createEffect(() => {
    if (!props.conflict) setConfirm(false)
  })
  const escape = () => (confirm() && fits() ? "Esc Back" : "Esc Quit")
  return (
    <box
      width="100%"
      height="100%"
      justifyContent={props.conflict ? "flex-start" : "center"}
      alignItems="center"
      backgroundColor={palette.background}
    >
      <box
        width="100%"
        maxWidth={66}
        height={props.conflict ? Math.max(0, dimensions().height - 1) : undefined}
        justifyContent={props.conflict ? "center" : undefined}
        overflow={props.conflict ? "hidden" : undefined}
        paddingX={1}
        flexDirection="column"
        alignItems="center"
        gap={1}
      >
        <Show
          when={dimensions().width >= 44 && dimensions().height >= 14}
          fallback={
            <text fg={palette.text} attributes={TextAttributes.BOLD}>
              OpenCode
            </text>
          }
        >
          <box alignItems="center">
            <For each={logo.left}>
              {(line, index) => (
                <box flexDirection="row" gap={1}>
                  <LogoLine line={line} color={palette.muted} />
                  <LogoLine line={logo.right[index()]} color={palette.text} />
                </box>
              )}
            </For>
          </box>
        </Show>
        <Show
          when={props.conflict}
          fallback={
            <>
              <text fg={palette.text}>{stages[props.stage]}</text>
              <Show when={props.status}>
                <text width="100%" height={1} truncate fg={palette.muted}>
                  {props.status}
                </text>
              </Show>
            </>
          }
        >
          {(owner) => (
            <box width="100%" flexDirection="column" alignItems="center">
              <ConflictPrompt owner={owner()} select={props.select} confirm={confirm()} setConfirm={setConfirm} />
            </box>
          )}
        </Show>
      </box>
      <Show when={props.conflict}>
        <KeyFooter
          hints={fits() ? ["←/→ Move", "Enter Select", escape()] : ["q Quit"]}
          essential={fits() ? ["Enter Select", escape()] : ["q Quit"]}
        />
      </Show>
    </box>
  )
}

/** Keep whole hints on screen, preferring actions over optional navigation in narrow terminals. */
export function keyLegend(width: number, hints: readonly string[], essential: readonly string[]) {
  for (let index = 0; index <= hints.length - essential.length; index++) {
    const line = hints.slice(index).join("   ")
    if (Bun.stringWidth(line) <= width) return line
  }
  const dismiss = essential.at(-1) ?? ""
  return Bun.stringWidth(dismiss) <= width ? dismiss : ""
}

export function KeyFooter(props: { hints: readonly string[]; essential?: readonly string[] }) {
  const dimensions = useTerminalDimensions()
  return (
    <text
      position="absolute"
      bottom={0}
      left={0}
      width="100%"
      height={1}
      fg={palette.muted}
      textAlign="center"
      wrapMode="none"
    >
      {keyLegend(dimensions().width, props.hints, props.essential ?? props.hints)}
    </text>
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

function ConflictPrompt(props: {
  owner: Conflict
  select: (choice: Choice) => void
  confirm: boolean
  setConfirm: (next: boolean) => void
}) {
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const fits = () => dimensions().width >= 44 && dimensions().height >= 14
  const [selected, setSelected] = createSignal(0)
  const menu = () => (props.confirm ? confirmation : options)
  const identity = () => `PID ${props.owner.pid} · version ${props.owner.version}`
  const title = () => (props.confirm ? "Stop this stock service and switch to OPM?" : "Stock OpenCode is running")
  let paintAfter = renderer.frameId
  let painted = false
  const invalidate = () => {
    // A frame already in flight cannot have drawn the new menu or focus.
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
    dimensions()
    invalidate()
  })
  const changeMenu = (next: boolean) => {
    props.setConfirm(next)
    setSelected(0)
    invalidate()
  }
  useKeyboard((key) => {
    if (key.eventType !== "press" || key.repeated) return
    if (key.ctrl && key.name === "c") return props.select("quit")
    if (key.ctrl || key.meta || key.shift || key.option || key.super || key.hyper) return
    if (key.name === "q") return props.select("quit")
    if (key.name === "escape") {
      if (props.confirm) return changeMenu(false)
      return props.select("quit")
    }
    if (!fits() || !painted) return
    if (key.name === "left" || key.name === "right") {
      const next = Math.max(0, Math.min(menu().length - 1, selected() + (key.name === "left" ? -1 : 1)))
      if (next === selected()) return
      setSelected(next)
      invalidate()
      return
    }
    if (key.name !== "return") return
    const choice = menu()[selected()].choice
    if (choice === "confirm") return changeMenu(true)
    if (choice === "back") return changeMenu(false)
    props.select(choice)
  })
  return (
    <Show when={fits()} fallback={<text fg={palette.text}>Resize to 44×14 to choose, or press q to quit.</text>}>
      <text width="100%" textAlign="center" fg={palette.text} attributes={TextAttributes.BOLD}>
        {title()}
      </text>
      <text width="100%" textAlign="center" fg={palette.muted} wrapMode="char">
        {identity()}
      </text>
      <Show when={props.owner.activeSessions !== undefined}>
        <text width="100%" textAlign="center" fg={palette.muted}>
          Active foreground sessions observed: {props.owner.activeSessions}
        </text>
      </Show>
      <text width="100%" marginTop={1} textAlign="center" fg={palette.warning} attributes={TextAttributes.BOLD}>
        {warning}
      </text>
      <box
        flexDirection="row"
        width={menu().reduce((width, option) => width + option.label.length + 4, -2)}
        height={1}
        gap={2}
      >
        <For each={menu()}>
          {(option, index) => (
            <box
              width={option.label.length + 2}
              flexShrink={0}
              paddingX={1}
              backgroundColor={index() === selected() ? palette.focusBackground : undefined}
            >
              <text fg={index() === selected() ? palette.focusText : palette.text} wrapMode="none">
                {option.label}
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

export * as OpmStartup from "./opm-startup"
