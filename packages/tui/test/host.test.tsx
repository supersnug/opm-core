/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable, type MouseEvent } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { ConfigProvider } from "../src/config"
import { ClientProvider } from "../src/context/client"
import { DataProvider } from "../src/context/data"
import { Keymap } from "../src/context/keymap"
import { RouteProvider } from "../src/context/route"
import { TuiHostBoundary, type TuiFullscreenView, type TuiHost, type TuiLifecycleActions } from "../src/host"
import { countTickers } from "./fixture/animation-ticks"
import { createAppFixture } from "./fixture/app"
import { createApi, createFetch, directory, json } from "./fixture/tui-client"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

async function mountHost(options: { animations?: boolean; lifecycle?: TuiLifecycleActions; mouse?: boolean } = {}) {
  const clock = new ManualClock()
  const host = Promise.withResolvers<TuiHost>()
  const input = Promise.withResolvers<InputRenderable>()
  const [message, setMessage] = createSignal("Stock initial")
  let stockClicks = 0
  let stockReleases = 0
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig({ animations: options.animations, mouse: options.mouse })}>
          <Keymap.Provider>
            <RouteProvider>
              <ClientProvider api={createApi(createFetch().fetch)}>
                <DataProvider directory={directory}>
                  <TuiHostBoundary contribute={host.resolve} lifecycle={options.lifecycle} log={() => {}}>
                    <box
                      width="100%"
                      height="100%"
                      backgroundColor="#002040"
                      onMouseDown={() => stockClicks++}
                      onMouseUp={() => stockReleases++}
                    >
                      <text>{message()}</text>
                      <input ref={input.resolve} value="saved draft" focused />
                    </box>
                  </TuiHostBoundary>
                </DataProvider>
              </ClientProvider>
            </RouteProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 44, height: 8, clock, kittyKeyboard: true, useMouse: options.mouse },
  )
  app.renderer.pause()
  return Object.assign(app, {
    host: await host.promise,
    input: await input.promise,
    clock,
    setMessage,
    stockClicks: () => stockClicks,
    stockReleases: () => stockReleases,
    color: () => app.captureSpans().lines[7].spans[0].bg.toInts(),
  })
}

test("managed mouse events follow the painted top view across push, resize, and dismiss", async () => {
  await using app = await mountHost()
  await app.renderOnce()
  await app.mockMouse.click(5, 3)
  expect([app.stockClicks(), app.stockReleases()]).toEqual([1, 1])

  const events: MouseEvent[] = []
  const opened = Promise.withResolvers<{ view: TuiFullscreenView; unsubscribe: () => void }>()
  const dismiss = app.host.fullscreen.push(
    (view) => {
      view.text({ content: "First" })
      const unsubscribe = view.onMouse((event) => {
        if (event.type !== "over" && event.type !== "out") events.push(event)
      })
      opened.resolve({ view, unsubscribe })
    },
    { liveFade: true },
  )
  const { view, unsubscribe } = await opened.promise
  expect(app.renderer.useMouse).toBe(false)
  await app.mockMouse.click(5, 3)
  expect([app.stockClicks(), app.stockReleases()]).toEqual([1, 1])
  expect(events).toHaveLength(0)

  await app.renderOnce()
  expect(app.renderer.useMouse).toBe(true)
  await app.renderOnce()
  expect(app.renderer.hitTest(5, 3)).toBe(view.root.num)
  await app.mockMouse.click(5, 3, 0, { modifiers: { shift: true } })
  await app.mockMouse.scroll(2, 0, "down")
  expect(events.map((event) => event.type)).toEqual(["down", "up", "scroll"])
  expect(events[0]).toMatchObject({ x: 5, y: 3, button: 0, modifiers: { shift: true } })
  expect(events[2]).toMatchObject({ target: view.root.getChildren()[0], scroll: { direction: "down", delta: 1 } })
  expect(app.stockClicks()).toBe(1)

  const nested: string[] = []
  const pop = app.host.fullscreen.push((child) => {
    child.onMouse((event) => {
      if (event.type === "down") nested.push(event.type)
    })
  })
  await app.mockMouse.click(5, 3)
  expect(events).toHaveLength(3)
  expect(nested).toEqual([])
  await app.renderOnce()
  await app.renderOnce()
  await app.mockMouse.click(5, 3)
  expect(nested).toEqual(["down"])
  expect(events).toHaveLength(3)
  pop()
  await app.mockMouse.click(5, 3)
  expect(events).toHaveLength(3)
  await app.renderOnce()
  await app.renderOnce()
  await app.mockMouse.click(5, 3)
  expect(events.map((event) => event.type)).toEqual(["down", "up", "scroll", "down", "up"])

  app.resize(30, 6)
  expect(app.renderer.useMouse).toBe(false)
  await app.mockMouse.click(5, 3)
  expect(events).toHaveLength(5)
  await app.renderOnce()
  await app.renderOnce()
  expect(app.renderer.hitTest(29, 5)).toBe(view.root.num)
  unsubscribe()
  await app.mockMouse.click(5, 3)
  expect(events).toHaveLength(5)

  dismiss()
  expect(app.renderer.useMouse).toBe(false)
  await app.mockMouse.click(5, 3)
  expect([app.stockClicks(), app.stockReleases()]).toEqual([1, 1])
  await app.renderOnce()
  await app.renderOnce()
  await app.mockMouse.click(5, 3)
  expect([app.stockClicks(), app.stockReleases()]).toEqual([2, 2])
  expect(events).toHaveLength(5)
})

