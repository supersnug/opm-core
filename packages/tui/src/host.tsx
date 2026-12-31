import type { SessionInfo } from "@opencode/client"
import {
  BoxRenderable,
  CliRenderEvents,
  RendererControlState,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
  type MouseEvent,
  type PasteEvent,
  type Renderable,
  type TextOptions,
} from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createRoot, createSignal, getOwner, onCleanup, onMount, runWithOwner, type ParentProps } from "solid-js"
import { useConfig } from "./config"
import { useData } from "./context/data"
import { InteractivityProvider } from "./context/interactivity"
import { Keymap } from "./context/keymap"
import type { LogSink } from "./context/log"
import { useRoute } from "./context/route"

export type TuiContribution = (host: TuiHost) => void

export type TuiLifecycleActions = {
  restartTui(): Promise<void>
  restartService(): Promise<void>
  stopService(): Promise<void>
}

export interface TuiHost {
  readonly renderer: CliRenderer
  readonly lifecycle?: TuiLifecycleActions
  animationsEnabled(): boolean
  activeSession(): { readonly id: string; readonly info: SessionInfo | undefined } | undefined
  registerCommand(command: TuiHostCommand): () => void
  onCleanup(cleanup: () => void): void
  readonly fullscreen: {
    push(mount: (view: TuiFullscreenView) => void, options?: { liveFade?: boolean }): () => void
  }
}

export interface TuiHostCommand {
  readonly id: string
  readonly title: string
  readonly group?: string
  readonly bind?: string
  readonly run: () => void | Promise<void>
}

export interface TuiFullscreenView {
  readonly root: BoxRenderable
  text(options: TextOptions): TextRenderable
  onKey(handler: (event: KeyEvent) => void): () => void
  /** Native pointer events that reach this view's root while it is topmost. */
  onMouse(handler: (event: MouseEvent) => void): () => void
  onResize(handler: (width: number, height: number) => void): () => void
  onFrame(fps: number, handler: (deltaTime: number) => void): () => void
  onCleanup(cleanup: () => void): void
  /** Active live-fade views only: 0 shows what is covered; 1 shows this view alone. */
  setFade(progress: number): void
  active(): boolean
  dismiss(): void
}

export function TuiHostBoundary(
  props: ParentProps<{ contribute?: TuiContribution; lifecycle?: TuiLifecycleActions; log: LogSink }>,
) {
  if (!props.contribute) return props.children
  return (
    <LiveHost contribute={props.contribute} lifecycle={props.lifecycle} log={props.log}>
      {props.children}
    </LiveHost>
  )
}

