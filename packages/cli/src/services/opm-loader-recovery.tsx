/** @jsxImportSource @opentui/solid */
export * as OpmLoaderRecovery from "./opm-loader-recovery"

import { logo } from "@opencode/tui/logo"
import {
  CliRenderEvents,
  createCliRenderer,
  RGBA,
  TextAttributes,
  type BoxRenderable,
  type CliRendererFrameEvent,
  type ScrollBoxRenderable,
} from "@opentui/core"
import { render, useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/solid"
import path from "node:path"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { LoaderGroupPicker, type DisplayGroup } from "./opm-loader-preview"
import { KeyFooter } from "./opm-startup"
import type { Candidate, Scan } from "./opm-loader-selection"
import type { Result as BackupResult } from "./opm-loader-backup"

export type Owner = {
  readonly pid: number
  readonly version: string
  readonly loaderFingerprint?: string
  /** A foreground session count observed on this verified owner, not a census of all work or clients. */
  readonly activeSessions?: number
}

export async function choose(scan: Scan): Promise<Candidate | undefined> {
  const dismiss = { result: undefined }
  if (scan.kind === "missing")
    return prompt(
      {
        title: "No OPM loader found",
        details: ["No loader was found in the configured locations."],
        options: [{ label: "Close", action: dismiss }],
      },
      dismiss,
    )
  if (scan.kind === "incomplete")
    return prompt(
      incomplete(
        [
          ...scan.problems.map((problem) => `${problem.path}: ${problem.reason}`),
          ...scan.groups.map((group) => `Known representative: ${group.representative.directory}`),
        ],
        dismiss,
      ),
      dismiss,
    )
  const picker = pickerScreen<Candidate | undefined>(scan, (candidate) => ({ result: candidate }), dismiss)
  return picker ? prompt(picker, dismiss) : scan.groups[0].representative
}

export async function consent(candidate: Candidate): Promise<boolean> {
  if (candidate.source !== "project") return true
  const deny = { result: false }
  return prompt(consentMenu(candidate, deny, { result: true }), deny)
}

export async function bootstrapFailure(input: {
  target: "service" | "terminal"
  directory: string
  detail?: string
}): Promise<void> {
  const dismiss = { result: undefined }
  await prompt(
    {
      title: "OPM loader bootstrap failed",
      details: [
        `The loader did not complete ${input.target} bootstrap.`,
        path.join(input.directory, "loader.ts"),
        ...(input.detail ? [input.detail] : []),
      ],
      options: [{ label: "Close", action: dismiss }],
    },
    dismiss,
  )
}

export type MismatchIntent =
  | { readonly action: "quit" }
  | { readonly action: "stop" }
  | { readonly action: "restart"; readonly loader: Candidate }

const backupFailure: Record<Exclude<BackupResult, "acknowledged-not-saved">, string> = {
  unsupported: "The backup request was not acknowledged: the service does not support it.",
  "unverified-owner": "The backup request was not acknowledged by the verified service.",
  refused: "The backup request was not acknowledged: the service refused it or could not be reached.",
  "timed-out": "The backup request was not acknowledged before the timeout.",
}

type MismatchInput = {
  owner: Owner
  scan: Scan
  backup: () => Promise<BackupResult>
  raced?: boolean
  /** Service-free validation. Return undefined on success or a safe diagnostic on failure. */
  preflight: (candidate: Candidate) => Promise<string | undefined>
}

export function mismatch(input: MismatchInput): Promise<MismatchIntent> {
  const quit = { result: { action: "quit" } } as const
  return prompt(
    {
      loading: "Backing up OPM data…",
      load: async () => mismatchMenu(input, await input.backup(), quit),
    },
    quit,
  )
}

function mismatchMenu(input: MismatchInput, backup: BackupResult, quit: Outcome<MismatchIntent>): Menu<MismatchIntent> {
  const validate = (loader: Candidate, success: Action<MismatchIntent>) => ({
    async check() {
      const problem = await Promise.resolve()
        .then(() => input.preflight(loader))
        .catch(() => "Cannot revalidate the selected OPM loader.")
      return problem === undefined ? success : { next: incomplete([`${loader.directory}: ${problem}`], quit) }
    },
  })
  const replacement = (loader: Candidate): Action<MismatchIntent> => {
    const confirm = validate(loader, {
      next: {
        title: "Confirm restarting the service",
        warning: interruption,
        details: [...ownerDetails(input.owner), `New loader: ${loader.directory}`],
        options: [
          { label: "Cancel restart", action: quit },
          { label: "Confirm restart", action: validate(loader, { result: { action: "restart", loader } }) },
        ],
      },
    })
    if (loader.source === "project") return { next: consentMenu(loader, quit, confirm) }
    return confirm
  }
  const scanDetail = input.raced
    ? "Another launch started the service with a different loader than this launch selected."
    : input.scan.kind === "found"
      ? input.owner.loaderFingerprint
        ? "No eligible local loader matches the running service."
        : "The running service has no recorded loader fingerprint."
      : input.scan.kind === "incomplete"
        ? "The local loader scan is incomplete or an entrypoint is unusable."
        : "No local OPM loader was found."
  const scan = input.scan
  const restart =
    scan.kind === "found"
      ? (() => {
          const picker = pickerScreen(scan, replacement, quit)
          return picker ? { next: picker } : replacement(scan.groups[0].representative)
        })()
      : undefined
  const menu: Menu<MismatchIntent> = {
    title: "OPM loader mismatch",
    warning: backup === "acknowledged-not-saved" ? interruption : "Stop and restart are unavailable.",
    blockingReason: backup === "acknowledged-not-saved" ? undefined : backupFailure[backup],
    details: [
      ...ownerDetails(input.owner),
      scanDetail,
      ...(input.scan.kind === "incomplete"
        ? input.scan.problems.map((problem) => `${problem.path}: ${problem.reason}`)
        : []),
    ],
    options:
      backup !== "acknowledged-not-saved"
        ? [{ label: "Quit this TUI", action: quit }]
        : [
            { label: "Quit this TUI", action: quit },
            {
              label: "Stop background service",
              action: {
                next: {
                  title: "Confirm stopping the service",
                  warning: interruption,
                  details: ownerDetails(input.owner),
                  back: () => menu,
                  options: [
                    { label: "Go back", action: () => ({ next: menu }) },
                    { label: "Confirm stop", action: { result: { action: "stop" } } },
                  ],
                },
              },
            },
            ...(restart ? [{ label: "Restart with a found loader", action: restart }] : []),
          ],
  }
  return menu
}

function pickerScreen<T>(
  scan: Extract<Scan, { kind: "found" }>,
  selected: (loader: Candidate) => Action<T>,
  dismiss: Outcome<T>,
): Picker<T> | undefined {
  const [first, second, ...rest] = scan.groups
  if (!second) return
  const display = (group: (typeof scan.groups)[number]): DisplayGroup => ({
    id: group.fingerprint,
    representative: group.representative.directory,
    duplicates: [],
  })
  return {
    groups: [display(first), display(second), ...rest.map(display)],
    select: (id) => {
      const group = scan.groups.find((group) => group.fingerprint === id)
      return group ? selected(group.representative) : dismiss
    },
  }
}

function consentMenu<T>(candidate: Candidate, deny: Action<T>, allow: Action<T>): Menu<T> {
  return {
    title: "Run this project OPM loader?",
    warning: "This project loader can run code with your user permissions.",
    details: [path.join(candidate.directory, "loader.ts"), "Continue only if you trust the project and this loader."],
    options: [
      { label: "Do not run", action: deny },
      { label: "Run this loader", action: allow },
    ],
  }
}

function incomplete<T>(details: readonly string[], dismiss: Outcome<T>): Menu<T> {
  return {
    title: "OPM loader scan incomplete",
    details: ["Some locations could not be checked. No loader was selected.", ...details],
    options: [{ label: "Close", action: dismiss }],
  }
}

const interruption = "Stopping can interrupt active work and disconnect clients."

function ownerDetails(owner: Owner): string[] {
  return [
    `Verified service: PID ${owner.pid} · version ${owner.version}`,
    ...(owner.activeSessions === undefined ? [] : [`Active foreground sessions observed: ${owner.activeSessions}`]),
  ]
}

type Outcome<T> = { readonly result: T }
type Transition<T> = { readonly next: Screen<T> }
type Action<T> = Outcome<T> | Transition<T> | { check: () => Promise<Action<T>> }
type Screen<T> = Menu<T> | Picker<T>
type Loading<T> = { readonly loading: string; load(): Promise<Screen<T>> }
type Picker<T> = {
  readonly groups: readonly [DisplayGroup, DisplayGroup, ...DisplayGroup[]]
  select(id: string): Action<T>
}
type Menu<T> = {
  readonly title: string
  readonly warning?: string
  readonly blockingReason?: string
  readonly details: readonly string[]
  back?: () => Menu<T>
  readonly options: readonly { readonly label: string; readonly action: Action<T> | (() => Action<T>) }[]
}

const palette = {
  background: "#080808",
  text: "#ffffff",
  muted: "#808080",
  focusBackground: "#23344b",
  warning: "#f5a742",
}

async function prompt<T>(input: Screen<T> | Loading<T>, dismiss: Outcome<T>): Promise<T> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("OPM loader recovery requires an interactive terminal.")
  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    useKittyKeyboard: { events: true },
    useMouse: false,
    openConsoleOnError: false,
    exitOnCtrlC: false,
    consoleMode: "disabled",
    backgroundColor: palette.background,
  })
  const decision = Promise.withResolvers<T>()
  const closed = renderer.closed.then(() => {
    throw new Error("OPM loader recovery terminal closed unexpectedly.")
  })
  const result = Promise.race([decision.promise, closed])
  let failure: unknown
  renderer.on(CliRenderEvents.RENDER_ERROR, ({ error }) => {
    failure ??= error
    if (!renderer.isDestroyed) renderer.destroy()
  })
  void result.catch(() => {})
  try {
    if ("loading" in input) {
      const [page, show] = createSignal<Screen<T>>()
      const painted = new Promise<void>((resolve) => renderer.once(CliRenderEvents.FRAME, resolve))
      await render(
        () => (
          <Show when={page()} keyed fallback={<BackupPending message={input.loading} />}>
            {(screen) => <Recovery input={screen} dismiss={dismiss} complete={decision.resolve} />}
          </Show>
        ),
        renderer,
      )
      renderer.requestRender()
      await Promise.race([painted, closed])
      show(await Promise.race([input.load(), closed]))
    } else {
      await render(() => <Recovery input={input} dismiss={dismiss} complete={decision.resolve} />, renderer)
    }
    return await result
  } finally {
    if (!renderer.isDestroyed) renderer.destroy()
    await renderer.closed
    if (failure) throw failure
  }
}