test("fullscreen does not enable a disabled native mouse", async () => {
  await using app = await mountHost({ mouse: false })
  let events = 0
  const dismiss = app.host.fullscreen.push((view) =>
    view.onMouse(() => {
      events++
    }),
  )
  await app.renderOnce()
  await app.mockMouse.click(5, 3)
  await app.mockMouse.scroll(5, 3, "up")
  dismiss()
  await app.renderOnce()
  await app.mockMouse.click(5, 3)
  expect(app.renderer.useMouse).toBe(false)
  expect([events, app.stockClicks()]).toEqual([0, 0])
})

test("native movement and drag reach fullscreen, and dismissal from mouse up does not click stock", async () => {
  await using app = await mountHost()
  const events: string[] = []
  app.host.fullscreen.push((view) => {
    view.onMouse((event) => {
      events.push(event.type)
      if (event.type !== "up") return
      event.preventDefault()
      event.stopPropagation()
      view.dismiss()
    })
    view.onMouse((event) => {
      if (event.type === "up") events.push("late-up")
    })
  })
  await app.renderOnce()
  await app.renderOnce()
  await app.mockMouse.moveTo(5, 3)
  await app.mockMouse.drag(5, 3, 9, 3)
  expect(events).toContain("move")
  expect(events).toContain("drag")
  expect(events).toContain("up")
  expect(events).not.toContain("late-up")
  expect(app.renderer.useMouse).toBe(false)
  expect([app.stockClicks(), app.stockReleases()]).toEqual([0, 0])
  await app.mockMouse.click(5, 3)
  expect([app.stockClicks(), app.stockReleases()]).toEqual([0, 0])
  await app.renderOnce()
  await app.renderOnce()
  await app.mockMouse.click(5, 3)
  expect([app.stockClicks(), app.stockReleases()]).toEqual([1, 1])
})