function LiveHost(props: ParentProps<{ contribute: TuiContribution; lifecycle?: TuiLifecycleActions; log: LogSink }>) {
  const renderer = useRenderer()
  const config = useConfig()
  const animationsEnabled = () => config.data.animations ?? true
  const keymap = Keymap.use()
  const route = useRoute()
  const data = useData()
  const owner = getOwner()!
  const report = (operation: string, error: unknown) => props.log("error", `TUI contribution ${operation}`, { error })
  const activation = createScope(report)
  const [covered, setCovered] = createSignal(false)
  const stack: {
    root: BoxRenderable
    paint: (visible: boolean) => boolean
    setFramesActive: (active: boolean) => void
    focus: Renderable | null
    resize: (width: number, height: number) => void
    key: (event: KeyEvent) => void
    dismiss: () => void
  }[] = []
  const top = () => stack.at(-1)
  let stock: BoxRenderable
  let stockFocus: Renderable | null = null
  let consoleVisible = false
  let popMode: (() => void) | undefined
  let pointerBarrierFrame: number | undefined

  function restoreMouse(frame?: { frameId: number }) {
    if (pointerBarrierFrame === undefined || (frame && frame.frameId <= pointerBarrierFrame)) return
    if (!renderer.isDestroyed && config.data.mouse && !renderer.useMouse) {
      try {
        renderer.useMouse = true
      } catch (error) {
        report("mouse capture restore failed", error)
        if (frame) return
      }
    }
    renderer.off(CliRenderEvents.FRAME, restoreMouse)
    pointerBarrierFrame = undefined
  }

  function blockMouseUntilPaint() {
    if (renderer.isDestroyed || renderer.controlState === RendererControlState.EXPLICIT_SUSPENDED) return
    if (!renderer.useMouse && pointerBarrierFrame === undefined) return
    // Mouse reports reach native hit-testing before prepended input handlers. Pause capture
    // until the new top (or stock) has painted, not merely until the tree has changed.
    try {
      if (renderer.useMouse) renderer.useMouse = false
    } catch (error) {
      report("mouse capture pause failed", error)
      return
    }
    if (pointerBarrierFrame === undefined) renderer.on(CliRenderEvents.FRAME, restoreMouse)
    pointerBarrierFrame = renderer.frameId
  }

  function paintStack() {
    // The native scene blends the overlay's draws over the still-live backdrop. Keep the backdrop
    // laid out even at opacity zero, so the session viewport never collapses.
    let visible = true
    for (let index = stack.length - 1; index >= 0; index--) visible = stack[index].paint(visible)
    stock.opacity = visible ? 1 : 0
  }

  function restore(previous: Renderable | null, parent: Renderable) {
    if (!previous || previous.isDestroyed || !within(previous, parent)) return
    previous.focus()
  }

  function dismissAll() {
    while (top()) top()!.dismiss()
  }

  function push(mount: (view: TuiFullscreenView) => void, options?: { liveFade?: boolean }) {
    if (activation.closed() || renderer.isDestroyed) return () => {}
    const scope = createScope(report)
    const liveFade = options?.liveFade === true
    let progress = liveFade && animationsEnabled() ? 0 : 1
    const layer = new BoxRenderable(renderer, {
      position: "absolute",
      left: 0,
      top: 0,
      width: "100%",
      height: "100%",
      overflow: "hidden",
      zIndex: 1,
      // Native drag hit-testing can exclude the captured node. Keep a fullscreen hit
      // target behind the view so that drop/up does not fall through to the stock tree.
      onMouse: mouse,
    })
    const root = new BoxRenderable(renderer, {
      position: "absolute",
      left: 0,
      top: 0,
      width: "100%",
      height: "100%",
      overflow: "hidden",
      backgroundColor: "black",
      flexDirection: "column",
      zIndex: 1,
      opacity: progress,
    })
    layer.add(root)
    const keys = new Set<(event: KeyEvent) => void>()
    const pointers = new Set<(event: MouseEvent) => void>()
    const resizes = new Set<(width: number, height: number) => void>()
    const frames = new Set<(active: boolean) => void>()
    scope.add(() => {
      keys.clear()
      pointers.clear()
      resizes.clear()
    })
    let lastWidth = renderer.width
    let lastHeight = renderer.height
    const frame = {
      root,
      paint(visible: boolean) {
        layer.visible = visible
        root.visible = visible
        if (!liveFade || !visible) return false
        if (!animationsEnabled()) progress = 1
        root.opacity = progress
        return progress < 1
      },
      setFramesActive(active: boolean) {
        for (const subscribe of frames) subscribe(active)
      },
      focus: null as Renderable | null,
      resize(width: number, height: number) {
        if (width === lastWidth && height === lastHeight) return
        lastWidth = width
        lastHeight = height
        guard("resize failed", () => {
          for (const resize of resizes) {
            if (top() !== frame) break
            resize(width, height)
          }
        })
      },
      key(event: KeyEvent) {
        guard("key handler failed", () => {
          for (const key of keys) {
            if (event.defaultPrevented || top() !== frame) break
            key(event)
          }
        })
      },
      dismiss() {
        const index = stack.indexOf(frame)
        if (index < 0) return
        const wasTop = top() === frame
        if (wasTop) blockMouseUntilPaint()
        stack.splice(index, 1)
        scope.close()
        try {
          layer.destroyRecursively()
        } catch (error) {
          report("root cleanup failed", error)
        }
        if (renderer.isDestroyed) return
        paintStack()
        if (!wasTop) return
        const next = top()
        if (next) {
          restore(next.focus, next.root)
          if (!activation.closed()) {
            next.setFramesActive(true)
            next.resize(renderer.width, renderer.height)
          }
          return
        }
        popMode?.()
        popMode = undefined
        setCovered(false)
        if (consoleVisible) renderer.console.show()
        restore(stockFocus, stock)
        stockFocus = null
      },
    }
    function mouse(event: MouseEvent) {
      if (
        event.target === layer ||
        top() !== frame ||
        pointerBarrierFrame !== undefined ||
        !renderer.useMouse ||
        !config.data.mouse
      ) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      guard("mouse handler failed", () => {
        for (const handler of pointers) {
          if (event.propagationStopped || top() !== frame) break
          handler(event)
        }
      })
    }
    function guard(operation: string, fn: () => void) {
      try {
        fn()
      } catch (error) {
        report(operation, error)
        frame.dismiss()
      }
    }

    const previous = top()
    blockMouseUntilPaint()
    if (previous) {
      previous.focus = renderer.currentFocusedRenderable
      previous.setFramesActive(false)
    } else {
      stockFocus = renderer.currentFocusedRenderable
      consoleVisible = renderer.console.visible
      renderer.console.hide()
      popMode = keymap.mode.push("tui.contribution")
    }
    stack.push(frame)
    guard("mount failed", () => {
      renderer.currentFocusedRenderable?.blur()
      renderer.clearSelection()
      setCovered(true)
      renderer.root.add(layer)
      paintStack()
      mount({
        root,
        text(options) {
          if (scope.closed()) throw new Error("Fullscreen view is already dismissed")
          const text = new TextRenderable(renderer, options)
          try {
            root.add(text)
          } catch (error) {
            text.destroy()
            throw error
          }
          return text
        },
        onKey: (handler) => (scope.closed() ? () => {} : subscribe(keys, handler)),
        onMouse: (handler) => (scope.closed() ? () => {} : subscribe(pointers, handler)),
        onResize: (handler) => (scope.closed() ? () => {} : subscribe(resizes, handler)),
        onFrame(fps, handler) {
          if (scope.closed()) return () => {}
          const interval = 1000 / fps
          if (!(interval > 0 && interval < Infinity))
            throw new RangeError(`fps must be positive and finite, got ${fps}`)
          let stop: (() => void) | undefined
          const toggle = (active: boolean) => {
            if (active) {
              stop ??= renderer.onAnimationTick(fps, (deltaTime) => {
                if (top() === frame) guard("frame handler failed", () => handler(deltaTime))
              })
              return
            }
            stop?.()
            stop = undefined
          }
          frames.add(toggle)
          toggle(top() === frame)
          return scope.add(() => {
            frames.delete(toggle)
            toggle(false)
          })
        },
        onCleanup: scope.add,
        setFade(value) {
          if (!liveFade || top() !== frame || !Number.isFinite(value)) return
          progress = Math.min(1, Math.max(0, value))
          paintStack()
        },
        active: () => top() === frame,
        dismiss: frame.dismiss,
      })
    })
    return frame.dismiss
  }

  const host: TuiHost = {
    renderer,
    ...(props.lifecycle ? { lifecycle: props.lifecycle } : {}),
    animationsEnabled,
    activeSession() {
      const current = route.data
      if (current.type !== "session" || current.sessionID === "dummy") return
      return { id: current.sessionID, info: data.session.get(current.sessionID) }
    },
    registerCommand(command) {
      if (activation.closed()) return () => {}
      const spec = {
        ...command,
        palette: true as const,
        run: (_input?: string, event?: KeyEvent) => {
          if (top() || activation.closed() || (event && keymap.mode.current() !== "base")) return false as const
          try {
            void Promise.resolve(command.run()).catch((error) => report(`command ${command.id} failed`, error))
          } catch (error) {
            report(`command ${command.id} failed`, error)
            // The stack was empty on entry, so these views belong to this synchronous invocation.
            dismissAll()
          }
        },
      }
      Keymap.validateCommands([spec])
      return runWithOwner(owner, () =>
        createRoot((dispose) => {
          const unregister = activation.add(dispose)
          Keymap.createLayer(() => ({ mode: "global", enabled: !covered(), commands: [spec] }))
          return unregister
        }),
      )!
    },
    onCleanup: activation.add,
    fullscreen: { push },
  }

  function paste(event: PasteEvent) {
    if (!top()) return
    event.preventDefault()
    event.stopPropagation()
  }
  function focus(value: Renderable | null) {
    const frame = top()
    if (!frame || !value || within(value, frame.root)) return
    // A route change can create a new prompt while the stock tree is covered.
    if (within(value, stock) && (!stockFocus || stockFocus.isDestroyed)) stockFocus = value
    value.blur()
  }
  function resize(width: number, height: number) {
    const frame = top()
    if (!frame) return
    blockMouseUntilPaint()
    frame.resize(width, height)
  }

  function deactivate() {
    activation.close(dismissAll)
  }
  onCleanup(() => {
    deactivate()
    restoreMouse()
  })
  onMount(() => {
    activation.add(
      keymap.intercept(
        "key",
        ({ event, consume }) => {
          const frame = top()
          if (!frame) return
          frame.key(event)
          if (
            top() === frame &&
            !event.defaultPrevented &&
            (event.name === "escape" || (event.ctrl && event.name === "c"))
          )
            frame.dismiss()
          consume()
        },
        { priority: 1_000 },
      ),
    )
    activation.add(keymap.intercept("key", ({ consume }) => top() && consume(), { priority: 1_000, release: true }))
    renderer.keyInput.prependListener("paste", paste)
    renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, focus)
    renderer.on(CliRenderEvents.RESIZE, resize)
    activation.add(() => {
      renderer.keyInput.off("paste", paste)
      renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, focus)
      renderer.off(CliRenderEvents.RESIZE, resize)
    })
    try {
      props.contribute(host)
    } catch (error) {
      report("activation failed", error)
      deactivate()
    }
  })

  return (
    <box width="100%" height="100%" ref={(value) => (stock = value)}>
      <InteractivityProvider enabled={!covered()}>{props.children}</InteractivityProvider>
    </box>
  )
}

function within(node: Renderable, ancestor: Renderable) {
  for (let item: Renderable | null = node; item; item = item.parent) {
    if (item === ancestor) return true
  }
  return false
}

function subscribe<T>(listeners: Set<T>, handler: T) {
  listeners.add(handler)
  return () => {
    listeners.delete(handler)
  }
}

function createScope(report: (operation: string, error: unknown) => void) {
  const cleanups = new Set<() => void>()
  let closed = false
  function run(cleanup: () => void) {
    try {
      cleanup()
    } catch (error) {
      report("cleanup failed", error)
    }
  }
  return {
    closed: () => closed,
    add(cleanup: () => void) {
      if (closed) run(cleanup)
      else cleanups.add(cleanup)
      return () => {
        if (cleanups.delete(cleanup)) run(cleanup)
      }
    },
    close(before?: () => void) {
      if (closed) return
      closed = true
      if (before) run(before)
      for (const cleanup of [...cleanups].reverse()) {
        if (cleanups.delete(cleanup)) run(cleanup)
      }
    },
  }
}