function BackupPending(props: { message: string }) {
  const dimensions = useTerminalDimensions()
  return (
    <box width="100%" height="100%" justifyContent="center" alignItems="center" backgroundColor={palette.background}>
      <box width="100%" maxWidth={66} paddingX={1} flexDirection="column" alignItems="center" gap={1}>
        <RecoveryLogo compact={dimensions().width < 44 || dimensions().height < 14} />
        <text width="100%" fg={palette.text} textAlign="center">
          {props.message}
        </text>
      </box>
    </box>
  )
}

function Recovery<T>(props: { input: Screen<T>; dismiss: Outcome<T>; complete: (result: T) => void }) {
  const [page, setPage] = createSignal<Screen<T>>(props.input)
  const [pending, setPending] = createSignal(false)
  // A service-free check may finish after Escape, Ctrl+C or terminal loss; it cannot revive the intent.
  let generation = 0
  onCleanup(() => generation++)
  const go = (action: Action<T>) => {
    const current = ++generation
    if ("check" in action) {
      setPending(true)
      void action.check().then((next) => {
        if (generation === current) go(next)
      })
      return
    }
    setPending(false)
    if ("next" in action) return setPage(action.next)
    props.complete(action.result)
  }
  return (
    <Show when={page()} keyed>
      {(screen) => {
        if ("groups" in screen)
          return (
            <LoaderGroupPicker
              groups={screen.groups}
              complete={(action) => go(action.action === "selected" ? screen.select(action.groupId) : props.dismiss)}
            />
          )
        return <Decision menu={screen} pending={pending()} dismiss={() => go(props.dismiss)} go={go} />
      }}
    </Show>
  )
}