test("native live fade blends current stock pixels, reverses, and holds input until dismissal", async () => {
  await using app = await mountHost()
  expect(app.host.animationsEnabled()).toBe(true)
  expect("lifecycle" in app.host).toBe(false)
  expect(app.renderer.currentFocusedRenderable).toBe(app.input)
  await app.renderOnce()
  expect(app.color()).toEqual([0, 32, 64, 255])

  const opened = Promise.withResolvers<TuiFullscreenView>()
  let overlayClicks = 0
  const observed: string[] = []
  app.host.fullscreen.push(
    (view) => {
      view.root.backgroundColor = "#802000"
      view.root.onMouseDown = () => overlayClicks++
      view.text({ content: "OPM", fg: "#ffcc00" })
      view.onKey((event) => {
        if (event.name !== "escape") return
        event.preventDefault()
        view.setFade(0.5)
      })
      view.onKey((event) => observed.push(event.name))
      opened.resolve(view)
    },
    { liveFade: true },
  )
  const view = await opened.promise
  app.setMessage("Stock updated")
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Stock updated")
  expect(app.captureCharFrame()).not.toContain("OPM")
  expect(app.color()).toEqual([0, 32, 64, 255])
  expect(app.renderer.currentFocusedRenderable).not.toBe(app.input)
  app.input.focus()
  expect(app.renderer.currentFocusedRenderable).not.toBe(app.input)
  await app.renderOnce()
  await app.mockMouse.click(2, 1)
  expect([app.stockClicks(), overlayClicks]).toEqual([0, 1])
  await app.mockInput.typeText("x")
  app.mockInput.pasteBracketedText("leaked paste")
  expect(observed).toEqual(["x"])
  expect(app.input.value).toBe("saved draft")

  view.setFade(0.25)
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("OPM")
  expect(app.captureCharFrame()).toContain("ck updated")
  expect(app.color()).toEqual([32, 32, 48, 255])

  view.setFade(1)
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("ck updated")
  expect(app.color()).toEqual([128, 32, 0, 255])

  app.setMessage("Stock latest")
  app.mockInput.pressEscape()
  await app.renderOnce()
  expect(view.active()).toBe(true)
  expect(observed).toEqual(["x"])
  expect(app.color()).toEqual([64, 32, 32, 255])
  view.setFade(0)
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Stock latest")
  expect(app.renderer.currentFocusedRenderable).not.toBe(app.input)

  view.dismiss()
  expect(app.renderer.currentFocusedRenderable).toBe(app.input)
  expect(view.root.isDestroyed).toBe(true)
  await app.mockInput.typeText("y")
  expect(app.input.value).not.toBe("saved draft")
})

test("live fade composes stacked views, restores focus, and subscribes frames only while active", async () => {
  using tickers = countTickers()
  await using app = await mountHost()
  const underlying = Promise.withResolvers<{ view: TuiFullscreenView; input: InputRenderable }>()
  const elapsed: number[] = []
  app.host.fullscreen.push(
    (view) => {
      view.setFade(0.5)
      const input = new InputRenderable(app.renderer, { value: "Underneath" })
      view.root.add(input)
      input.focus()
      view.onFrame(30, (delta) => elapsed.push(delta))
      underlying.resolve({ view, input })
    },
    { liveFade: true },
  )
  const first = await underlying.promise
  expect(tickers()).toBe(1)
  app.clock.advance(40)
  await app.renderOnce()
  expect(elapsed).toEqual([40])

  const dismiss = app.host.fullscreen.push((view) => view.text({ content: "Uppermost" }), { liveFade: true })
  expect(tickers()).toBe(0)
  expect(app.renderer.currentFocusedRenderable).not.toBe(first.input)
  first.input.focus()
  expect(app.renderer.currentFocusedRenderable).not.toBe(first.input)
  first.view.setFade(1)
  app.clock.advance(1000)
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Underneath")
  expect(app.captureCharFrame()).not.toContain("Uppermost")
  expect(app.color()).toEqual([0, 16, 32, 255])
  expect(elapsed).toEqual([40])

  dismiss()
  expect(app.renderer.currentFocusedRenderable).toBe(first.input)
  expect(tickers()).toBe(1)
  app.clock.advance(40)
  await app.renderOnce()
  expect(elapsed).toEqual([40, 40])
  // Removing a covered view must recompose the current backdrop without restoring stock focus.
  const exit = app.host.fullscreen.push(() => {}, { liveFade: true })
  first.view.dismiss()
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Stock initial")
  expect(app.renderer.currentFocusedRenderable).not.toBe(app.input)
  expect(tickers()).toBe(0)
  exit()
  expect(app.renderer.currentFocusedRenderable).toBe(app.input)
})

test("disabled animations stay opaque and a supplied lifecycle capability is forwarded intact", async () => {
  const calls: string[] = []
  const lifecycle: TuiLifecycleActions = {
    async restartTui() {
      calls.push("restartTui")
    },
    async restartService() {
      calls.push("restartService")
    },
    async stopService() {
      calls.push("stopService")
    },
  }
  await using app = await mountHost({ animations: false, lifecycle })
  expect(app.host.animationsEnabled()).toBe(false)
  expect(app.host.lifecycle).toBe(lifecycle)
  await app.host.lifecycle?.restartTui()
  await app.host.lifecycle?.restartService()
  await app.host.lifecycle?.stopService()
  expect(calls).toEqual(["restartTui", "restartService", "stopService"])
  app.host.fullscreen.push(
    (view) => {
      view.text({ content: "Instant OPM" })
      view.setFade(0)
    },
    { liveFade: true },
  )
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Instant OPM")
  expect(app.captureCharFrame()).not.toContain("Stock initial")
  expect(app.color()).toEqual([0, 0, 0, 255])
  app.mockInput.pressEscape()
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Stock initial")
  expect(app.renderer.currentFocusedRenderable).toBe(app.input)
})

test("a live fullscreen stack owns keys and frames, then restores the same session prompt", async () => {
  const session = {
    id: `ses_${crypto.randomUUID()}`,
    projectID: "project",
    title: "Host fixture session",
    agent: "build",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const cleanups: string[] = []
  const reads: (string | undefined)[] = []
  let hits = 0
  let menu: TuiFullscreenView | undefined
  const setup = await createAppFixture({
    args: { sessionID: session.id },
    fetch(url) {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname.startsWith(`/api/session/${session.id}/`)) return json({ data: [], cursor: {} })
    },
    contribute(host) {
      host.onCleanup(() => cleanups.push("activation"))
      host.registerCommand({
        id: "fixture.host",
        title: "Fullscreen host fixture",
        bind: "shift+space",
        run() {
          reads.push(host.activeSession()?.id, host.activeSession()?.info?.title)
          host.fullscreen.push((view) => {
            menu = view
            const label = view.text({ content: "Fixture menu" })
            view.onCleanup(() => cleanups.push("menu"))
            view.onResize((width) => (label.content = `Fixture menu ${width}`))
            view.onKey((event) => {
              if (event.name !== "return") return
              host.fullscreen.push((nested) => {
                const text = nested.text({ content: "Nested view" })
                let frames = 0
                nested.onFrame(30, () => (text.content = `Nested view #${++frames}`))
                nested.root.onMouseDown = () => hits++
                nested.onCleanup(() => cleanups.push("nested"))
              })
            })
          })
        },
      })
    },
  })
  try {
    await setup.ready
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
    const prompt = setup.renderer.currentFocusedRenderable
    if (!(prompt instanceof TextareaRenderable)) throw new Error("Expected session prompt focus")
    await setup.mockInput.typeText("saved draft")

    setup.mockInput.pressKey(" ", { shift: true })
    await setup.waitForFrame((frame) => frame.includes("Fixture menu"))
    expect(reads[0]).toBe(session.id)
    expect(menu?.active()).toBe(true)
    setup.mockInput.pressEnter()
    const nested = await setup.waitForFrame((frame) => frame.includes("Nested view") && !frame.includes("Fixture menu"))
    expect(nested).not.toContain("saved draft")
    expect(menu?.active()).toBe(false)
    await setup.waitForFrame((frame) =>
      [...frame.matchAll(/Nested view #(\d+)/g)].some((match) => Number(match[1]) >= 2),
    )
    await setup.mockMouse.click(prompt.x + 1, prompt.y)
    expect(hits).toBe(1)
    expect(setup.renderer.currentFocusedRenderable).not.toBe(prompt)
    setup.resize(70, 24)
    await setup.waitFor(() => setup.renderer.width === 70)
    await setup.mockInput.typeText("not for OpenCode")
    setup.mockInput.pasteBracketedText("discarded paste")
    setup.mockInput.pressKey("p", { ctrl: true })
    setup.mockInput.pressEscape()
    await setup.waitForFrame((frame) => frame.includes("Fixture menu 70") && !frame.includes("Nested view"))
    expect(menu?.active()).toBe(true)
    expect(cleanups).toEqual(["nested"])

    setup.mockInput.pressEscape()
    await setup.waitForFrame(
      (frame) => frame.includes("saved draft") && setup.renderer.currentFocusedRenderable === prompt,
    )
    expect(prompt.plainText).toBe("saved draft")
    expect(menu?.root.isDestroyed).toBe(true)
    expect(cleanups).toEqual(["nested", "menu"])

    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitForFrame(
      (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
    await setup.mockInput.typeText("Fullscreen host fixture")
    await setup.waitForFrame((frame) => frame.includes("Fullscreen host fixture"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Fixture menu"))
    expect(reads).toEqual([session.id, session.title, session.id, session.title])
    setup.mockInput.pressEscape()
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable === prompt)

    setup.mockInput.pressKey(" ", { shift: true })
    await setup.waitForFrame((frame) => frame.includes("Fixture menu"))
  } finally {
    await setup[Symbol.asyncDispose]()
  }
  expect(cleanups).toEqual(["nested", "menu", "menu", "menu", "activation"])
})

test("mount and managed input errors unwind only their own view", async () => {
  const cleanups: string[] = []
  const errors: string[] = []
  await using setup = await createAppFixture({
    log: (_level, message) => errors.push(message),
    contribute(host) {
      host.registerCommand({
        id: "fixture.command-failure",
        title: "Fail after opening a view",
        bind: "f5",
        run() {
          host.fullscreen.push((view) => {
            view.text({ content: "Rolled back command view" })
            view.onCleanup(() => cleanups.push("broken command"))
          })
          throw new Error("command failure")
        },
      })
      host.registerCommand({
        id: "fixture.failure",
        title: "Fail a fullscreen mount",
        bind: "f8",
        run() {
          host.fullscreen.push((menu) => {
            menu.text({ content: "Surviving menu" })
            menu.onKey((event) => {
              if (event.name !== "return") return
              host.fullscreen.push((broken) => {
                broken.onCleanup(() => cleanups.push("broken child"))
                broken.text({ content: "Unpainted child" })
                throw new Error("mount failure")
              })
            })
            menu.onKey((event) => {
              if (event.name === "f7") throw new Error("handler failure")
              if (event.name !== "f6") return
              host.fullscreen.push((broken) => {
                broken.onCleanup(() => cleanups.push("broken frame"))
                broken.onFrame(60, () => {
                  throw new Error("frame failure")
                })
              })
            })
          })
        },
      })
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  setup.mockInput.pressKey("F8")
  await setup.waitForFrame((frame) => frame.includes("Surviving menu"))
  setup.mockInput.pressEnter()
  expect(cleanups).toEqual(["broken child"])
  expect(errors).toContain("TUI contribution mount failed")
  await setup.waitForFrame((frame) => frame.includes("Surviving menu") && !frame.includes("Unpainted child"))
  setup.mockInput.pressKey("F6")
  await setup.waitFor(() => cleanups.includes("broken frame"))
  expect(errors).toContain("TUI contribution frame handler failed")
  await setup.waitForFrame((frame) => frame.includes("Surviving menu"))
  setup.mockInput.pressKey("F7")
  expect(errors).toContain("TUI contribution key handler failed")
  await setup.waitForFrame((frame) => !frame.includes("Surviving menu"))
  setup.mockInput.pressKey("F5")
  expect(cleanups).toEqual(["broken child", "broken frame", "broken command"])
  expect(errors).toContain("TUI contribution command fixture.command-failure failed")
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Commands"))
})

test("failed activation disposes its commands and open view", async () => {
  const cleanups: string[] = []
  const errors: string[] = []
  await using setup = await createAppFixture({
    log: (_level, message) => errors.push(message),
    contribute(host) {
      host.registerCommand({
        id: "fixture.rolled-back",
        title: "Rolled back command",
        bind: "f8",
        run: () => {
          throw new Error("rolled-back command ran")
        },
      })
      host.onCleanup(() => cleanups.push("activation"))
      host.fullscreen.push((view) => {
        view.text({ content: "Rolled back view" })
        view.onCleanup(() => cleanups.push("view"))
      })
      throw new Error("activation failure")
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  expect(cleanups).toEqual(["view", "activation"])
  expect(errors).toContain("TUI contribution activation failed")
  setup.mockInput.pressKey("F8")
  setup.mockInput.pressKey("p", { ctrl: true })
  const frame = await setup.waitForFrame((frame) => frame.includes("Commands"))
  expect(frame).not.toContain("Rolled back view")
  expect(frame).not.toContain("Rolled back command")
  expect(errors).not.toContain("TUI contribution command fixture.rolled-back failed")
})