function Decision<T>(props: { menu: Menu<T>; pending: boolean; dismiss: () => void; go: (action: Action<T>) => void }) {
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const fits = () => dimensions().width >= 44 && dimensions().height >= 14
  const [index, setIndex] = createSignal(0)
  const [pane, setPane] = createSignal<ScrollBoxRenderable>()
  const [footer, setFooter] = createSignal<BoxRenderable>()
  const compact = () => dimensions().height < 20
  const gap = () => (dimensions().width >= 78 ? 2 : 1)
  const actionWidths = createMemo(() => {
    const widths = props.menu.options.map((option) => option.label.length + 2)
    const preferred = widths.reduce((sum, width) => sum + width, 0)
    const available = Math.min(80, dimensions().width) - 2 - (widths.length - 1) * gap()
    if (preferred <= available) return widths
    return widths.map((width) => Math.floor((width * available) / preferred))
  })
  const descriptionGap = props.menu.warning ? 0 : 1
  const bodyHeight = () => Math.max(0, dimensions().height - 1)
  const [layout, setLayout] = createSignal<{ size: ReturnType<typeof dimensions>; details: number; footer: number }>()
  const measured = () => {
    const value = layout()
    return value?.size === dimensions() ? value : undefined
  }
  const maxDetails = () => {
    // Reserve the actual wrapped warning and choices before assigning the scroll viewport.
    const logo = compact() ? 1 : 4
    return Math.max(1, bodyHeight() - logo - 1 - descriptionGap - 1 - (measured()?.footer ?? 6))
  }
  const height = () => Math.min(maxDetails(), measured()?.details ?? maxDetails())
  const overflow = () => (measured()?.details ?? 0) > maxDetails()
  const enter = () =>
    props.menu.options.length > 1
      ? "Enter Select"
      : props.menu.options[0].label === "Quit this TUI"
        ? "Enter Quit"
        : "Enter Close"
  const essential = () =>
    !fits() ? ["q Close"] : props.pending ? ["Esc Cancel"] : [enter(), props.menu.back ? "Esc Back" : "Esc Close"]
  const hints = () =>
    !fits() || props.pending
      ? essential()
      : [
          ...(props.menu.options.length > 1 ? ["←/→ Move"] : []),
          ...(overflow() ? ["PgUp/PgDn Scroll"] : []),
          ...essential(),
        ]
  let painted = false
  let paintAfter = renderer.frameId
  const invalidate = () => {
    painted = false
    paintAfter = renderer.frameId
    renderer.requestRender()
  }
  const onFrame = (event: CliRendererFrameEvent) => {
    if (event.frameId > paintAfter) painted = true
  }
  renderer.on(CliRenderEvents.FRAME, onFrame)
  onCleanup(() => renderer.off(CliRenderEvents.FRAME, onFrame))
  createEffect(() => {
    const size = dimensions()
    const details = pane()
    const actions = footer()
    invalidate()
    if (!fits() || !details || !actions || details.isDestroyed || actions.isDestroyed) return
    details.afterLayout(() => {
      if (size !== dimensions() || details.isDestroyed || actions.isDestroyed) return
      setLayout({
        size,
        details: details.getChildren().reduce((sum, child) => sum + child.height, 0),
        footer: actions.height,
      })
    })
  })
  useKeyboard((key) => {
    if (key.eventType !== "press" || key.repeated) return
    if (key.ctrl && key.name === "c") return props.dismiss()
    if (key.ctrl || key.meta || key.shift || key.option || key.super || key.hyper) return
    if (key.name === "q") return props.dismiss()
    if (key.name === "escape") {
      if (fits() && props.menu.back) return props.go({ next: props.menu.back() })
      return props.dismiss()
    }
    if (!fits() || !painted || props.pending) return
    if (key.name === "left" || key.name === "right") {
      const next = Math.max(0, Math.min(props.menu.options.length - 1, index() + (key.name === "left" ? -1 : 1)))
      if (next !== index()) {
        setIndex(next)
        invalidate()
      }
      return
    }
    if (key.name === "pageup" || key.name === "pagedown")
      return pane()?.scrollBy(key.name === "pageup" ? -1 : 1, "viewport")
    if (key.name !== "return") return
    const action = props.menu.options[index()].action
    props.go(typeof action === "function" ? action() : action)
  })

  return (
    <box width="100%" height="100%" alignItems="center" backgroundColor={palette.background}>
      <box width="100%" height={bodyHeight()} justifyContent="center" alignItems="center" overflow="hidden">
        <Show when={fits()} fallback={<text fg={palette.text}>Resize to 44×14, or press q to close.</text>}>
          <box width="100%" maxWidth={80} paddingX={1} flexDirection="column" alignItems="center">
            <RecoveryLogo compact={compact()} />
            <text fg={palette.text} attributes={TextAttributes.BOLD}>
              {props.menu.title}
            </text>
            <scrollbox
              ref={setPane}
              width="100%"
              height={height()}
              marginTop={descriptionGap}
              verticalScrollbarOptions={{ visible: false }}
            >
              <For each={props.menu.details}>
                {(detail) => (
                  <text width="100%" fg={palette.muted} flexShrink={0} wrapMode="char" textAlign="center">
                    {plain(detail)}
                  </text>
                )}
              </For>
            </scrollbox>
            <box ref={setFooter} width="100%" alignItems="center" flexShrink={0} marginTop={1}>
              <For each={[props.menu.warning, props.menu.blockingReason]}>
                {(warning) => (
                  <Show when={warning}>
                    <text width="100%" fg={palette.warning} attributes={TextAttributes.BOLD} textAlign="center">
                      {warning}
                    </text>
                  </Show>
                )}
              </For>
              <box flexDirection="row" gap={gap()} alignItems="stretch">
                <For each={props.menu.options}>
                  {(option, row) => (
                    <box
                      width={actionWidths()[row()]}
                      flexShrink={0}
                      paddingX={1}
                      backgroundColor={index() === row() ? palette.focusBackground : undefined}
                    >
                      <text width="100%" fg={palette.text} wrapMode="word" selectable={false}>
                        {option.label}
                      </text>
                    </box>
                  )}
                </For>
              </box>
            </box>
          </box>
        </Show>
      </box>
      <KeyFooter
        hints={props.pending && fits() ? ["Checking loader…", "Esc Cancel"] : hints()}
        essential={essential()}
      />
    </box>
  )
}

function RecoveryLogo(props: { compact: boolean }) {
  return (
    <Show when={!props.compact} fallback={<text fg={palette.text}>OpenCode</text>}>
      <box height={4} flexShrink={0} alignItems="center">
        <For each={logo.left}>
          {(line, row) => (
            <box flexDirection="row" gap={1}>
              <LogoLine line={line} color={palette.muted} />
              <LogoLine line={logo.right[row()]} color={palette.text} />
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

function plain(value: string) {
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
