#!/usr/bin/env bun
import assert from "node:assert/strict"
import { appendFileSync, readSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { launchKittyRelay, prepareKittyRelay, relayMount, serveKittyPeer } from "./opm-smoke-kitty-relay"
import { visualInput } from "./opm-smoke-visual-input"

const runner = "/fixture/opm-loader-bootstrap-smoke.ts"
const stock = "/fixture/opencode"
const opm = "/fixture/opm"
const home = "/work/home"
const project = "/work/project"
const control = "/work/control"
const userRoot = `${home}/config/opencode/opm`
const projectRoot = `${project}/.opencode/opm`
const eventsFile = `${control}/events.jsonl`
const namedHookEvents = `${control}/named-hooks.jsonl`
const tuiHostFixture = "/fixture/tui-host"
const tuiHostCopy = {
  query: "OPM Host Demo",
  command: "Open OPM Host Demo",
  menu: "OPM Host Menu",
  back: "Back to OpenCode",
  play: "Play fullscreen animation",
  firstFrame: "ABYSS",
  secondFrame: "LUMEN",
  title: "Disposable TUI host smoke session",
  draft: "TuiHostDraft SpaceTail",
}
// Kitty CSI-u: key code 32 (Space), modifier 2 (1 + Shift).
const tuiHostShiftSpace = "\x1b[32;2u"
const tuiHostPalette = "\x10"
const tuiHostUp = "\x1b[A"
const file = `${home}/state/opencode/service.json`
const serviceConfig = `${home}/config/opencode/service.json`
const coldPassword = "fixture-only-password"
const url = "http://127.0.0.1:38417"
const enter = "\r"
const escape = "\x1b"
const right = "\x1b[C"
const down = "\x1b[B"
const exit = "\x04"
const homePrompt = "Ask anything"
const namedHookPrompt = "OPM Hook Prompt"
const launching = "Launching OPM"
const servicePaint = "Fixture service bootstrap"
const terminalPaint = "Fixture terminal bootstrap"
const loaderScreenFixture = "/fixture/loader-screen"
const loaderScreenPreparing = "Preparing fixture startup screen"
const coreIntro = "Checking the local service"
const loaderScreenPaint = "OPM Fixture Startup"
const messagingFixture = "/fixture/messaging"
const opmRuntime = "/fixture/opm-runtime"
const managerTitle = "OPM / Manager"
const managerCommand = "Open OPM Manager"

// Match stable fragments of user-visible copy rather than timestamps, wrapping, or entire frames.
const ui = {
  missing: /noOPMloader|OPMloader(?:notfound|ismissing)/i,
  invalid: /incomplete|unusable/i,
  failed: /bootstrapfailed|bootstrapfailure/i,
  consent: /run(?:this|a|the)?project(?:-only)?(?:OPM)?loader/i,
  deny: "Do not run",
  allow: "Run this loader",
  mismatch: "Quit this TUI",
  stop: "Stop background service",
  restart: "Restart with a found loader",
  back: "Go back",
  cancelRestart: "Cancel restart",
  confirmStop: "Confirm stop",
  confirmRestart: "Confirm restart",
  backupPending: "Backing up OPM data…",
  backupAcknowledged: /(?:serviceacknowledged|backuprequest(?:was)?acknowledged)/i,
  backupRefused: /(?:notacknowledged|backuprequest(?:was)?refused)/i,
  noBackup: "No backup was saved",
  stopWarning: "Stopping can interrupt active work and disconnect clients.",
}

type Target = "service" | "terminal"
type Mode = "stock" | "opm"
type Owner = { mode: Mode; pid: number; id: string; fingerprint?: string }
type Marker = {
  target: Target | "module"
  phase: "import" | "entered" | "returned" | "throwing"
  revision: string
  directory: string
  pid: number
  duplicateCopies?: number | null
}

const walkthroughs = {
  cold: coldAndWarm,
  recovery: missingAndInvalid,
  mismatch,
  "replacement-failure": replacementFailure,
  "service-failure": serviceFailure,
  "terminal-failure": terminalFailure,
  project: projectConsent,
  selection: distinctSelection,
  stock: stockBoundary,
}

const visualScenarios = {
  cold: visualCold,
  recovery: visualRecovery,
  mismatch: visualMismatch,
  "replacement-failure": visualReplacementFailure,
  "service-failure": () => visualFailure("service"),
  "terminal-failure": () => visualFailure("terminal"),
  project: visualProject,
  selection: visualSelection,
  stock: visualStock,
  "named-hooks": () => namedHooks(true),
  "tui-host": () => tuiHostSmoke(true),
  "loader-screen": () => loaderScreenSmoke(true),
  messaging: visualMessaging,
  manager: () => managerSmoke(true),
} satisfies Record<
  keyof typeof walkthroughs | "named-hooks" | "tui-host" | "loader-screen" | "messaging" | "manager",
  () => Promise<void>
>

const defaultScenarios = {
  ...walkthroughs,
  "concurrent-match": () => concurrentLaunch(false),
  "concurrent-distinct": () => concurrentLaunch(true),
  reconnect,
  backup: backupAcknowledgement,
  "named-hooks": namedHooks,
  "tui-host": tuiHostSmoke,
}

const scenarios = {
  ...defaultScenarios,
  "loader-screen": loaderScreenSmoke,
  messaging: messagingSmoke,
  manager: managerSmoke,
}

function hasVisual(scenario: string): scenario is keyof typeof visualScenarios {
  return Object.hasOwn(visualScenarios, scenario)
}

async function outer(args: string[]) {
  const usage =
    "Usage (Linux): bun --no-env-file script/opm-loader-bootstrap-smoke.ts /absolute/stock/opencode /absolute/modded/opm [--visual [--fast] [--two-terminals]] [scenario ...]"
  const visual = args.includes("--visual")
  const fast = args.includes("--fast")
  const twoTerminals = args.includes("--two-terminals")
  assert.ok(!fast || visual, "--fast requires --visual")
  const [stockArg, opmArg, ...requested] = args.filter(
    (arg) => !["--visual", "--fast", "--two-terminals"].includes(arg),
  )
  assert.ok(
    !twoTerminals || (visual && requested.length === 1 && requested[0] === "messaging"),
    "--two-terminals requires --visual and the messaging scenario alone",
  )
  assert.ok(process.platform === "linux" && path.isAbsolute(stockArg ?? "") && path.isAbsolute(opmArg ?? ""), usage)
  for (const scenario of requested) {
    assert.ok(Object.hasOwn(scenarios, scenario), `Unknown scenario ${scenario}`)
    if (visual) assert.ok(hasVisual(scenario), `Scenario ${scenario} is automated only; remove --visual`)
  }
  if (visual) assert.ok(process.stdin.isTTY && process.stdout.isTTY, "--visual requires an interactive terminal")
  const artifacts = await Promise.all([stockArg, opmArg].map((arg) => fs.realpath(arg)))
  const metadata = await Promise.all(artifacts.map((arg) => fs.stat(arg)))
  assert.ok(metadata[0].dev !== metadata[1].dev || metadata[0].ino !== metadata[1].ino, "Supply separate artifacts")
  for (const artifact of artifacts) {
    assert.deepEqual(new Uint8Array(await Bun.file(artifact).slice(0, 4).arrayBuffer()), Uint8Array.of(127, 69, 76, 70))
  }
  const mounts = ["/usr", "/bin", "/lib", "/lib64", "/sbin", "/etc/ld.so.cache", "/etc/passwd", "/etc/group"]
  const env = {
    PATH: "/fixture:/usr/bin:/bin",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: "C.UTF-8",
    HOME: home,
    OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: `${home}/config`,
    XDG_STATE_HOME: `${home}/state`,
    XDG_CACHE_HOME: `${home}/cache`,
    XDG_DATA_HOME: `${home}/data`,
    XDG_RUNTIME_DIR: `${home}/run`,
    OPENCODE_DB: `${home}/test.db`,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
  }
  const fixture = path.resolve(import.meta.dir, "../test/fixture/opm-loader-bootstrap")
  const namedFixture = path.resolve(import.meta.dir, "../test/fixture/opm-named-hooks")
  const hostFixture = path.resolve(import.meta.dir, "../test/fixture/opm-tui-host")
  const failures = []
  for (const scenario of requested.length ? requested : Object.keys(visual ? walkthroughs : defaultScenarios)) {
    console.log(`\n=== ${scenario} ===`)
    const relay = twoTerminals ? await prepareKittyRelay() : undefined
    try {
      // Reuse the launch smoke isolation pattern: never run a service on the host as fallback.
      const child = Bun.spawn(
        [
          "bwrap",
          "--unshare-all",
          "--die-with-parent",
          "--clearenv",
          ...mounts.flatMap((p) => ["--ro-bind-try", p, p]),
          "--ro-bind",
          process.execPath,
          "/fixture/bun",
          "--ro-bind",
          import.meta.path,
          runner,
          ...["opm-smoke-visual-input.ts", "opm-smoke-kitty-relay.ts"].flatMap((helper) => [
            "--ro-bind",
            path.join(import.meta.dir, helper),
            `/fixture/${helper}`,
          ]),
          ...(relay ? ["--bind", relay.directory, relayMount] : []),
          "--ro-bind",
          fixture,
          "/fixture/loader",
          ...(scenario === "named-hooks" ? ["--ro-bind", namedFixture, "/fixture/named-hooks"] : []),
          ...(scenario === "tui-host" ? ["--ro-bind", hostFixture, tuiHostFixture] : []),
          ...(scenario === "loader-screen"
            ? ["--ro-bind", path.resolve(import.meta.dir, "../test/fixture/opm-loader-screen"), loaderScreenFixture]
            : []),
          ...(scenario === "messaging"
            ? ["--ro-bind", path.resolve(import.meta.dir, "../test/fixture/opm-messaging"), messagingFixture]
            : []),
          ...(scenario === "messaging" || scenario === "manager"
            ? ["--ro-bind", path.resolve(import.meta.dir, "../../../../opm"), opmRuntime]
            : []),
          ...(scenario === "manager"
            ? [
                "--ro-bind",
                path.resolve(import.meta.dir, "../test/fixture/opm-manager-repatch"),
                "/fixture/manager-repatch",
              ]
            : []),
          "--ro-bind",
          artifacts[0],
          stock,
          "--ro-bind",
          artifacts[1],
          opm,
          "--dev",
          "/dev",
          "--proc",
          "/proc",
          "--tmpfs",
          "/tmp",
          "--tmpfs",
          "/work",
          "--dir",
          home,
          "--chdir",
          home,
          ...Object.entries(env).flatMap(([key, value]) => ["--setenv", key, value]),
          "/fixture/bun",
          "--no-env-file",
          runner,
          scenario,
          ...(visual ? ["--visual"] : []),
          ...(fast ? ["--fast"] : []),
          ...(twoTerminals ? ["--two-terminals"] : []),
        ],
        { stdin: visual ? "inherit" : "ignore", stdout: "inherit", stderr: "inherit" },
      )
      const [code] = await Promise.all([child.exited, relay && launchKittyRelay(relay, child.exited)])
      if (code !== 0) {
        failures.push(scenario)
        if (visual) break
      }
    } finally {
      if (relay) await fs.rm(relay.directory, { recursive: true, force: true })
    }
  }
  assert.deepEqual(failures, [], "Failed scenarios")
}

async function inner(scenario: keyof typeof scenarios, visual: boolean) {
  assert.equal(process.env.HOME, home)
  assert.equal(process.cwd(), home)
  await Promise.all([control, project, `${home}/config/opencode`].map((dir) => fs.mkdir(dir, { recursive: true })))
  await fs.mkdir(`${home}/run`, { mode: 0o700 })
  for (const bin of [stock, opm]) {
    const result = await command(bin, ["--version"])
    assert.equal(result.code, 0, `${bin} --version: ${result.output}`)
    assert.match(result.output.trim(), /^(?:(?:opencode|opm) )?v?2\.4\.1$/, `Wrong ${bin} release`)
  }
  const port = await command(stock, ["service", "set", "port", new URL(url).port])
  assert.equal(port.code, 0, port.output)
  assert.ok(await Bun.file(serviceConfig).exists(), "Expected latest service channel")
  if (visual) {
    assert.ok(hasVisual(scenario), `Scenario ${scenario} is automated only; remove --visual`)
    if (scenario !== "messaging")
      console.log(
        scenario === "named-hooks"
          ? "Inspect the rendered prompts; the harness checks service behavior. Ctrl-C at a launch prompt aborts."
          : scenario === "tui-host"
            ? "Inspect the fullscreen demo; the harness checks the controls and session. Ctrl-C at a launch prompt aborts."
            : "Visual walkthrough only; see the default mode for automated assertions. Ctrl-C at a prompt aborts.",
      )
    await visualScenarios[scenario]()
    console.log(`Finished visual walkthrough: ${scenario}`)
  } else {
    await scenarios[scenario]()
    console.log(`PASS ${scenario}`)
  }
}

async function addLoader(destination = userRoot) {
  await fs.mkdir(path.dirname(destination), { recursive: true })
  await fs.cp("/fixture/loader", destination, { recursive: true })
}

async function release(...targets: Target[]) {
  await Promise.all(targets.map((target) => Bun.write(`${control}/release-${target}`, "")))
}

const tuiExit = "At Ask anything, exit with Ctrl-D."
const projectKeys = "Check the exact loader.ts path, then Right → Run this loader → Enter."
const restartKeys = "Right twice → Restart with a found loader → Enter."
const confirmRestartKeys = "Right → Confirm restart → Enter."
const switchKeys = "Right twice → Switch to OPM → Enter; Right → Confirm switch → Enter."

async function visualCold() {
  await addLoader()
  await addLoader(projectRoot)
  await view(
    `Cold, no service: identical copies should not interrupt startup with a picker.\n` +
      `Inspect Launching OPM and the fixture service and terminal statuses; each clears automatically. ${tuiExit}`,
    { gate: ["service", "terminal"] },
  )
  const owner = await ready("opm")
  await fs.unlink(`${control}/release-terminal`)
  await view(
    `Warm, reuses isolated OPM PID ${owner.pid}: expect the fixture terminal status but no Launching OPM. ${tuiExit}`,
    { gate: ["terminal"] },
  )
  await unchanged(owner)
}

async function visualRecovery() {
  await view("No service: inspect No OPM loader found (no path list), then Esc to close. Nothing should start.")
  await noOwner()
  await fs.mkdir(userRoot)
  await view("No service: inspect the incomplete scan (missing loader.ts), then Esc. Nothing should start.")
  await noOwner()
  await fs.writeFile(`${userRoot}/not-loader.ts`, "throw new Error('must not import structural invalid loader')\n")
  await fs.symlink("not-loader.ts", `${userRoot}/loader.ts`)
  await view("No service: inspect the incomplete scan (symlinked loader.ts), then Esc. Nothing should start.")
  await noOwner()
}

async function visualMismatch() {
  await addLoader()
  await view(`No service: start the original isolated OPM service. ${tuiExit}`, { gate: ["service", "terminal"] })
  const original = await ready("opm")
  await replaceHelper(userRoot)
  const owner = `Isolated OPM PID ${original.pid}`
  await view(
    `${owner} stays running: the startup-style “Backing up OPM data…” screen (which can be brief) gives way to the centered ` +
      "mismatch warning without showing acknowledgement text. Press Enter on Quit this TUI.",
  )
  await unchanged(original)
  await view(
    `${owner} stays running: Right → Stop background service → Enter; inspect the confirmation, then Esc to go back. Enter on Quit this TUI.`,
  )
  await unchanged(original)
  await view(`${owner} stays running: ${restartKeys} Inspect the separate confirmation, then Esc to cancel.`)
  await unchanged(original)
  await fs.unlink(`${control}/release-service`)
  await fs.unlink(`${control}/release-terminal`)
  await view(`${owner} will be replaced: ${restartKeys} ${confirmRestartKeys} ${tuiExit}`, {
    gate: ["service", "terminal"],
  })
  const replacement = await ready("opm")
  assert.notEqual(replacement.id, original.id)
  await fs.rename(userRoot, `${userRoot}.hidden`)
  await view(
    `Isolated replacement PID ${replacement.pid} will stop: check Restart is absent. ` +
      "Right → Stop background service → Enter; Right → Confirm stop → Enter to exit.",
  )
  await noOwner()
}

async function visualReplacementFailure() {
  await addLoader()
  await view(`No service: start the original isolated OPM service. ${tuiExit}`, { gate: ["service", "terminal"] })
  const original = await ready("opm")
  await replaceHelper(userRoot)
  let changed = false
  await view(
    `Isolated OPM PID ${original.pid} stays running: ${restartKeys} The harness changes the loader when the confirmation appears.\n` +
      `${confirmRestartKeys} Inspect the incomplete scan, then Esc to close.`,
    {
      onText: (text) => {
        // The title can be painted as a diff; the initial focus label is emitted as one span.
        if (changed || !text.includes("Cancelrestart")) return
        appendFileSync(`${userRoot}/program/fixture.ts`, "\n// changed during final confirmation\n")
        changed = true
      },
    },
  )
  assert.ok(changed, "The restart confirmation was not shown")
  await unchanged(original)
  await Bun.write(`${control}/throw-service`, "")
  await fs.unlink(`${control}/release-service`)
  await view(
    `Isolated OPM PID ${original.pid} will stop without replacement: ${restartKeys} ${confirmRestartKeys}\n` +
      "Inspect the service bootstrap error and the message that the previous service was not restored; Esc to close.",
    { gate: ["service"] },
  )
  await noOwner()
}

async function visualFailure(target: Target) {
  await addLoader()
  await Bun.write(`${control}/throw-${target}`, "")
  await view(
    `No service at launch: expect a ${target} bootstrap error, then Esc to close. ` +
      (target === "service" ? "No service will remain." : "Only the newly registered isolated service will remain."),
    { gate: target === "service" ? ["service"] : ["service", "terminal"] },
  )
  if (target === "service") return noOwner()
  const owner = await ready("opm")
  await fs.unlink(`${control}/throw-terminal`)
  await fs.unlink(`${control}/release-terminal`)
  await view(`Retry against isolated OPM PID ${owner.pid}; terminal bootstrap should now complete. ${tuiExit}`, {
    gate: ["terminal"],
  })
  await unchanged(owner)
}

async function visualProject() {
  await addLoader(projectRoot)
  await view(
    `No service: inspect the consent warning and ${projectRoot}/loader.ts. Esc cancels without starting a service.`,
  )
  await noOwner()
  await view(`No service: consent will start an isolated OPM service. ${projectKeys} ${tuiExit}`, {
    gate: ["service", "terminal"],
  })
  await ready("opm")
}

async function visualSelection() {
  await addLoader()
  await addLoader(projectRoot)
  await replaceHelper(projectRoot)
  await view(
    `No service: inspect both loader groups. Down to the project row → Enter. There is no Done page.\n` +
      `Consent will start an isolated OPM service. ${projectKeys} ${tuiExit}`,
    { gate: ["service", "terminal"] },
  )
  await ready("opm")
}

async function visualStock() {
  await view(`No managed service: --standalone uses only a private server. ${tuiExit}`, { args: ["--standalone"] })
  await noOwner()
  const child = Bun.spawn([stock, "serve", "--service"], { stdout: "ignore", stderr: "inherit" })
  const original = await ready("stock")
  assert.equal(child.pid, original.pid)
  const owner = `Isolated stock PID ${original.pid}`
  await view(`${owner} stays running: --server connects directly without loader recovery. ${tuiExit}`, {
    args: ["--server", url],
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: (await readRegistration("visual stock endpoint")).password },
  })
  await unchanged(original)
  await view(`${owner} stays running: Right → Launch stock → Enter. ${tuiExit}`)
  await unchanged(original)
  await view(`${owner} stays running: ${switchKeys} No loader is present. Inspect recovery, then Esc to close.`)
  await unchanged(original)
  await addLoader()
  await view(`${owner} will be replaced by OPM: ${switchKeys} ${tuiExit}`, { gate: ["service", "terminal"] })
  await stockProbe(await ready("opm"))
}

async function view(
  instructions: string,
  options: {
    bin?: string
    args?: string[]
    env?: NodeJS.ProcessEnv
    gate?: Target[]
    onText?: (text: string) => void
    monitor?: (pid: number, signal: AbortSignal, abort: (reason: string) => void) => Promise<void>
    loaderScreen?: boolean
  } = {},
) {
  const gates = await Promise.all(
    (options.gate ?? []).map(async (target) => ({
      target,
      count: (await targetMarkers(target, "entered")).length + 1,
    })),
  )
  assert.ok(process.stdin.isTTY && process.stdout.isTTY, "The visual namespace did not inherit a terminal")
  console.log(
    `\n${instructions}\nPress Enter to launch. Ctrl-] during a screen aborts the walkthrough.\n` +
      "If your terminal intercepts Ctrl-], use the screen's normal exit (in the main TUI: Esc, then Ctrl-P → Exit the app).",
  )
  // No event handler may read from stdin while the launch prompt is waiting.
  assert.ok(readSync(0, Buffer.alloc(4096), 0, 4096, null) > 0, "Terminal closed before launch")
  const decoder = new TextDecoder()
  let tail = ""
  let failure: unknown
  const loaderScreenSeen = new Set<"screen" | Target>()
  const child = Bun.spawn([options.bin ?? opm, ...(options.args ?? [])], {
    cwd: project,
    env: options.env,
    terminal: {
      cols: process.stdout.columns,
      rows: process.stdout.rows,
      data(_terminal, bytes) {
        if (options.onText || options.loaderScreen) {
          try {
            tail = (tail + decoder.decode(bytes, { stream: true })).slice(-8192)
            const text = stripVTControlCharacters(tail).replace(/\s+/g, "")
            options.onText?.(text)
            if (options.loaderScreen) {
              if (text.includes(loaderScreenPreparing.replaceAll(" ", ""))) loaderScreenSeen.add("screen")
              if (text.includes(servicePaint.replaceAll(" ", ""))) loaderScreenSeen.add("service")
              if (text.includes(terminalPaint.replaceAll(" ", ""))) loaderScreenSeen.add("terminal")
            }
          } catch (error) {
            failure = error
            child.kill("SIGKILL")
          }
        }
        process.stdout.write(bytes)
      },
    },
  })
  const terminal = child.terminal
  assert.ok(terminal)
  const wasRaw = process.stdin.isRaw
  const monitoring = new AbortController()
  let monitor: Promise<void> | undefined
  const abort = (reason: string) => {
    failure ??= new Error(reason)
    child.kill("SIGKILL")
  }
  const input = visualInput(
    (bytes) => terminal.write(bytes),
    () => abort("Visual walkthrough aborted by Ctrl-]"),
  )
  const interrupt = () => abort("Visual walkthrough interrupted")
  const resize = () => terminal.resize(process.stdout.columns, process.stdout.rows)
  const gate = async () => {
    const visualGates = options.loaderScreen ? [{ target: "screen" as const, count: 0 }, ...gates] : gates
    for (const item of visualGates) {
      while (child.exitCode === null && child.signalCode === null) {
        const painted = !options.loaderScreen || loaderScreenSeen.has(item.target)
        const entered = item.target === "screen" || (await targetMarkers(item.target, "entered")).length >= item.count
        if (painted && entered) {
          if (!process.argv.includes("--fast")) await Bun.sleep(2_000)
          if (child.exitCode === null && child.signalCode === null)
            await Bun.write(`${control}/release-${item.target}`, "")
          break
        }
        await Bun.sleep(50)
      }
    }
  }
  try {
    process.stdin.setRawMode(true)
    process.stdin.on("data", input)
    process.stdin.resume()
    process.stdout.on("resize", resize)
    process.on("SIGINT", interrupt)
    process.on("SIGTERM", interrupt)
    monitor = options.monitor?.(child.pid, monitoring.signal, abort).catch((error) => {
      if (monitoring.signal.aborted) return
      failure ??= error
      child.kill("SIGKILL")
    })
    const [code] = await Promise.all([child.exited, gate()])
    if (failure) throw failure
    assert.equal(code, 0, "Visual launch did not exit cleanly")
    return child.pid
  } finally {
    monitoring.abort()
    process.stdin.off("data", input)
    process.stdin.pause()
    process.stdin.setRawMode(wasRaw)
    process.stdout.off("resize", resize)
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await child.exited
    terminal.close()
    if (child.signalCode) process.stdout.write("\x1b[<u\x1b[?1000;1002;1003;1004;1006;2004;1049l\x1b[?25h")
    await monitor
  }
}

async function markers(): Promise<Marker[]> {
  const log = Bun.file(eventsFile)
  if (!(await log.exists())) return []
  // appendFile writes a full line, but don't parse an in-progress final record.
  return (await log.text())
    .split("\n")
    .slice(0, -1)
    .map((line, index) => json<Marker>(`loader marker line ${index + 1}`, line))
}

async function targetMarkers(target: Target, phase: Marker["phase"]) {
  return (await markers()).filter((event) => event.target === target && event.phase === phase)
}

async function seen(target: Target, count = 1) {
  await until(
    `${target} bootstrap entry ${count}`,
    async () => (await targetMarkers(target, "entered")).length >= count,
  )
}

async function coldAndWarm() {
  await addLoader()
  await addLoader(projectRoot)
  await Bun.write(`${control}/emit-raw-service-output`, "")
  const config = json<object>("fixture stock service configuration", await Bun.file(serviceConfig).text())
  await Bun.write(
    serviceConfig,
    JSON.stringify({
      ...config,
      password: coldPassword,
      env: { OPENCODE_INTERNAL_OPM_LOADER: "saved handoff decoy" },
    }),
  )
  const original = await onPty("cold loader + identical project copy", async (pty) => {
    await pty.wait(launching)
    await seen("service")
    await pty.wait(servicePaint)
    assert.ok(!pty.includes(/Identicalcopies|Selectedgroup|MultipleOPMloaders|RunthisprojectOPMloader/))
    const [service] = await targetMarkers("service", "entered")
    assert.equal(service.directory, userRoot, "The trusted duplicate should win without project consent")
    assert.ok(!Object.hasOwn(service, "duplicateCopies"), "Service received terminal duplicate context")
    await staysBlocked(async () => {
      pty.alive()
      assert.ok(!pty.includes(terminalPaint) && !pty.includes(homePrompt), "Service progress opened the terminal stage")
      assert.ok(!(await targetMarkers("terminal", "entered")).length, "Terminal ran while service was pending")
      assert.equal((await targetMarkers("service", "returned")).length, 0, "Service gate was no longer held")
      assert.equal(await Bun.file(file).exists(), false, "Service published registration before bootstrap returned")
      assert.notEqual(
        await healthStatus(coldPassword),
        200,
        "Service was authenticated-ready before bootstrap returned",
      )
    })
    await release("service")
    const owner = await ready("opm")
    assert.equal(service.pid, owner.pid, "Bootstrap did not run in the registered service process")
    await pty.wait(terminalPaint)
    await seen("terminal")
    await staysBlocked(() => {
      pty.alive()
      assert.ok(!pty.includes(homePrompt), "Main TUI opened while terminal bootstrap was pending")
    })
    await release("terminal")
    await finishTui(pty)
    assert.ok(!pty.includes(/FixtureRawService(?:Stdout|Stderr)/), "Raw service output reached the launching terminal")
    await assertCounts(1, 1)
    assert.deepEqual(
      (await markers()).map(({ target, phase }) => `${target}:${phase}`),
      [
        "module:import",
        "service:entered",
        "service:returned",
        "module:import",
        "terminal:entered",
        "terminal:returned",
      ],
    )
    assert.deepEqual(await targetMarkers("terminal", "returned"), [
      {
        target: "terminal",
        phase: "returned",
        revision: "alpha",
        directory: userRoot,
        pid: pty.pid,
        duplicateCopies: 1,
      },
    ])
    return owner
  })
  await onPty("warm loader", async (pty) => {
    await pty.wait(homePrompt)
    assert.ok(!pty.includes(launching), "Warm reuse displayed the cold launch stage")
    assert.ok(!pty.includes(servicePaint), "Warm reuse displayed service-bootstrap progress")
    await finishTui(pty)
    const warm = (await targetMarkers("terminal", "returned"))[1]
    assert.equal(warm?.pid, pty.pid)
    assert.ok(!Object.hasOwn(warm, "duplicateCopies"), "Warm terminal received duplicate context again")
  })
  await unchanged(original)
  await assertCounts(1, 2)
  await stockProbe(original)
  console.log(`  warm reuse retained OPM PID ${original.pid} and service ID ${original.id}`)
}

async function loaderScreenSmoke(visual = false) {
  await noOwner()
  await fs.cp(loaderScreenFixture, userRoot, { recursive: true })
  if (visual) {
    await view(
      `Cold: after a blank frame, look for ${loaderScreenPaint}, service progress, and terminal progress. ${tuiExit}`,
      { loaderScreen: true, gate: ["service", "terminal"] },
    )
    const owner = await ready("opm")
    await fs.unlink(`${control}/release-screen`)
    await fs.unlink(`${control}/release-terminal`)
    await view(
      `Warm with --show-core-intro: expect a brief core intro, then loader terminal progress only. ${tuiExit}`,
      {
        args: ["--show-core-intro"],
        loaderScreen: true,
        gate: ["terminal"],
      },
    )
    await unchanged(owner)
    return
  }

  await Bun.write(`${control}/throw-screen`, "")
  await onPty("loader-screen acquisition failure recovers before recruitment", async (pty) => {
    await waitForLoaderScreen(pty)
    await Bun.write(`${control}/release-screen`, "")
    await pty.focus("Close")
    assert.ok(!pty.includes(homePrompt), "Failed startup screen entered the normal TUI")
    assert.equal((await targetMarkers("service", "entered")).length, 0)
    assert.equal((await targetMarkers("terminal", "entered")).length, 0)
    await noOwner()
    await dismiss(pty)
    assertLoaderScreenRestored(pty, true)
  })
  await fs.unlink(`${control}/throw-screen`)
  await fs.unlink(`${control}/release-screen`)

  const config = json<object>("loader-screen service configuration", await Bun.file(serviceConfig).text())
  await Bun.write(serviceConfig, JSON.stringify({ ...config, password: coldPassword }))
  const original = await onPty("cold loader-owned startup screen", async (pty) => {
    await showLoaderScreen(pty, () =>
      staysBlocked(async () => {
        pty.alive()
        assert.ok(!pty.includes(coreIntro) && !pty.includes("Waiting for the local service"))
        assert.match(pty.outputFrom(0), /\x1b\[48;2;8;8;8m/)
        assert.ok(!pty.includes(servicePaint) && !pty.includes(terminalPaint))
        await noOwner()
        assert.equal((await targetMarkers("service", "entered")).length, 0)
      }),
    )
    await pty.wait(servicePaint)
    await seen("service")
    await staysBlocked(async () => {
      pty.alive()
      assert.ok(!pty.includes(terminalPaint) && !pty.includes(homePrompt))
      assert.equal((await targetMarkers("service", "returned")).length, 0)
      assert.equal((await targetMarkers("terminal", "entered")).length, 0)
      assert.equal(
        await Bun.file(file).exists(),
        false,
        "Service published readiness before service bootstrap returned",
      )
      assert.notEqual(await healthStatus(coldPassword), 200, "Service was authenticated-ready during loader progress")
    })
    await release("service")
    const owner = await ready("opm")
    assert.equal((await targetMarkers("service", "returned"))[0]?.pid, owner.pid)
    await finishLoaderScreen(pty, 1)
    assert.deepEqual(
      (await markers()).filter((event) => event.target !== "module").map((event) => `${event.target}:${event.phase}`),
      ["service:entered", "service:returned", "terminal:entered", "terminal:returned"],
    )
    return owner
  })

  await fs.unlink(`${control}/release-screen`)
  await fs.unlink(`${control}/release-terminal`)
  await onPty(
    "warm startup with core intro before the loader screen",
    async (pty) => {
      await pty.wait(coreIntro)
      await showLoaderScreen(pty, () => unchanged(original))
      await finishLoaderScreen(pty, 2)
      assert.ok(!pty.includes(servicePaint), "Warm startup rendered service bootstrap progress")
      assert.equal((await targetMarkers("service", "entered")).length, 1, "Warm startup bootstrapped the service again")
      await unchanged(original)
    },
    opm,
    ["--show-core-intro"],
  )

  await fs.unlink(`${control}/release-screen`)
  await fs.unlink(`${control}/release-terminal`)
  await Bun.write(`${control}/throw-terminal`, "")
  await onPty("terminal bootstrap failure returns to core recovery", async (pty) => {
    await showLoaderScreen(pty, () => unchanged(original))
    await pty.wait(terminalPaint)
    await seen("terminal", 3)
    await release("terminal")
    await assertBootstrapFailure(pty, "terminal")
    await pty.focus("Close")
    assert.equal((await targetMarkers("terminal", "throwing"))[0]?.pid, pty.pid)
    await assertLoaderScreenLifecycle(pty)
    await dismiss(pty)
    assertLoaderScreenRestored(pty, true)
  })
  await unchanged(original)
  await fs.unlink(`${control}/throw-terminal`)
  await fs.unlink(`${control}/release-screen`)
  await fs.unlink(`${control}/release-terminal`)
  await onPty("retry after recovery retains the verified service", async (pty) => {
    await showLoaderScreen(pty, () => unchanged(original))
    await finishLoaderScreen(pty, 4)
    assert.ok(!pty.includes(servicePaint))
  })
  await unchanged(original)

  const startupImports = await Bun.file(`${control}/loader-screen-imports`).text()
  for (const args of [["--skip-loader-screen"], ["--show-core-intro", "--skip-loader-screen"]]) {
    await fs.unlink(`${control}/release-terminal`)
    await onPty(
      `core loading only with ${args.join(" ")}`,
      async (pty) => {
        await pty.wait(coreIntro)
        await pty.wait(terminalPaint)
        assert.ok(!pty.includes(loaderScreenPreparing) && !pty.includes(loaderScreenPaint))
        assert.equal(await Bun.file(`${control}/loader-screen-imports`).text(), startupImports)
        assert.equal((await targetMarkers("terminal", "entered")).at(-1)?.pid, pty.pid)
        await release("terminal")
        await finishTui(pty)
        assert.equal((await targetMarkers("terminal", "returned")).at(-1)?.pid, pty.pid)
        assertLoaderScreenRestored(pty)
      },
      opm,
      args,
    )
    await unchanged(original)
  }

  const before = await markers()
  await stopLoaderScreenService()
  await onPty(
    "stock ignores the staged screen fixture",
    async (pty) => {
      await finishTui(pty)
      assert.ok(!pty.includes(loaderScreenPreparing) && !pty.includes(loaderScreenPaint))
      assertLoaderScreenRestored(pty)
    },
    stock,
  )
  await ready("stock")
  assert.deepEqual(await markers(), before, "Stock evaluated the loader")
  await stopLoaderScreenService()

  await fs.rename(userRoot, `${userRoot}.startup-screen`)
  await addLoader()
  await onPty("bootstrap-only loader remains compatible", async (pty) => {
    await pty.wait(coreIntro)
    await pty.wait(launching)
    await finishTui(pty)
    assert.ok(!pty.includes(loaderScreenPreparing) && !pty.includes(loaderScreenPaint))
    assertLoaderScreenRestored(pty)
  })
  const legacy = await ready("opm")
  assert.equal((await targetMarkers("service", "returned")).at(-1)?.pid, legacy.pid)
  assert.equal((await targetMarkers("terminal", "returned")).length, 6)
}

async function showLoaderScreen(pty: Pty, beforeRelease: () => Promise<void>) {
  await waitForLoaderScreen(pty)
  assert.ok(!pty.includes(loaderScreenPaint), "Loader view advanced before its gate opened")
  assert.equal(pty.screenTransitions(), 1, "Loader startup did not use the original alternate screen")
  await beforeRelease()
  const from = pty.outputFrom(0).length
  await Bun.write(`${control}/release-screen`, "")
  await pty.wait(loaderScreenPaint, from)
}

async function waitForLoaderScreen(pty: Pty) {
  await until("loader drawing its first startup frame", () => {
    pty.alive()
    assert.ok(
      !pty.includes(servicePaint) && !pty.includes(terminalPaint) && !pty.includes(homePrompt),
      "Startup advanced without the loader acquiring the fullscreen surface",
    )
    return pty.includes(loaderScreenPreparing)
  })
}

async function finishLoaderScreen(pty: Pty, terminalCount: number) {
  await pty.wait(terminalPaint)
  await seen("terminal", terminalCount)
  assert.equal((await targetMarkers("terminal", "entered")).at(-1)?.pid, pty.pid)
  await staysBlocked(() => {
    pty.alive()
    assert.ok(!pty.includes(homePrompt), "Home appeared before terminal bootstrap returned")
    assert.equal(pty.screenTransitions(), 1, "Loader stages left or reentered the alternate screen")
  })
  await release("terminal")
  await pty.wait(homePrompt)
  assert.equal(pty.screenTransitions(), 1, "Home was painted on a second alternate screen")
  await assertLoaderScreenLifecycle(pty)
  await finishTui(pty)
  assertLoaderScreenRestored(pty)
}

async function assertLoaderScreenLifecycle(pty: Pty) {
  const records = (await Bun.file(`${control}/loader-screen.jsonl`).text())
    .trimEnd()
    .split("\n")
    .map((line) => json<{ pid: number; phase: string; width?: number; height?: number }>("loader screen event", line))
    .filter((event) => event.pid === pty.pid)
  assert.deepEqual(
    records.map((event) => event.phase),
    ["mounted", "disposed"],
  )
  assert.equal(records[0].width, 120)
  assert.equal(records[0].height, 40)
}

function assertLoaderScreenRestored(pty: Pty, recovered = false) {
  const output = pty.outputFrom(0)
  const sequence = [...output.matchAll(/\x1b\[\?1049([hl])/g)].map((match) => match[1]).join("")
  assert.match(
    sequence,
    recovered ? /^h(?:lh)?l$/ : /^hl$/,
    recovered ? "Recovery did not restore the terminal" : "Startup and Home must use one alternate-screen lifetime",
  )
  assert.match(output.slice(output.lastIndexOf("\x1b[?1049l")), /\x1b\[\?25h/, "Exit did not restore the cursor")
}

async function stopLoaderScreenService() {
  const stopped = await command(stock, ["service", "stop"])
  assert.equal(stopped.code, 0, stopped.output)
  await noOwner()
}

async function namedHooks(visual = false) {
  await noOwner()
  await fs.cp("/fixture/named-hooks", userRoot, { recursive: true })

  const show = (label: string, mode: Mode) => {
    const bin = mode === "opm" ? opm : stock
    const placeholder = mode === "opm" ? `${homePrompt}… "${namedHookPrompt}"` : homePrompt
    if (visual)
      return view(
        `${label}: look for “${placeholder}” in the normal prompt. Do not submit a prompt; exit with Ctrl-D.`,
        { bin },
      )
    return onPty(
      label,
      async (pty) => {
        await pty.wait(placeholder)
        pty.key(exit)
        await pty.exited()
        if (mode === "stock") assert.ok(!pty.includes(namedHookPrompt), `${label}: rendered the named-hook placeholder`)
        return pty.pid
      },
      bin,
    )
  }

  const cold = await show("Cold OPM launch with no service", "opm")
  const owner = await ready("opm")
  const registrations: { target: Target; pid: number }[] = [
    { target: "service", pid: owner.pid },
    { target: "terminal", pid: cold },
  ]
  assert.deepEqual(await namedHookMarkers(), registrations)

  const title = "Disposable named-hook smoke session"
  const session = await namedHookSessionAPI<{ id: string; title: string }>("/api/session", {
    title,
    location: { directory: project },
  })
  assert.equal(session.title, title, "POST session must return the original title")
  assert.ok(typeof session.id === "string" && session.id.length > 0, "POST session must return a session ID")
  const projected = `OPM Hook: ${title}`
  const checkSession = async (expected: string) => {
    const endpoint = `/api/session/${encodeURIComponent(session.id)}`
    const denied = await fetch(`${url}${endpoint}`, { signal: AbortSignal.timeout(1_500), redirect: "error" })
    assert.equal(denied.status, 401, "Unauthenticated session GET must be rejected")
    const data = await namedHookSessionAPI<typeof session>(endpoint)
    assert.equal(data.id, session.id)
    assert.equal(data.title, expected, "Authenticated session GET title")
    const listed = await namedHookSessionAPI<(typeof session)[]>("/api/session")
    assert.equal(listed.find((entry) => entry.id === session.id)?.title, title, "Unpatched session list title")
    console.log(`  Session GET: ${data.title}; session list: ${title}`)
  }
  await checkSession(projected)

  const warm = await show(`Warm OPM launch against isolated service PID ${owner.pid}`, "opm")
  await unchanged(owner)
  registrations.push({ target: "terminal", pid: warm })
  assert.deepEqual(await namedHookMarkers(), registrations, "Warm launch must not register service hooks again")
  await checkSession(projected)
  console.log(`  Warm reuse retained OPM PID ${owner.pid}, service ID ${owner.id}, and loader fingerprint`)

  // Retain both the fixture and the database; only the executable changes for the stock control.
  const stopped = await command(stock, ["service", "stop"])
  assert.equal(stopped.code, 0, "Could not stop the isolated OPM service for the stock control")
  await noOwner()
  await show("Stock control with the same staged loader and session", "stock")
  await ready("stock")
  await checkSession(title)
  assert.deepEqual(await namedHookMarkers(), registrations, "Stock must not register any named hooks")
}

async function namedHookMarkers() {
  const log = await Bun.file(namedHookEvents).text()
  assert.ok(log.endsWith("\n"), "Named-hook marker file must contain complete JSON lines")
  return log
    .slice(0, -1)
    .split("\n")
    .map((line, index) => json<{ target: Target; pid: number }>(`named-hook marker line ${index + 1}`, line))
}

async function namedHookSessionAPI<T>(endpoint: string, body?: { title: string; location: { directory: string } }) {
  const registration = await readRegistration("named-hook session request")
  const response = await fetch(`${url}${endpoint}`, {
    method: body ? "POST" : "GET",
    body: body && JSON.stringify(body),
    headers: {
      authorization: `Basic ${btoa(`opencode:${registration.password}`)}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(5_000),
    redirect: "error",
  })
  assert.equal(response.status, 200, `${body ? "POST" : "GET"} ${endpoint}`)
  return json<{ data: T }>(endpoint, await response.text()).data
}

async function stageMessaging(loader: string) {
  await noOwner()
  await fs.mkdir(userRoot, { recursive: true })
  await fs.copyFile(`${messagingFixture}/${loader}`, `${userRoot}/loader.ts`)
  await fs.copyFile(`${opmRuntime}/loader.ts`, `${userRoot}/base-loader.ts`)
  await fs.cp(`${opmRuntime}/loader`, `${userRoot}/loader`, { recursive: true })
  await Bun.write(`${home}/config/opencode/cli.json`, JSON.stringify({ tabs: { mode: "on" } }))
}

async function managerSmoke(visual = false) {
  await noOwner()
  await fs.mkdir(userRoot, { recursive: true })
  await fs.copyFile(`${opmRuntime}/loader.ts`, `${userRoot}/base-loader.ts`)
  await fs.copyFile("/fixture/manager-repatch/loader.ts", `${userRoot}/loader.ts`)
  await fs.cp(`${opmRuntime}/loader`, `${userRoot}/loader`, { recursive: true })

  const legacySpace = "\x00"
  const kittySpace = "\x1b[32;5u"
  const identity = "Matching loader identity"
  const title = "Disposable Manager session"
  const draft = "Manager Draft"
  const createSession = (name = title) =>
    namedHookSessionAPI<{ id: string; title: string }>("/api/session", {
      title: name,
      location: { directory: project },
    })
  async function activations(pid: number) {
    const marks = (await Bun.file(`${control}/manager-activation.jsonl`).text()).trimEnd().split("\n")
    return marks
      .map((line) =>
        json<{ target: Target; pid: number; sequence: number; phase: string; args: string[] }>(
          "Manager activation mark",
          line,
        ),
      )
      .filter((mark) => mark.pid === pid)
      .map(({ target, sequence, phase, args }) => ({ target, sequence, phase, args }))
  }
  const terminalActivation = (args: string[], home = false) =>
    ["bootstrap", "hook-registered", ...(home ? ["terminal-hook"] : [])].map((phase) => ({
      target: "terminal",
      sequence: 1,
      phase,
      args,
    }))
  async function opened(pty: Pty, from: number, owner: Owner) {
    await pty.wait(managerTitle, from)
    await pty.wait(identity, from)
    await pty.wait(new RegExp(`PID:${owner.pid}(?!\\d)`), from)
    await pty.wait(/Uptime:\d+(?:\.\d+)?s/, from)
    await pty.wait(userRoot, from)
  }
  async function palette(pty: Pty, query = "opm manager") {
    await pty.wait("Search commands", tuiHostSend(pty, tuiHostPalette))
    return tuiHostSend(pty, query)
  }
  function borderColors(output: string) {
    // Samples the same terminal cell across OpenTUI synchronized updates.
    return [...output.matchAll(/\x1b\[1;1H\x1b\[38;2;(\d+;\d+;\d+)m\x1b\[48;2;(\d+;\d+;\d+)m╭/g)].map(
      (match) => `${match[1]}/${match[2]}`,
    )
  }
  async function backToPrompt(pty: Pty, text: string, verifyReverse = false) {
    const from = tuiHostSend(pty, escape)
    await pty.wait(text, from)
    await until("Manager restored the native prompt cursor", () => {
      pty.alive()
      return pty.outputFrom(from).includes("\x1b[?25h")
    })
    if (verifyReverse) {
      const colors = borderColors(pty.outputFrom(from))
      const red = colors.map((color) => Number(color.split(";")[0]))
      assert.ok(red.length >= 2 && red[0] > red.at(-1)!, "No reverse border fade")
      console.log(`  PTY Escape: border faded ${colors[0]} → ${colors.at(-1)} before native cursor returned`)
    }
  }
  async function animation(pty: Pty, from: number, style: "hotkey" | "palette" | "off") {
    await pty.wait("[-]", from)
    const finalColor = "255;105;180/33;20;28"
    await until("settled pink border on dark rose", () => {
      pty.alive()
      return borderColors(pty.outputFrom(from)).includes(finalColor)
    })
    const raw = pty.outputFrom(from)
    const text = stripVTControlCharacters(raw)
    const colors = borderColors(raw)
    const sizes = [...text.matchAll(/╭(─+)╮/g)].map((match) => match[1].length + 2)
    const titleIndex = text.indexOf(managerTitle)
    const iconIndex = text.indexOf("[#]")
    assert.ok(sizes.includes(96) && sizes.includes(120), "No settled inner window and outer border at 120×40")
    assert.ok(iconIndex >= 0 && titleIndex > iconIndex, "No final Manager logo and title together")
    if (style === "off") {
      assert.ok(!sizes.some((size) => size < 96), "Reduced motion emitted intermediate geometry")
      assert.deepEqual([...new Set(colors)], [finalColor], "Reduced motion emitted a partial fade")
    } else {
      assert.ok(
        sizes.some((size) => size >= 24 && size < 96),
        "No intermediate grow geometry",
      )
      const intermediate = colors.slice(0, colors.indexOf(finalColor))
      assert.ok(new Set(intermediate).size >= 2, "No intermediate terminal border colors")
      console.log(`  PTY ${style} fade: ${intermediate[0]} → ${intermediate.at(-1)} → ${finalColor}`)
    }
    console.log(`  PTY ${style}: border widths ${[...new Set(sizes)].join(", ")}`)
    await geometry(pty, 120, 40, [[12, 6, 96, 28]])
  }

  if (visual) {
    await onPty("seed the isolated Manager service", finishTui)
    const owner = await ready("opm")
    const session = await createSession()
    await view(
      `In “${title}”, type an unsent draft. Use Ctrl-Space or Ctrl-P → ${managerCommand}; both use Grow and Fade. ` +
        `Check the isolated PID ${owner.pid}, loader path, and session. Resize to see the window scale or switch to one border. ` +
        "Use ↑/↓ and Enter, or single-click to select and double-click to run. Use the wheel or Page Up/Down to scroll. " +
        "Try Restart TUI: the draft returns after terminal repatch. " +
        "Esc closes Manager. Ctrl-P → Exit the app quits without submitting.",
      { args: ["--session", session.id] },
    )
    await unchanged(owner)
    return
  }

  const { owner, session } = await onPty("cold Manager terminal (legacy Ctrl-Space)", async (cold) => {
    await cold.wait(homePrompt)
    assert.ok(cold.includes(launching), "Cold Manager launch did not display the core startup")
    const owner = await ready("opm")
    const from = tuiHostSend(cold, legacySpace)
    await opened(cold, from, owner)
    await animation(cold, from, "hotkey")
    await cold.wait("No active session", from)
    await cold.wait("Session: none", from)
    await backToPrompt(cold, homePrompt, true)
    const session = await createSession()
    const args = ["--session", session.id]

    await onPty(
      "warm Manager terminal (Kitty Ctrl-Space)",
      async (warm) => {
        await warm.wait(title)
        assert.ok(!warm.includes(launching), "Warm Manager launch recruited a new service")
        await unchanged(owner)
        const screen = warm.screenTransitions()
        await until("Kitty keyboard disambiguation", () => {
          warm.alive()
          return (Number([...warm.outputFrom(0).matchAll(/\x1b\[>(\d+)u/g)].at(-1)?.[1]) & 1) === 1
        })
        await warm.wait(draft, tuiHostSend(warm, draft))
        assert.ok(!warm.includes(managerTitle), "Plain Space opened Manager")
        const from = tuiHostSend(warm, kittySpace)
        await opened(warm, from, owner)
        await warm.wait(title, from)
        await warm.wait("Session: none", from)
        await warm.wait(`Session: ${session.id}`, from)
        const uuid = /(?<!ses_)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g
        assert.equal(
          new Set(warm.outputFrom(from).match(uuid)).size,
          2,
          "Expected two distinct discoverable terminal IDs",
        )

        await geometry(warm, 120, 40, [[12, 6, 96, 28]])
        warm.resize(180, 60)
        await geometry(warm, 180, 60, [[18, 9, 144, 42]])
        warm.resize(120, 40)
        await geometry(warm, 120, 40, [[12, 6, 96, 28]])
        warm.resize(44, 10)
        await geometry(warm, 44, 10, [])
        warm.key("\x1b[6~") // Page Down scrolls without moving selection.
        await painted(warm, /\[>\] > Restart TUI/, 44, 10)
        warm.key("\x1b[5~")
        await painted(warm, "Managed service", 44, 10)
        await warm.wait(`Session: ${session.id}`, tuiHostSend(warm, "\x1b[F"))
        const restore = warm.outputFrom(0).length
        warm.resize(120, 40)
        await geometry(warm, 120, 40, [[12, 6, 96, 28]])
        await warm.wait("Connected terminals", restore)
        await backToPrompt(warm, draft)
        // The native renderer emits only the newly typed cells on a differential repaint.
        await warm.wait("Tail", tuiHostSend(warm, "Tail"))
        assert.equal(warm.screenTransitions(), screen, "Manager used a separate alternate-screen lifetime")

        await finishTui(cold)
        const search = await palette(warm)
        await warm.wait(managerCommand, search)
        const results = stripVTControlCharacters(warm.outputFrom(search))
        assert.equal(results.match(/Open OPM Manager/g)?.length, 1)
        assert.doesNotMatch(results, /Icon reveal|Open OPM Manager — Grow/)
        const reopen = tuiHostSend(warm, enter)
        await opened(warm, reopen, owner)
        await animation(warm, reopen, "palette")
        await warm.wait(title, reopen)
        await warm.wait(`Session: ${session.id}`, reopen)
        assert.equal(
          new Set(warm.outputFrom(reopen).match(uuid)).size,
          1,
          "Disconnected terminal remained discoverable",
        )
        await backToPrompt(warm, `${draft}Tail`)
        await tuiHostFinish(warm)
      },
      opm,
      args,
      process.env,
      { kitty: true },
    )
    return { owner, session }
  })

  await onPty(
    "Manager palette-only override",
    async (pty) => {
      await pty.wait(title)
      pty.key(legacySpace)
      await pty.wait(managerCommand, await palette(pty))
      assert.ok(!pty.includes(managerTitle), "Palette-only mode retained the shortcut")
      await opened(pty, tuiHostSend(pty, enter), owner)
      await backToPrompt(pty, title)
      await tuiHostFinish(pty, false)
    },
    opm,
    ["--session", session.id],
    { ...process.env, OPM_MANAGER_KEY: "none" },
  )

  await onPty(
    "Manager custom shortcut",
    async (pty) => {
      await pty.wait(title)
      await opened(pty, tuiHostSend(pty, "\x1b[19~"), owner)
      await backToPrompt(pty, title)
      await tuiHostFinish(pty, false)
    },
    opm,
    ["--session", session.id],
    { ...process.env, OPM_MANAGER_KEY: "f8" },
  )

  await unchanged(owner)
  async function unsent(id = session.id) {
    const endpoint = `/api/session/${id}`
    assert.deepEqual(await namedHookSessionAPI<unknown[]>(`${endpoint}/message`), [], "Found a submitted message")
    assert.deepEqual(await namedHookSessionAPI<unknown[]>(`${endpoint}/inbox`), [], "Found queued work")
    assert.equal((await namedHookSessionAPI<typeof session>(endpoint)).id, id)
  }
  await unsent()
  console.log(
    `  Cold and warm Manager used verified OPM PID ${owner.pid}, instance ${owner.id}, loader ${owner.fingerprint}`,
  )

  function expectNew(previous: Owner, next: Owner) {
    assert.notEqual(next.id, previous.id, "Expected a new service instance")
    assert.notEqual(next.pid, previous.pid, "Expected a new service process")
    assert.equal(next.fingerprint, previous.fingerprint, "Replacement selected a different loader")
  }
  function paintedRows(pty: Pty, width: number, height: number) {
    // The renderer emits cells only when they change, so shifting a dialog marker
    // need not repaint the surrounding words. Reconstruct its absolute-positioned rows.
    const lines = Array.from({ length: height }, () => Array<string>(width).fill(" "))
    let row = 0
    let col = 0
    const output = pty.outputFrom(0).split("\x1b[?1049h").at(-1)!
    for (const token of output.matchAll(/\x1b\[(?:([\d]*);?([\d]*)([Hf])|[0-?]*[ -/]*[@-~])|[^\x1b]+/g)) {
      if (token[3]) {
        row = Number(token[1] || "1") - 1
        col = Number(token[2] || "1") - 1
      } else if (token[0] === "\x1b[2J") {
        for (const line of lines) line.fill(" ")
      } else if (!token[0].startsWith("\x1b")) {
        for (const char of token[0]) {
          if (char < " ") continue
          if (lines[row] && col < width) lines[row][col] = char
          col += char.codePointAt(0)! < 128 ? 1 : Bun.stringWidth(char)
        }
      }
    }
    return lines.map((line) => line.join(""))
  }
  async function painted(pty: Pty, text: string | RegExp, width = 120, height = 40) {
    await until(`painted Manager text ${text}`, () => {
      pty.alive()
      return paintedRows(pty, width, height).some((line) =>
        typeof text === "string" ? line.includes(text) : text.test(line),
      )
    })
  }
  async function geometry(pty: Pty, width: number, height: number, inner: number[][]) {
    const frames = [[0, 0, width, height], ...inner]
    await until(`settled ${width}×${height} Manager frames ${JSON.stringify(frames)}`, () => {
      pty.alive()
      const lines = paintedRows(pty, width, height)
      const actual = lines.flatMap((line, y) =>
        [...line.matchAll(/╭─+╮|╰─+╯/g)].map((mark) => [mark.index, y, mark[0]]),
      )
      if (actual.length !== frames.length * 2) return false
      return frames.every(
        ([x, y, w, h]) =>
          lines[y].slice(x, x + w) === `╭${"─".repeat(w - 2)}╮` &&
          lines[y + h - 1].slice(x, x + w) === `╰${"─".repeat(w - 2)}╯` &&
          lines.slice(y + 1, y + h - 1).every((line) => line[x] === "│" && line[x + w - 1] === "│"),
      )
    })
    console.log(`  PTY ${width}×${height} settled [x,y,width,height]: ${JSON.stringify(frames)}`)
  }
  async function select(pty: Pty, name: string, direction: "next" | "previous" = "next") {
    pty.key(direction === "next" ? down : tuiHostUp)
    await painted(pty, `> ${name}`)
  }
  async function tabsLeaveSelection(pty: Pty, selected: string, notSelected: RegExp) {
    for (const key of ["\t", "\x1b[Z"]) {
      pty.key(key)
      await staysBlocked(() => {
        pty.alive()
        const screen = paintedRows(pty, 120, 40).join("\n")
        assert.ok(screen.includes(selected), "Tab changed the selection")
        assert.doesNotMatch(screen, notSelected)
      })
    }
  }
  async function warning(pty: Pty, kind: "Restart" | "Stop") {
    const from = tuiHostSend(pty, enter)
    await pty.wait(`${kind} the shared service?`, from)
    await pty.wait("This can interrupt active work", from)
    await pty.wait("connected terminals.", from)
    await pty.wait(`> Cancel     ${kind}`, from)
    if (kind === "Stop") await pty.wait("Stopping exits this terminal to the shell.", from)
  }
  async function confirm(pty: Pty, kind: "Restart" | "Stop") {
    pty.key(right)
    await painted(pty, `Cancel   > ${kind}`)
    return tuiHostSend(pty, enter)
  }
  async function restartScreen(pty: Pty, from: number) {
    const enterScreen = "\x1b[?1049h"
    await until("alternate screen released and reacquired by TUI restart", () => {
      pty.alive()
      return /\x1b\[\?1049l[\s\S]*\x1b\[\?1049h/.test(pty.outputFrom(from))
    })
    return from + pty.outputFrom(from).indexOf(enterScreen) + enterScreen.length
  }
  await onPty("live terminal hook in each fresh Home runtime", async (pty) => {
    const placeholder = `${homePrompt}… "Repatch fixture"`
    await pty.wait(placeholder)
    for (const action of ["Restart TUI", "Reload config"]) {
      await opened(pty, tuiHostSend(pty, legacySpace), owner)
      if (action === "Reload config") await select(pty, action)
      const restored = await restartScreen(pty, tuiHostSend(pty, enter))
      await pty.wait(placeholder, restored)
      await unchanged(owner)
    }
    assert.deepEqual(await activations(pty.pid), Array.from({ length: 3 }, () => terminalActivation([], true)).flat())
    await finishTui(pty)
    console.log(
      `  Native Home used the reinstalled named hook initially and after both repatch actions (terminal PID ${pty.pid})`,
    )
  })
  const lifecycleDraft = "Unsent lifecycle draft"
  // An explicit empty --prompt exercises argument stripping without triggering native startup auto-submit.
  const startupArgs = ["--continue", "--prompt", ""]
  const replacement = await onPty(
    "compiled Manager lifecycle",
    async (pty) => {
      await pty.wait(title)
      await pty.wait(lifecycleDraft, tuiHostSend(pty, lifecycleDraft))
      const expected = terminalActivation(startupArgs)
      assert.deepEqual(await activations(pty.pid), expected)
      const decoy = await createSession("Newer continue decoy")
      assert.equal(
        (await namedHookSessionAPI<(typeof session)[]>("/api/session?limit=1&order=desc")).at(0)?.id,
        decoy.id,
      )
      pty.key("\x01") // native input.line.home (Ctrl+A)
      const open = () => opened(pty, tuiHostSend(pty, legacySpace), owner)
      const restartTui = async (draft: string) => {
        const from = tuiHostSend(pty, enter)
        const restored = await restartScreen(pty, from)
        await pty.wait(draft, restored)
        await pty.wait(title, restored)
        assert.doesNotMatch(stripVTControlCharacters(pty.outputFrom(restored)), /Newer continue decoy/)
        const output = pty.outputFrom(from)
        assert.deepEqual(
          [...output.matchAll(/\x1b\[\?1049([hl])/g)].map((m) => m[1]),
          ["l", "h"],
        )
        assert.ok(!stripVTControlCharacters(output).includes(launching))
        expected.push(...terminalActivation([]))
        assert.deepEqual(await activations(pty.pid), expected)
        assert.deepEqual(
          (await Bun.file(`/proc/${pty.pid}/cmdline`).text()).split("\0").filter(Boolean).slice(1),
          [],
          "Fresh image replayed raw startup arguments",
        )
        assert.deepEqual(
          (await activations(owner.pid)).map(({ phase, target, sequence }) => ({ phase, target, sequence })),
          [{ phase: "bootstrap", target: "service", sequence: 1 }],
        )
        await unchanged(owner)
        await unsent()
        await unsent(decoy.id)
      }
      await open()
      await restartTui(lifecycleDraft)
      pty.key("A")
      await painted(pty, `A${lifecycleDraft}`)
      await open()
      await select(pty, "Reload config")
      await Bun.write(`${home}/config/opencode/cli.json`, JSON.stringify({ animations: false }))
      await restartTui(`A${lifecycleDraft}`)
      pty.key("B")
      await painted(pty, `AB${lifecycleDraft}`)

      const motionOff = tuiHostSend(pty, legacySpace)
      await opened(pty, motionOff, owner)
      await animation(pty, motionOff, "off")
      await tabsLeaveSelection(pty, "> Restart TUI", /> (?:Reload config|Restart service|Stop service)/)
      await select(pty, "Stop service", "previous") // Up wraps from the first to the last action.
      await select(pty, "Restart TUI")
      await select(pty, "Reload config")
      await select(pty, "Restart service")
      await warning(pty, "Restart")
      await tabsLeaveSelection(pty, "> Cancel", /> Restart\s{2,}/)
      pty.key(enter) // confirm the untouched default Cancel
      await painted(pty, "Esc Back to OpenCode")
      await unchanged(owner)
      await warning(pty, "Restart")
      pty.key(right)
      await painted(pty, "Cancel   > Restart")
      await unchanged(owner) // selecting Confirm does not execute it
      pty.key("\x1b[D")
      await painted(pty, "> Cancel     Restart")
      pty.key(escape)
      await painted(pty, "Esc Back to OpenCode")
      await unchanged(owner)
      console.log(
        "  Up/Down wrap; Tab and Shift+Tab leave Overview and warning selection unchanged; default Cancel preserved owner",
      )
      await warning(pty, "Restart")
      const from = await confirm(pty, "Restart")
      await pty.wait("Restart service: completed", from)
      const next = await ready("opm")
      expectNew(owner, next)
      await pty.wait(new RegExp(`PID:${next.pid}(?!\\d)`), from) // automatic refresh over the new bridge
      await pty.wait(`Session: ${session.id}`, from)
      await backToPrompt(pty, `AB${lifecycleDraft}`)
      await tuiHostFinish(pty, false)
      await unsent()
      console.log(
        `  Same terminal PID ${pty.pid} ran fresh bootstrap and registered its named hook twice, restored draft/cursor without replay; service restart ${owner.pid} → ${next.pid} refreshed status`,
      )
      return next
    },
    opm,
    startupArgs,
  )

  const incumbent = await onPty(
    "Manager refuses stale service confirmation",
    async (pty) => {
      await pty.wait(title)
      const staleDraft = "Stale owner unsent draft"
      await pty.wait(staleDraft, tuiHostSend(pty, staleDraft))
      await opened(pty, tuiHostSend(pty, legacySpace), replacement)
      await select(pty, "Reload config")
      await select(pty, "Restart service")
      await warning(pty, "Restart")
      const next = await onPty(
        "independent Manager replaces the pinned owner",
        async (peer) => {
          await peer.wait(title)
          await opened(peer, tuiHostSend(peer, legacySpace), replacement)
          await select(peer, "Reload config")
          await select(peer, "Restart service")
          await warning(peer, "Restart")
          const from = await confirm(peer, "Restart")
          await peer.wait("Restart service: completed", from)
          const current = await ready("opm")
          expectNew(replacement, current)
          await peer.wait(new RegExp(`PID:${current.pid}(?!\\d)`), from)
          await backToPrompt(peer, title)
          await tuiHostFinish(peer, false)
          return current
        },
        opm,
        ["--session", session.id],
      )
      await pty.wait("Restart service failed. Try again.", await confirm(pty, "Restart"))
      await unchanged(next)
      await select(pty, "Stop service")
      await warning(pty, "Stop")
      await pty.wait("Stop service failed. Try again.", await confirm(pty, "Stop"))
      await unchanged(next)
      const before = await activations(pty.pid)
      const transitions = pty.screenTransitions()
      await select(pty, "Restart TUI")
      await pty.wait("Restart TUI failed. Try again.", tuiHostSend(pty, enter))
      await backToPrompt(pty, staleDraft)
      assert.equal(pty.screenTransitions(), transitions, "Owner mismatch tore down the old terminal")
      assert.deepEqual(await activations(pty.pid), before, "Owner mismatch started a new terminal bootstrap")
      await unchanged(next)
      await unsent()
      await tuiHostFinish(pty, false)
      console.log(
        `  Stale TUI restart preserved its draft; stale service restart and stop left replacement PID ${next.pid}, instance ${next.id} unchanged`,
      )
      return next
    },
    opm,
    ["--session", session.id],
  )

  await onPty(
    "Manager reports a terminal repatch setup failure without mutating the service",
    async (pty) => {
      await pty.wait(title)
      const failedDraft = "Repatch failure unsent draft"
      await pty.wait(failedDraft, tuiHostSend(pty, failedDraft))
      await opened(pty, tuiHostSend(pty, legacySpace), incumbent)
      const before = await activations(pty.pid)
      const gate = `${control}/fail-manager-bootstrap`
      await Bun.write(gate, "")
      try {
        const from = tuiHostSend(pty, enter)
        await pty.wait("did not complete terminal bootstrap", from)
        assert.ok(!pty.includes("PRIVATE_MANAGER_FAILURE_SENTINEL"), "Exposed private loader failure")
        assert.deepEqual(await activations(pty.pid), [
          ...before,
          { target: "terminal", sequence: 1, phase: "bootstrap", args: [] },
        ])
        pty.key(escape)
        await pty.exited()
        assert.match(pty.outputFrom(from), /did not restore its unsent draft/)
        await unchanged(incumbent)
        await unsent()
        console.log(
          "  Failed repatch reported redacted recovery and unrestored draft; service and inbox stayed unchanged",
        )
      } finally {
        await fs.unlink(gate)
      }
    },
    opm,
    ["--session", session.id],
  )

  type Point = [number, number]
  function mouse(code: number, [x, y]: Point, release = false) {
    // SGR mouse reports use one-based coordinates; paintedRows uses zero-based cells.
    return `\x1b[<${code};${x + 1};${y + 1}${release ? "m" : "M"}`
  }
  function clicks(point: Point, count = 1) {
    return (mouse(0, point) + mouse(0, point, true)).repeat(count)
  }
  function at(pty: Pty, text: string, onLine = text): Point {
    const rows = paintedRows(pty, 120, 40)
    const y = rows.findIndex((row) => row.includes(text) && row.includes(onLine))
    assert.notEqual(y, -1, `Missing drawn mouse target: ${text} (${onLine})`)
    return [rows[y].indexOf(text), y]
  }
  function modal(pty: Pty) {
    return paintedRows(pty, 120, 40).some((line) => line.includes("the shared service?"))
  }
  async function mouseReady(pty: Pty, from = 0, expectPaint = true) {
    await until("native SGR mouse capture ready", () => {
      pty.alive()
      const output = pty.outputFrom(from)
      const mode = [...output.matchAll(/\x1b\[\?1006([hl])/g)].at(-1)
      return mode?.[1] === "h" && (!expectPaint || output.indexOf("\x1b[?2026l", mode.index) !== -1)
    })
  }
  const config = `${home}/config/opencode/cli.json`
  await Bun.write(config, JSON.stringify({ mouse: false, animations: false }))
  await onPty(
    "mouse-disabled Manager retains keyboard controls",
    async (pty) => {
      await pty.wait(title)
      await opened(pty, tuiHostSend(pty, legacySpace), incumbent)
      const target = at(pty, "Restart service", "[+]")
      assert.doesNotMatch(pty.outputFrom(0), /\x1b\[\?1006h/, "Disabled mouse enabled native SGR mode")
      pty.key(clicks(target, 2))
      await staysBlocked(() => {
        assert.ok(!modal(pty), "Disabled mouse opened a warning")
        assert.deepEqual(at(pty, "Restart TUI", "> Restart TUI")[1], at(pty, "Restart TUI", "[>]")[1])
      })
      await select(pty, "Reload config")
      await select(pty, "Restart service")
      await warning(pty, "Restart")
      pty.key(enter)
      await painted(pty, "Esc Back to OpenCode")
      await unchanged(incumbent)
      await backToPrompt(pty, title)
      await tuiHostFinish(pty, false)
      console.log(
        "  Mouse off emitted no capture enable; synthetic double-click did nothing; keyboard cancellation worked",
      )
    },
    opm,
    ["--session", session.id],
  )

  await Bun.write(config, JSON.stringify({ mouse: true, animations: true }))
  const mouseOwner = await onPty(
    "native SGR mouse gestures in the actual Manager",
    async (pty) => {
      await pty.wait(title)
      const draft = "Mouse isolation unsent draft"
      await pty.wait(draft, tuiHostSend(pty, draft))
      const stockPoint = at(pty, draft)
      const from = tuiHostSend(pty, legacySpace)
      await opened(pty, from, incumbent)
      await animation(pty, from, "hotkey")
      await mouseReady(pty, from)

      const restart = at(pty, "Restart service", "[+]")
      const hover = tuiHostSend(pty, mouse(35, restart)) // move without a pressed button
      await until("native hover color", () => {
        pty.alive()
        return pty.outputFrom(hover).includes("\x1b[48;2;80;49;68m")
      })
      pty.key(mouse(0, restart, true)) // an unmatched release is not a click
      await painted(pty, "> Restart TUI")
      pty.key(clicks(restart))
      await painted(pty, "> Restart service")
      assert.ok(!modal(pty), "One click opened a warning")
      const [x, y] = restart
      pty.key(clicks([x + 1, y])) // same row, different cell disarms a double-click
      await staysBlocked(() => assert.ok(!modal(pty), "Two different cells opened a warning"))
      await unchanged(incumbent)

      pty.key(clicks(restart, 3)) // extra click must not fall through to the warning
      await painted(pty, "> Cancel     Restart")
      await unchanged(incumbent)
      pty.key(clicks(stockPoint) + mouse(65, [1, 1])) // modal backdrop and wheel are inert
      await staysBlocked(() => assert.ok(modal(pty), "Backdrop or wheel dismissed the warning"))
      const cancel = at(pty, "Cancel", "> Cancel     Restart")
      pty.key(clicks(cancel, 2))
      await painted(pty, "Esc Back to OpenCode")
      await unchanged(incumbent)

      pty.key(clicks(restart, 2))
      await painted(pty, "> Cancel     Restart")
      const confirmRestart = at(pty, "Restart", "> Cancel     Restart")
      const serviceBootstraps = async () =>
        (await Bun.file(`${control}/manager-activation.jsonl`).text())
          .split("\n")
          .filter((line) => line.includes('"target":"service"') && line.includes('"phase":"bootstrap"')).length
      const before = await serviceBootstraps()
      const clicked = tuiHostSend(pty, clicks(confirmRestart))
      pty.key(clicks(confirmRestart)) // a separate immediate trailing gesture
      await pty.wait("Restart service: completed", clicked)
      const next = await ready("opm")
      expectNew(incumbent, next)
      await pty.wait(new RegExp(`PID:${next.pid}(?!\\d)`), clicked)
      await staysBlocked(async () => {
        await unchanged(next)
        assert.equal(await serviceBootstraps(), before + 1, "Mouse confirmation recruited more than one service")
      })

      const resize = pty.outputFrom(0).length
      pty.resize(44, 10)
      await geometry(pty, 44, 10, [])
      // A quiet post-barrier frame need not emit VT bytes. Render a keyboard-selected row
      // after mode restoration, then prove that real wheel input scrolls without moving it.
      await mouseReady(pty, resize, false)
      pty.key(down)
      await painted(pty, "> Restart TUI", 44, 10)
      pty.key(mouse(64, [10, 5]).repeat(12))
      await painted(pty, "Managed service", 44, 10)
      pty.key(mouse(65, [10, 5]).repeat(6))
      await painted(pty, "> Restart TUI", 44, 10)
      assert.ok(!paintedRows(pty, 44, 10).some((line) => line.includes("Managed service")), "Wheel did not scroll")
      const restore = pty.outputFrom(0).length
      pty.resize(120, 40)
      await geometry(pty, 120, 40, [[12, 6, 96, 28]])
      await mouseReady(pty, restore, false)
      await backToPrompt(pty, draft)
      pty.key("Tail")
      await painted(pty, `${draft}Tail`)
      await unsent()

      const reopen = tuiHostSend(pty, legacySpace)
      await opened(pty, reopen, next)
      await animation(pty, reopen, "hotkey")
      await mouseReady(pty, reopen)
      const start = tuiHostSend(pty, clicks(at(pty, "Reload config", "[=]"), 2))
      const restored = await restartScreen(pty, start)
      await pty.wait(`${draft}Tail`, restored)
      await unchanged(next)
      await unsent()
      await tuiHostFinish(pty, false)
      console.log(
        "  Native mouse: select only, exact double-click, fresh cancel/confirm, one replacement, wheel, draft focus, and Reload config",
      )
      return next
    },
    opm,
    ["--session", session.id],
  )

  await onPty(
    "Manager stops service and returns to shell",
    async (pty) => {
      await pty.wait(title)
      await opened(pty, tuiHostSend(pty, legacySpace), mouseOwner)
      await select(pty, "Reload config")
      await select(pty, "Restart service")
      await select(pty, "Stop service")
      await warning(pty, "Stop")
      pty.key(enter)
      await painted(pty, "Esc Back to OpenCode")
      await unchanged(mouseOwner)
      await warning(pty, "Stop")
      const from = await confirm(pty, "Stop")
      await pty.wait("MANAGER_RETURNED_TO_SHELL:0", from)
      const output = pty.outputFrom(from)
      assert.ok(
        output.indexOf("\x1b[?1049l") >= 0 &&
          output.indexOf("\x1b[?1049l") < output.indexOf("MANAGER_RETURNED_TO_SHELL:0"),
      )
      await staysBlocked(noOwner)
      pty.key("exit\r")
      await pty.exited()
      console.log(`  Verified stop removed PID ${mouseOwner.pid} and returned to the synthetic shell`)
    },
    "/bin/sh",
    [
      "-c",
      '"$@"; status=$?; printf "MANAGER_RETURNED_TO_SHELL:%s\\n" "$status"; exec /bin/sh -i',
      "sh",
      opm,
      "--session",
      session.id,
    ],
  )
  await noOwner()
  await onPty(
    "stock with the real Manager loader staged",
    async (pty) => {
      await pty.wait(homePrompt)
      pty.key(legacySpace)
      await pty.wait("No results found", await palette(pty))
      assert.ok(!pty.includes(managerTitle) && !pty.includes(managerCommand), "Stock exposed the Manager")
      await pty.wait(homePrompt, tuiHostSend(pty, escape))
      await finishTui(pty)
    },
    stock,
  )
  await ready("stock")
}

async function messagingSessions(prefix = "OPM Messaging Foreground") {
  const create = (name: string) =>
    namedHookSessionAPI<{ id: string; title: string }>("/api/session", {
      title: `${prefix} ${name}`,
      location: { directory: project },
    })
  return { alpha: await create("Alpha"), beta: await create("Beta") }
}

async function visualMessaging() {
  await stageMessaging("visual-loader.ts.txt")
  try {
    await onPty("seed messaging service", finishTui, opm, [], { ...process.env, OPM_DEMO_ROLE: "seed" })
    const owner = await ready("opm")
    const { alpha, beta } = await messagingSessions("Messaging")
    const args = ["--session", alpha.id]
    const env = { ...process.env, OPM_DEMO_ALPHA: alpha.id, OPM_DEMO_BETA: beta.id }
    const registered = (pid: number) => Bun.file(`${control}/messaging-visual-ready-${pid}`).exists()
    if (process.argv.includes("--two-terminals")) {
      const manual = { ...env, OPM_DEMO_MANUAL: "1" }
      await view(
        "This terminal is the driver. A new Kitty window is the peer. Both start on Messaging Alpha.\n" +
          "In each terminal: Ctrl-P → type OPM Messaging Demo → Enter. Wait for Setup: ready, then press d to refresh.\n" +
          "With Alpha=2 Beta=0: try s (2 deliveries) and r (ambiguous) from each terminal. Watch Receipt on the other panel.\n" +
          "In the peer only: Esc → Ctrl-X, then l (lowercase L) → select Messaging Beta → Enter. Do not close Alpha.\n" +
          "Reopen the peer demo and press d in both panels. With Alpha=1 Beta=1: try s (1 delivery) and r (hello from driver), even from Beta.\n" +
          "In the peer: Esc → Alt-Down to return to the open Messaging Alpha tab. Reopen the demo, press d, and retest both sends.\n" +
          "Esc closes the panel. Ctrl-P → Exit the app in the driver ends both terminals; closing the peer alone leaves the driver running.\n" +
          "Ctrl-] in either terminal aborts both. Do not submit a prompt.",
        {
          args,
          env: { ...manual, OPM_DEMO_ROLE: "driver" },
          monitor: async (pid, signal, abort) => {
            const peer = serveKittyPeer({
              bin: opm,
              args,
              cwd: project,
              env: { ...manual, OPM_DEMO_ROLE: "peer" },
              registered,
              signal,
              abort: () => abort("Visual walkthrough aborted by Ctrl-]"),
            })
            // A failure in either launch stops the main view; wait for relay cleanup on cancellation.
            const driver = (async () => {
              await until("visible driver messaging registration", () => registered(pid), signal)
              await unchanged(owner)
            })()
            await Promise.all([peer, driver]).catch((error) => {
              if (!signal.aborted) abort(error instanceof Error ? error.message : String(error))
            })
            await Promise.allSettled([peer, driver])
          },
        },
      )
      return
    }
    const toggle = `${control}/messaging-visual-toggle`
    await Bun.write(toggle, "")
    await onPty(
      "hidden messaging peer",
      async (peer) => {
        await peer.wait(alpha.title)
        await until("hidden peer messaging registration", () => {
          peer.alive()
          return registered(peer.pid)
        })
        await unchanged(owner)
        const driver = await view(
          "On Alpha, press Ctrl-P, search OPM Messaging Demo, then press Enter. Wait for Setup: ready and Alpha=2.\n" +
            "Press s for Signal (2 deliveries) and r for Request (ambiguous). Press t to move the hidden peer to Beta.\n" +
            "When Alpha=1 Beta=1, s dispatches to 1 and r replies “hello from driver”. Press t again to restore Alpha=2.\n" +
            "Esc closes the demo. Stay on Alpha; to quit, use Ctrl-P → Exit the app without submitting a prompt.",
          {
            args,
            env: { ...env, OPM_DEMO_ROLE: "driver" },
            monitor: async (pid, signal) => {
              await until("visible driver messaging registration", () => registered(pid), signal)
              await unchanged(owner)
              let handled = 0
              while (!signal.aborted) {
                peer.alive()
                const moves = (await Bun.file(toggle).text()).split("\n").slice(0, -1)
                signal.throwIfAborted()
                if (moves.length > handled) {
                  assert.equal(moves[handled], "toggle", "Unexpected messaging toggle marker")
                  if (handled === 0) {
                    // Open Beta through the session list; switching tabs afterward leaves both sessions open.
                    await peer.wait(beta.title, tuiHostSend(peer, "\x18l"), signal)
                    signal.throwIfAborted()
                    peer.key(enter)
                  } else peer.key("\x1b[1;3B")
                  handled++
                }
                await Bun.sleep(30)
              }
            },
          },
        )
        assert.ok(await registered(driver), "Driver exited before registering the demo")
        await tuiHostFinish(peer, false)
        await unchanged(owner)
      },
      opm,
      args,
      { ...env, OPM_DEMO_ROLE: "peer" },
    )
  } finally {
    // The PID namespace also retires any child that failed before publishing its registration.
    if (await Bun.file(file).exists()) {
      const stopped = await command(stock, ["service", "stop"])
      assert.equal(stopped.code, 0, stopped.output)
      await noOwner()
    }
  }
}

async function messagingSmoke() {
  await stageMessaging("loader.ts.txt")

  type Result = { ok: boolean; value?: unknown; code?: string }
  const query = async (pty: Pty, input: { op: string; session?: string; label?: string }) => {
    pty.alive()
    await until("messaging fixture ready", () => Bun.file(`${control}/messaging-ready-${pty.pid}`).exists())
    const id = crypto.randomUUID()
    const request = `${control}/messaging-${pty.pid}-${id}.in`
    await Bun.write(`${request}.part`, JSON.stringify(input))
    await fs.rename(`${request}.part`, request)
    await until(`messaging result: ${input.op}`, async () => {
      pty.alive()
      return Bun.file(`${request}.out`).exists()
    })
    return json<Result>(input.op, await fs.readFile(`${request}.out`, "utf8"))
  }
  const events = async (label: string) => {
    const log = Bun.file(`${control}/messaging-delivery`)
    if (!(await log.exists())) return []
    return (await log.text())
      .trim()
      .split("\n")
      .map((line) => json<{ pid: number; label: string }>("messaging delivery", line))
      .filter((event) => event.label === label)
      .map((event) => event.pid)
      .sort((a, b) => a - b)
  }
  const received = async (label: string, pids: number[]) => {
    await until(`delivery of ${label}`, async () => (await events(label)).length >= pids.length)
    assert.deepEqual(
      await events(label),
      pids.toSorted((a, b) => a - b),
      `Recipients of ${label}`,
    )
  }
  const owner = await onPty("cold messaging terminal", async (pty) => {
    await pty.wait(homePrompt)
    const owner = await ready("opm")
    assert.deepEqual(await query(pty, { op: "service" }), { ok: true, value: owner.pid })
    assert.deepEqual(await query(pty, { op: "local" }), { ok: true, value: pty.pid })
    assert.equal((await query(pty, { op: "local-signal", label: "local" })).ok, true)
    await received("local", [pty.pid])
    await finishTui(pty)
    return owner
  })
  const { alpha: first, beta: second } = await messagingSessions()
  const displayed = async (pty: Pty, wanted: string[]) => {
    await until(`discovery of ${wanted.join(", ")}`, async () => {
      const result = await query(pty, { op: "discover" })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.ok(Array.isArray(result.value))
      return JSON.stringify(result.value.toSorted()) === JSON.stringify(wanted.toSorted())
    })
  }
  await onPty(
    "first warm messaging terminal",
    async (left) => {
      await left.wait(first.title)
      await displayed(left, [first.id])
      await onPty(
        "second warm messaging terminal",
        async (right) => {
          await right.wait(first.title)
          await displayed(left, [first.id, first.id])
          assert.deepEqual(await query(left, { op: "service" }), { ok: true, value: owner.pid })
          assert.equal((await query(left, { op: "signal", session: first.id, label: "both" })).ok, true)
          await received("both", [left.pid, right.pid])
          assert.equal((await query(left, { op: "request", session: first.id })).code, "ambiguous")

          await right.wait(second.title, tuiHostSend(right, "\x18l"))
          right.key(enter)
          await displayed(left, [first.id, second.id])
          assert.equal((await query(left, { op: "signal", session: first.id, label: "foreground-only" })).ok, true)
          await received("foreground-only", [left.pid])
          assert.deepEqual(await query(left, { op: "request", session: second.id }), { ok: true, value: right.pid })
          assert.deepEqual(await query(left, { op: "service-forward", session: second.id }), {
            ok: true,
            value: right.pid,
          })
          assert.equal(
            (await query(left, { op: "service-signal", session: second.id, label: "from-service" })).ok,
            true,
          )
          await received("from-service", [right.pid])
          assert.equal((await query(left, { op: "missing", session: first.id, label: "missing" })).code, "missing")
          assert.deepEqual(await events("missing"), [])
          assert.deepEqual(await events("foreground-only"), [left.pid])
          // Switching back with the tab key proves the first session was still open behind the second.
          right.key("\x1b[1;3B")
          await displayed(left, [first.id, first.id])
          await tuiHostFinish(right, false)
        },
        opm,
        ["--session", first.id],
      )
      await displayed(left, [first.id])
      await tuiHostFinish(left, false)
    },
    opm,
    ["--session", first.id],
  )
  await unchanged(owner)
  assert.deepEqual((await Bun.file(`${control}/messaging-service`).text()).trim().split("\n"), [String(owner.pid)])

  await Bun.write(`${userRoot}/different-fingerprint`, "fixture changed after service started")
  await onPty("mismatched loader cannot join messaging", async (pty) => {
    await pty.wait(ui.mismatch)
    assert.ok(!pty.includes(homePrompt))
    assert.ok(!(await Bun.file(`${control}/messaging-ready-${pty.pid}`).exists()))
    await dismiss(pty)
  })
  await unchanged(owner)
}

async function tuiHostSmoke(visual = false) {
  await noOwner()
  await addLoader()
  await release("service", "terminal")
  await onPty("OPM no-contribution setup", finishTui)
  let owner = await ready("opm")
  const session = await namedHookSessionAPI<{ id: string; title: string }>("/api/session", {
    title: tuiHostCopy.title,
    location: { directory: project },
  })
  assert.ok(session.id)
  assert.equal(session.title, tuiHostCopy.title)
  const args = ["--session", session.id]
  const checkSession = async () => {
    const endpoint = `/api/session/${encodeURIComponent(session.id)}`
    const saved = await namedHookSessionAPI<typeof session>(endpoint)
    assert.equal(saved.id, session.id)
    assert.equal(saved.title, session.title)
    assert.deepEqual(await namedHookSessionAPI<unknown[]>(`${endpoint}/message`), [], "Draft must stay unsent")
    const list = await namedHookSessionAPI<(typeof session)[]>("/api/session")
    assert.deepEqual(
      list.map((item) => item.id),
      [session.id],
      "The smoke must not reinitialize or create a second session",
    )
  }
  const stop = async () => {
    await unchanged(owner)
    const stopped = await command(stock, ["service", "stop"])
    assert.equal(stopped.code, 0, stopped.output)
    await noOwner()
  }
  await tuiHostNegativeControl("OPM with no TUI contribution", opm, args)
  await checkSession()
  console.log("  OPM no-contribution control passed")
  await stop()
  await fs.rename(userRoot, `${userRoot}.no-contribution`)
  await fs.cp(tuiHostFixture, userRoot, { recursive: true })
  await tuiHostNegativeControl("Stock with the demo loader staged", stock, args)
  owner = await ready("stock")
  await checkSession()
  console.log("  Stock artifact control passed with the same loader and session")
  await stop()

  if (visual) {
    await view(
      `In “${session.title}”, type ${tuiHostCopy.draft} without submitting. Press Shift+Space (if your terminal reports it) ` +
        `or Ctrl-P → search ${tuiHostCopy.query} → Enter. Enter on ${tuiHostCopy.back}; the draft should return. ` +
        `Reopen from the command palette, then Down → Enter. Watch the frames change and return to the same numbered menu. ` +
        `Up → Enter returns to the same draft. Ctrl-P → search Exit the app → Enter exits without submitting it.`,
      { args },
    )
    owner = await ready("opm")
    await checkSession()
    await unchanged(owner)
    return
  }

  await onPty(
    "fullscreen host preserves the compiled TUI",
    async (pty) => {
      await pty.wait(session.title)
      owner = await ready("opm")
      await tuiHostDraft(pty)
      const screen = pty.screenTransitions()
      let from = tuiHostSend(pty, tuiHostShiftSpace)
      await pty.wait(`${tuiHostCopy.menu} 1`, from)
      await pty.wait(session.id, from)
      await pty.wait(tuiHostCopy.back, from)
      await pty.wait(tuiHostCopy.play, from)
      await pty.wait(tuiHostCopy.draft, tuiHostSend(pty, enter))

      await pty.wait("Search commands", tuiHostSend(pty, tuiHostPalette))
      await pty.wait(tuiHostCopy.command, tuiHostSend(pty, tuiHostCopy.query))
      from = tuiHostSend(pty, enter)
      await pty.wait(`${tuiHostCopy.menu} 2`, from)
      await pty.wait(session.id, from)
      const frames = [tuiHostCopy.firstFrame, tuiHostCopy.secondFrame, `${tuiHostCopy.menu} 2`]
      const framesThenMenu = new RegExp(frames.map((text) => text.replaceAll(" ", "")).join(".*"))
      await pty.wait(framesThenMenu, tuiHostSend(pty, down + enter))
      // Enter must still act on Play in the returned menu, not a fresh default Back.
      await pty.wait(framesThenMenu, tuiHostSend(pty, enter))
      await pty.wait(tuiHostCopy.draft, tuiHostSend(pty, tuiHostUp + enter))
      await pty.wait("FocusTail", tuiHostSend(pty, "FocusTail"))
      assert.equal(pty.screenTransitions(), screen, "A host view left or reentered the alternate screen")
      await tuiHostFinish(pty)
    },
    opm,
    args,
    process.env,
    { kitty: true },
  )
  await checkSession()
  await unchanged(owner)
  await onPty(
    "recover from a fullscreen input callback failure",
    async (pty) => {
      await pty.wait(session.title)
      await tuiHostDraft(pty)
      const screen = pty.screenTransitions()
      await pty.wait(`${tuiHostCopy.menu} 1`, tuiHostSend(pty, tuiHostShiftSpace))
      await pty.wait(tuiHostCopy.firstFrame, tuiHostSend(pty, down + enter))
      const failure = tuiHostSend(pty, "!")
      await pty.wait("TUI contribution key handler failed", failure)
      await pty.wait(`${tuiHostCopy.menu} 1`, failure)
      assert.ok(!pty.includes(tuiHostCopy.secondFrame), "Failure control played the normal animation")
      await pty.wait(tuiHostCopy.draft, tuiHostSend(pty, tuiHostUp + enter))
      assert.ok(!pty.includes(`${tuiHostCopy.draft}!`), "Fullscreen input leaked into the native prompt")
      assert.equal(pty.screenTransitions(), screen, "Failure bypassed the live renderer")
      await tuiHostFinish(pty)
    },
    opm,
    [...args, "--print-logs"],
    { ...process.env, OPM_TUI_HOST_SMOKE_THROW: "1" },
    { kitty: true },
  )
  await checkSession()
  await unchanged(owner)
}

async function tuiHostNegativeControl(label: string, bin: string, args: string[]) {
  await onPty(
    label,
    async (pty) => {
      await pty.wait(tuiHostCopy.title)
      await tuiHostDraft(pty)
      pty.key(tuiHostShiftSpace)
      await pty.wait("Search commands", tuiHostSend(pty, tuiHostPalette))
      await pty.wait("No results found", tuiHostSend(pty, tuiHostCopy.query))
      assert.ok(!pty.includes(tuiHostCopy.menu), `${label}: Shift+Space opened the host menu`)
      assert.ok(!pty.includes(tuiHostCopy.command), `${label}: command palette exposed the host command`)
      await pty.wait(tuiHostCopy.draft, tuiHostSend(pty, escape))
      await tuiHostFinish(pty)
    },
    bin,
    args,
    process.env,
    { kitty: true },
  )
}

async function tuiHostDraft(pty: Pty) {
  await until("renderer negotiated disambiguated Kitty keys", () => {
    pty.alive()
    const active = [...pty.outputFrom(0).matchAll(/\x1b\[(?:>(\d+)|<)u/g)].at(-1)
    return (Number(active?.[1]) & 1) === 1
  })
  await pty.wait(tuiHostCopy.draft, tuiHostSend(pty, tuiHostCopy.draft))
  assert.ok(!pty.includes(tuiHostCopy.menu), "Plain Space incorrectly opened the host menu")
}

function tuiHostSend(pty: Pty, input: string) {
  const from = pty.outputFrom(0).length
  pty.key(input)
  return from
}

async function tuiHostFinish(pty: Pty, kitty = true) {
  await pty.wait("Search commands", tuiHostSend(pty, tuiHostPalette))
  await pty.wait("Exit the app", tuiHostSend(pty, "exit"))
  const from = tuiHostSend(pty, enter)
  await pty.exited()
  const output = pty.outputFrom(from)
  assert.match(output, /\x1b\[\?1049l/, "Exit must leave the alternate screen")
  assert.match(output, /\x1b\[\?25h/, "Exit must restore the cursor")
  if (kitty) assert.match(output, /\x1b\[<u/, "Exit must pop the negotiated Kitty keyboard flags")
}

async function concurrentLaunch(distinct: boolean) {
  await addLoader()
  if (distinct) {
    await addLoader(projectRoot)
    await replaceHelper(projectRoot)
  }
  await release("terminal")
  await onPty("first cold launcher", async (first) => {
    if (!distinct) await seen("service")
    await onPty("second cold launcher", async (second) => {
      if (distinct) {
        await Promise.all([first.focus(userRoot), second.focus(userRoot)])
        first.key(enter)
        await seen("service")
        second.key(down)
        await second.focus(projectRoot)
        second.key(enter)
        await second.wait(`${projectRoot}/loader.ts`)
        await allowProject(second)
      }
      await second.wait(/Waiting(?:for)?(?:the)?(?:local|background|OPM|service|another)/i)
      await staysBlocked(async () => {
        first.alive()
        second.alive()
        assert.ok(!second.includes(servicePaint), "The joining TUI claimed service progress it did not receive")
        assert.ok(!first.includes(homePrompt) && !second.includes(homePrompt))
        assert.equal(await Bun.file(file).exists(), false, "Registration appeared during the gated bootstrap")
        assert.deepEqual(
          (await markers()).map(({ target, phase, revision }) => `${target}:${phase}:${revision}`),
          ["module:import:alpha", "service:entered:alpha"],
          "Another loader evaluated before the elected bootstrap returned",
        )
      })
      await release("service")
      await first.wait(homePrompt)
      const owner = await ready("opm")
      assert.equal((await targetMarkers("service", "returned"))[0]?.pid, owner.pid)
      if (distinct) {
        await second.focus(ui.mismatch)
        assert.ok(!second.includes(homePrompt), "The losing launcher entered the winner's TUI")
        await unchanged(owner)
        await assertCounts(1, 1)
        second.key(enter)
        await second.exited()
      } else {
        await second.wait(homePrompt)
        await assertCounts(1, 2)
        assert.deepEqual(
          (await targetMarkers("terminal", "returned")).map((event) => event.pid).sort(),
          [first.pid, second.pid].sort(),
        )
        await finishTui(second)
      }
      await unchanged(owner)
      first.alive()
      await finishTui(first)
      await unchanged(owner)
      await assertCounts(1, distinct ? 1 : 2)
    })
  })
}

async function reconnect() {
  const connected = /message="event stream connected"/g
  const rejected = /message="server resolution failed"/g
  await addLoader()
  await release("service", "terminal")
  await onPty(
    "restart requester",
    async (requester) => {
      await requester.wait(homePrompt)
      await until("requester's original event connection", () => requester.count(connected) === 1)
      const original = await ready("opm")
      const password = (await readRegistration("original reconnect owner")).password
      await onPty(
        "peer pinned to original owner",
        async (peer) => {
          await peer.wait(homePrompt)
          await until("peer's original event connection", () => peer.count(connected) === 1)
          await unchanged(original)
          await fs.unlink(`${control}/release-service`)
          requester.key("/restart")
          await requester.wait("Restart service")
          requester.key(enter)
          await seen("service", 2)
          await peer.wait("Restarting service")
          assert.equal(await Bun.file(file).exists(), false, "Replacement registered while still bootstrapping")
          assert.equal((await targetMarkers("terminal", "entered")).length, 2)
          await release("service")
          await requester.wait("Service restarted")
          const replacement = await ready("opm")
          assert.notEqual(replacement.id, original.id)
          assert.notEqual(replacement.pid, original.pid)
          assert.equal(replacement.fingerprint, original.fingerprint)
          assert.equal((await targetMarkers("service", "returned"))[1]?.pid, replacement.pid)
          assert.ok(
            (await readRegistration("replacement reconnect owner")).password === password,
            "Fixture must retain its private credential to exercise the cached endpoint",
          )
          await until("requester reattached to the replacement event stream", () => requester.count(connected) === 2)
          const previousFailures = peer.count(rejected)
          await until("peer retries against the ready replacement", () => {
            peer.alive()
            assert.equal(peer.count(connected), 1, "Peer attached to the replacement with its cached credential")
            return peer.count(rejected) >= previousFailures + 2
          })
          await unchanged(replacement)
          await assertCounts(2, 2)
          await finishTui(peer)
          await unchanged(replacement)
          await finishTui(requester)
          await unchanged(replacement)
        },
        opm,
        ["--print-logs"],
      )
    },
    opm,
    ["--print-logs"],
  )
}

async function backupAcknowledgement() {
  await addLoader()
  await release("service", "terminal")
  await onPty("start verified backup target", finishTui)
  const owner = await ready("opm")
  await replaceHelper(userRoot)
  const registration = await readRegistration("backup target")
  const gate = Promise.withResolvers<void>()
  const requests: string[] = []
  const responses: number[] = []
  // The proxy stays in the isolated namespace. Health and the acknowledgement still come
  // from the compiled OPM daemon; only the response schedule/refusal is fixture-controlled.
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const target = new URL(request.url)
      const upstream = new URL(url)
      upstream.pathname = target.pathname
      upstream.search = target.search
      if (target.pathname !== "/api/internal/opm/loader-backup")
        return fetch(new Request(upstream, request), { redirect: "error" })
      requests.push(`${request.method} ${request.headers.get("x-opm-instance")}`)
      if (requests.length > 1) {
        responses.push(503)
        return new Response(null, { status: 503 })
      }
      await gate.promise
      const response = await fetch(new Request(upstream, request), { redirect: "error" })
      responses.push(response.status)
      return response
    },
  })
  const expectedRequest = `POST ${owner.id}`
  const origin = proxy.url.origin
  try {
    await Bun.write(`${file}.fixture`, JSON.stringify({ ...registration, url: origin }), { mode: 0o600 })
    await fs.rename(`${file}.fixture`, file)
    await unchanged(owner, origin)
    await onPty("mismatch must await the owner's acknowledgement", async (pty) => {
      const pending = () => {
        pty.alive()
        assert.ok(
          !pty.includes(ui.stop) && !pty.includes(ui.restart),
          "Destructive action offered before acknowledgement",
        )
      }
      await until("instance-bound backup request reached the proxy", () => {
        pending()
        return requests.length >= 1
      })
      await pty.wait(ui.backupPending)
      const screen = pty.screenTransitions()
      assert.deepEqual(requests, [expectedRequest])
      pty.key(enter)
      await staysBlocked(async () => {
        pending()
        assert.deepEqual(requests, [expectedRequest], "Pending input changed the in-flight request")
        assert.deepEqual(responses, [])
        await unchanged(owner, origin)
      })
      gate.resolve()
      await pty.focus(ui.mismatch)
      await pty.wait(ui.stopWarning)
      await pty.wait(ui.restart)
      assert.deepEqual(responses, [204], "Expected the real service to acknowledge")
      assert.equal(pty.screenTransitions(), screen, "Pending-to-mismatch transition flashed the shell")
      pty.key(right)
      await pty.focus(ui.stop)
      pty.key(enter)
      await pty.focus(ui.back)
      await unchanged(owner, origin)
      pty.key(escape)
      await pty.focus(ui.mismatch)
      assert.equal(pty.screenTransitions(), screen, "A confirmation left the recovery renderer")
      assert.ok(!pty.includes(ui.backupAcknowledged) && !pty.includes(ui.noBackup))
      pty.key(enter)
      await pty.exited()
      assert.equal(pty.screenTransitions(), screen + 1, "Quit did not restore the terminal from mismatch")
    })
    await unchanged(owner, origin)
    await onPty("backup refusal only allows Quit", async (pty) => {
      await pty.focus(ui.mismatch)
      await pty.wait(ui.backupRefused)
      assert.ok(!pty.includes(ui.noBackup), "Refusal showed test-only backup copy")
      assert.deepEqual(requests, [expectedRequest, expectedRequest])
      assert.deepEqual(responses, [204, 503])
      assert.ok(!pty.includes(ui.stop) && !pty.includes(ui.restart), "Refusal offered a destructive action")
      await unchanged(owner, origin)
      pty.key(right)
      pty.key(enter)
      await pty.exited()
    })
    await unchanged(owner, origin)
    await assertCounts(1, 1)
  } finally {
    gate.resolve()
    await proxy.stop(true)
  }
}

async function missingAndInvalid() {
  await command(opm, ["api", "get", "/api/info"])
  await noOwner()
  const direct = await command(opm, ["serve", "--service"])
  assert.notEqual(direct.code, 0, "Direct managed child accepted no selected loader")
  await noOwner()
  await onPty("missing loader", async (pty) => {
    await pty.wait(ui.missing)
    await pty.focus("Close")
    assert.ok(!pty.includes(/\/work\/|\/etc\//), "Missing loader screen exposed searched paths")
    assert.ok(!pty.includes(homePrompt))
    await dismiss(pty)
  })
  await noOwner()
  await fs.mkdir(userRoot)
  await recoveryScreen("missing fixed entrypoint", ui.invalid)
  await noOwner()
  await fs.writeFile(`${userRoot}/not-loader.ts`, "throw new Error('must not import structural invalid loader')\n")
  await fs.symlink("not-loader.ts", `${userRoot}/loader.ts`)
  await recoveryScreen("aliased fixed entrypoint", ui.invalid)
  await noOwner()
  assert.deepEqual(await markers(), [])
}

async function serviceFailure() {
  await addLoader()
  await Bun.write(`${control}/throw-service`, "")
  await release("service", "terminal")
  await bootstrapFailure("service")
  assert.equal((await targetMarkers("service", "throwing")).length, 1)
  assert.equal((await targetMarkers("terminal", "entered")).length, 0)
  assert.notEqual(await healthStatus(), 200, "Failed service bootstrap became usable")
}

async function terminalFailure() {
  await addLoader()
  await Bun.write(`${control}/throw-terminal`, "")
  await release("service", "terminal")
  await bootstrapFailure("terminal")
  const owner = await ready("opm")
  assert.equal((await targetMarkers("terminal", "throwing")).length, 1)
  assert.equal((await targetMarkers("service", "returned"))[0]?.pid, owner.pid)
  await fs.unlink(`${control}/throw-terminal`)
  await onPty("retry terminal against same service", finishTui)
  await unchanged(owner)
  assert.equal((await targetMarkers("service", "entered")).length, 1)
  assert.equal((await targetMarkers("terminal", "returned")).length, 1)
}

async function projectConsent() {
  await addLoader(projectRoot)
  await release("service", "terminal")
  await onPty("project-only consent cancel", async (pty) => {
    await pty.wait(ui.consent)
    await pty.wait(`${projectRoot}/loader.ts`)
    assert.deepEqual(await markers(), [], "Project code ran before consent")
    await noOwner()
    pty.key(escape)
    await pty.exited()
  })
  await noOwner()
  assert.deepEqual(await markers(), [])
  await onPty("project-only consent allow", async (pty) => {
    await pty.wait(`${projectRoot}/loader.ts`)
    assert.deepEqual(await markers(), [], "Project code ran before consent")
    await allowProject(pty)
    await finishTui(pty)
  })
  await assertCounts(1, 1)
  assert.ok((await markers()).every((event) => event.directory === projectRoot))
}

async function allowProject(pty: Pty) {
  await pty.focus(ui.deny)
  pty.key(right)
  await pty.focus(ui.allow)
  pty.key(enter)
}

async function distinctSelection() {
  await addLoader()
  await addLoader(projectRoot)
  await replaceHelper(projectRoot)
  await release("service", "terminal")
  await onPty("distinct loaders require selection", async (pty) => {
    await pty.wait("Multiple OPM loaders found")
    await pty.focus(userRoot)
    await pty.wait(projectRoot)
    assert.deepEqual(await markers(), [])
    await noOwner()
    pty.key(down)
    await pty.focus(projectRoot)
    assert.deepEqual(await markers(), [], "A loader was evaluated before selection")
    await noOwner()
    pty.key(enter)
    await pty.wait(`${projectRoot}/loader.ts`)
    assert.ok(!pty.includes(/Selectedgroup|Representative:|Done/), "Picker displayed a post-selection page")
    assert.deepEqual(await markers(), [])
    await noOwner()
    await allowProject(pty)
    await finishTui(pty)
  })
  await assertCounts(1, 1)
  const owner = await ready("opm")
  assert.equal((await targetMarkers("service", "returned"))[0]?.pid, owner.pid)
  assert.ok((await markers()).every((event) => event.directory === projectRoot && event.revision === "beta"))
  assert.ok(!Object.hasOwn((await targetMarkers("terminal", "returned"))[0], "duplicateCopies"))
}

async function replaceHelper(directory: string) {
  const helper = `${directory}/program/fixture.ts`
  await Bun.write(helper, (await Bun.file(helper).text()).replace('"alpha"', '"beta"'))
}

async function mismatch() {
  await addLoader()
  await release("service", "terminal")
  await onPty("existing TUI stays alive across mismatch", async (existing) => {
    await existing.wait(homePrompt)
    const original = await ready("opm")
    await replaceHelper(userRoot)
    await onPty("mismatch quit", async (pty) => {
      await pty.focus(ui.mismatch)
      await unchanged(original)
      pty.key(enter)
      await pty.exited()
    })
    await unchanged(original)
    await onPty("mismatch stop cancelled", async (pty) => {
      await mismatchChoice(pty, ui.stop)
      await pty.focus(ui.back)
      await unchanged(original)
      pty.key(escape)
      await pty.focus(ui.mismatch)
      pty.key(enter)
      await pty.exited()
    })
    await unchanged(original)
    await assertCounts(1, 1)
    await onPty("mismatch restart cancelled", async (pty) => {
      await mismatchChoice(pty, ui.restart)
      await pty.focus(ui.cancelRestart)
      await unchanged(original)
      await dismiss(pty)
    })
    await unchanged(original)
    await assertCounts(1, 1)
    await addLoader(projectRoot)
    await replaceHelper(projectRoot)
    await fs.appendFile(`${projectRoot}/program/fixture.ts`, "\n// distinct project replacement\n")
    await onPty("mismatch restart confirmed", async (pty) => {
      await pty.focus(ui.mismatch)
      const recoveryScreen = pty.screenTransitions()
      await mismatchChoice(pty, ui.restart)
      await pty.focus(userRoot)
      pty.key(down)
      await pty.focus(projectRoot)
      pty.key(enter)
      await pty.focus(ui.deny)
      assert.equal(pty.screenTransitions(), recoveryScreen, "Renderer changed between mismatch and project consent")
      await unchanged(original)
      await assertCounts(1, 1)
      await allowProject(pty)
      await pty.focus(ui.cancelRestart)
      assert.equal(
        pty.screenTransitions(),
        recoveryScreen,
        "Renderer changed between project consent and restart confirmation",
      )
      await unchanged(original)
      pty.key(right)
      await pty.focus(ui.confirmRestart)
      await unchanged(original)
      pty.key(enter)
      await finishTui(pty)
    })
    const replacement = await ready("opm")
    assert.notEqual(replacement.id, original.id)
    assert.notEqual(replacement.pid, original.pid)
    assert.notEqual(replacement.fingerprint, original.fingerprint)
    await until(
      "original daemon retired",
      async () => !(await fs.realpath(`/proc/${original.pid}/exe`).catch(() => "")),
    )
    existing.alive()
    await assertCounts(2, 2)
    const service = (await targetMarkers("service", "returned"))[1]
    assert.equal(service.pid, replacement.pid)
    assert.equal(service.revision, "beta")
    assert.equal(service.directory, projectRoot)
    // Removing all candidates should still allow a confirmed stop, not a restart.
    await fs.rename(userRoot, `${userRoot}.hidden`)
    await fs.rename(projectRoot, `${projectRoot}.hidden`)
    await onPty("mismatch stop confirmed without a candidate", async (pty) => {
      await pty.focus(ui.mismatch)
      assert.ok(!pty.includes(ui.restart), "Restart offered without an eligible loader")
      pty.key(right)
      await pty.focus(ui.stop)
      pty.key(enter)
      await pty.focus(ui.back)
      await unchanged(replacement)
      pty.key(right)
      await pty.focus(ui.confirmStop)
      await unchanged(replacement)
      pty.key(enter)
      await pty.exited()
    })
    await until(
      "replacement daemon retired",
      async () => !(await fs.realpath(`/proc/${replacement.pid}/exe`).catch(() => "")),
    )
    await noOwner()
    existing.alive()
    await assertCounts(2, 2)
  })
}

async function replacementFailure() {
  await addLoader()
  await release("service", "terminal")
  await onPty("start original loader", finishTui)
  const original = await ready("opm")
  await replaceHelper(userRoot)
  const before = await markers()
  await onPty("changes after confirmation opens", async (pty) => {
    await pty.focus(ui.mismatch)
    const recoveryScreen = pty.screenTransitions()
    await mismatchChoice(pty, ui.restart)
    await pty.focus(ui.cancelRestart)
    await confirmedRestart(pty, original)
    await fs.appendFile(`${userRoot}/program/fixture.ts`, "\n// changed during final confirmation\n")
    pty.key(enter)
    await pty.wait(ui.invalid)
    assert.equal(pty.screenTransitions(), recoveryScreen, "Final preflight error left the recovery renderer")
    assert.deepEqual(await markers(), before, "A loader was evaluated after its final preflight failed")
    await unchanged(original)
    await dismiss(pty)
  })
  await unchanged(original)
  await Bun.write(`${control}/throw-service`, "")
  await onPty("confirmed replacement throws in service", async (pty) => {
    await mismatchChoice(pty, ui.restart)
    await pty.focus(ui.cancelRestart)
    await confirmedRestart(pty, original)
    pty.key(enter)
    await assertBootstrapFailure(pty, "service")
    await pty.wait("The previous background service stopped and was not restored.")
    await dismiss(pty)
  })
  await until("original daemon retired", async () => !(await fs.realpath(`/proc/${original.pid}/exe`).catch(() => "")))
  await noOwner()
  assert.deepEqual(
    (await markers()).slice(before.length).map(({ target, phase, revision }) => `${target}:${phase}:${revision}`),
    ["module:import:beta", "service:entered:beta", "service:throwing:beta"],
  )
}

async function confirmedRestart(pty: Pty, owner: Owner) {
  await unchanged(owner)
  pty.key(right)
  await pty.focus(ui.confirmRestart)
  await unchanged(owner)
}

async function mismatchChoice(pty: Pty, option: string) {
  await pty.focus(ui.mismatch)
  assert.doesNotMatch(pty.outputFrom(0), /\x1b\[\?1006h/, "Core mismatch warning requested native mouse capture")
  pty.key(right)
  await pty.focus(ui.stop)
  if (option === ui.restart) {
    pty.key(right)
    await pty.focus(ui.restart)
  }
  pty.key(enter)
}

async function stockBoundary() {
  await onPty("OPM standalone without a loader", finishTui, opm, ["--standalone"])
  await noOwner()
  const child = Bun.spawn([stock, "serve", "--service"], { stdout: "ignore", stderr: "inherit" })
  const original = await ready("stock")
  assert.equal(original.pid, child.pid)
  await onPty("OPM explicit endpoint bypass", finishTui, opm, ["--server", url], {
    ...process.env,
    OPENCODE_SERVER_PASSWORD: (await readRegistration("stock explicit endpoint")).password,
  })
  await unchanged(original)
  await onPty("launch untouched stock", async (pty) => {
    await pty.wait("Stock OpenCode is running")
    await pty.focus("Quit")
    pty.key(right)
    await pty.focus("Launch stock")
    pty.key(enter)
    await pty.wait(homePrompt)
    assert.ok(await hasOtherStockImage(original.pid), "Launch stock did not start the supplied stock executable")
    await finishTui(pty)
  })
  await unchanged(original)
  await onPty("confirmed stock switch without an eligible loader", async (pty) => {
    await stockSwitch(pty)
    await pty.wait(ui.missing)
    await unchanged(original)
    await dismiss(pty)
  })
  await unchanged(original)
  assert.deepEqual(await markers(), [])
  await addLoader()
  await release("service", "terminal")
  await onPty("confirmed stock switch with eligible loader", async (pty) => {
    await stockSwitch(pty)
    await finishTui(pty)
  })
  await until("stock daemon retired", () => child.exitCode !== null || child.signalCode !== null)
  const switched = await ready("opm")
  assert.notEqual(switched.pid, original.pid)
  await assertCounts(1, 1)
  await stockProbe(switched)
}

async function stockSwitch(pty: Pty) {
  await pty.focus("Quit")
  pty.key(right)
  await pty.focus("Launch stock")
  pty.key(right)
  await pty.focus("Switch to OPM")
  pty.key(enter)
  await pty.focus("Go back")
  pty.key(right)
  await pty.focus("Confirm switch")
  pty.key(enter)
}

async function hasOtherStockImage(ownerPid: number) {
  const pids = (await fs.readdir("/proc")).filter((pid) => /^\d+$/.test(pid) && Number(pid) !== ownerPid)
  return (await Promise.all(pids.map((pid) => fs.readlink(`/proc/${pid}/exe`).catch(() => "")))).includes(stock)
}

async function assertCounts(service: number, terminal: number) {
  const log = await markers()
  assert.equal(log.filter((event) => event.phase === "import").length, service + terminal, "Extra module evaluations")
  for (const [target, count] of [
    ["service", service],
    ["terminal", terminal],
  ] as const) {
    for (const phase of ["entered", "returned"] as const)
      assert.equal(
        log.filter((event) => event.target === target && event.phase === phase).length,
        count,
        `${target} ${phase}`,
      )
  }
}

async function noOwner() {
  assert.equal(await Bun.file(file).exists(), false, "Unexpected managed service registration")
  assert.equal(await healthStatus(), undefined, "Unexpected listener at the managed service port")
}

async function healthStatus(password?: string) {
  const record = Bun.file(file)
  const credential =
    password ?? ((await record.exists()) ? (await readRegistration("health probe")).password : undefined)
  return (await info(credential).catch(() => undefined))?.status
}

function info(password?: string, origin = url) {
  return fetch(`${origin}/api/info`, {
    headers: password === undefined ? {} : { authorization: `Basic ${btoa(`opencode:${password}`)}` },
    signal: AbortSignal.timeout(1_500),
    redirect: "error",
  })
}

async function ready(mode: Mode, origin = url): Promise<Owner> {
  const registration = Bun.file(file)
  await until(`${mode} registration`, () => registration.exists())
  const record = await readRegistration(`${mode} readiness`)
  assert.equal(record.mode, mode === "opm" ? "opm" : undefined)
  assert.equal(record.version, "2.4.1")
  assert.equal(new URL(record.url).origin, origin)
  assert.ok(Number.isSafeInteger(record.pid) && record.pid > 1)
  assert.ok(typeof record.id === "string" && record.id.length)
  assert.ok(typeof record.password === "string" && record.password.length)
  if (mode === "opm") assert.match(record.loaderFingerprint ?? "", /^[0-9a-f]{64}$/)
  else assert.equal(record.loaderFingerprint, undefined)
  await until(`${mode} authenticated readiness`, async () => {
    const response = await info(record.password, origin)
    if (response.status === 503) return false
    assert.equal(response.status, 200)
    const data = json<{ pid: number; version: string }>(`${mode} authenticated /api/info`, await response.text())
    assert.equal(data.pid, record.pid)
    assert.equal(data.version, record.version)
    return true
  })
  assert.equal((await info(undefined, origin)).status, 401)
  assert.equal(await fs.realpath(`/proc/${record.pid}/exe`), mode === "stock" ? stock : opm)
  return { mode, pid: record.pid, id: record.id, fingerprint: record.loaderFingerprint }
}

async function readRegistration(stage: string) {
  return json<{
    mode?: Mode
    version: string
    url: string
    pid: number
    id: string
    password: string
    loaderFingerprint?: string
  }>(`${stage}: ${file}`, await Bun.file(file).text())
}

function json<T>(stage: string, text: string): T {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new Error(`${stage}: invalid JSON (${text.length} characters)`, { cause })
  }
}

async function unchanged(owner: Owner, origin = url) {
  assert.deepEqual(await ready(owner.mode, origin), owner)
}

async function stockProbe(owner: Owner) {
  const result = await command(stock, ["api", "get", "/api/info"])
  assert.equal(result.code, 0, result.output)
  assert.equal(
    json<{ pid: number }>(
      `stock API CLI stdout (exit ${result.code}; stderr ${result.stderr.length} characters)`,
      result.stdout,
    ).pid,
    owner.pid,
  )
  await unchanged(owner)
}

async function command(bin: string, args: string[]) {
  const child = Bun.spawn([bin, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 45_000,
    killSignal: "SIGKILL",
  })
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  assert.equal(child.signalCode, null, `${bin} ${args[0]}: ${errors}`)
  return { code, stdout: output, stderr: errors, output: output || errors }
}

async function until(label: string, predicate: () => boolean | Promise<boolean>, signal?: AbortSignal) {
  const deadline = Date.now() + 30_000
  do {
    signal?.throwIfAborted()
    if (await predicate()) return
    await Bun.sleep(30)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

async function staysBlocked(check: () => void | Promise<void>) {
  // The gates stay closed; give an incorrectly unawaited continuation time to reach its public boundary.
  const deadline = Date.now() + 400
  do {
    await check()
    await Bun.sleep(30)
  } while (Date.now() < deadline)
}

async function finishTui(pty: Pty) {
  await pty.wait(homePrompt)
  pty.key(exit)
  await pty.exited()
}

async function dismiss(pty: Pty) {
  pty.key(escape)
  await pty.exited()
}

async function recoveryScreen(label: string, screen: RegExp) {
  await onPty(label, async (pty) => {
    await pty.wait(screen)
    assert.ok(!pty.includes(homePrompt), "Fell through to the main TUI")
    assert.doesNotMatch(pty.outputFrom(0), /\x1b\[\?1006h/, "Core recovery screen requested native mouse capture")
    await dismiss(pty)
  })
}

async function bootstrapFailure(target: Target) {
  await onPty(`${target} bootstrap throws`, async (pty) => {
    await assertBootstrapFailure(pty, target)
    await dismiss(pty)
  })
}

async function assertBootstrapFailure(pty: Pty, target: Target) {
  await pty.wait(ui.failed)
  await pty.wait(`did not complete ${target} bootstrap`)
  assert.ok(!pty.includes(homePrompt), "Fell through to the main TUI")
  assert.ok(!pty.includes(`Fixture ${target} bootstrap failure`), "Exposed the raw loader exception")
  assert.doesNotMatch(pty.outputFrom(0), /\x1b\[\?1006h/, "Core bootstrap failure requested native mouse capture")
}

type Pty = {
  pid: number
  alive(): void
  wait(text: string | RegExp, from?: number, signal?: AbortSignal): Promise<void>
  includes(text: string | RegExp): boolean
  outputFrom(from: number): string
  count(pattern: RegExp): number
  screenTransitions(): number
  focus(label: string): Promise<void>
  key(input: string): void
  resize(cols: number, rows: number): void
  exited(): Promise<void>
}

async function onPty<T>(
  label: string,
  drive: (terminal: Pty) => Promise<T>,
  bin = opm,
  args: string[] = [],
  env = process.env,
  tuiHostTerminal: { kitty?: boolean } = {},
) {
  const decoder = new TextDecoder()
  let transcript = ""
  let recent = 0
  let kittyQueryEnd = 0
  const child = Bun.spawn([bin, ...args], {
    env,
    cwd: project,
    terminal: {
      cols: 120,
      rows: 40,
      data(terminal, bytes) {
        transcript += decoder.decode(bytes, { stream: true })
        if (!tuiHostTerminal.kitty) return
        // Bun provides the PTY, not a terminal emulator. Answer the renderer's Kitty
        // status query as a supported terminal with an initially empty flag stack.
        let query = transcript.indexOf("\x1b[?u", kittyQueryEnd)
        while (query !== -1) {
          kittyQueryEnd = query + 4
          terminal.write("\x1b[?0u")
          query = transcript.indexOf("\x1b[?u", kittyQueryEnd)
        }
        kittyQueryEnd = Math.max(kittyQueryEnd, transcript.length - 3)
      },
    },
  })
  const alive = () => assert.equal(child.exitCode ?? child.signalCode, null, `${label}: PTY exited unexpectedly`)
  const terminal = child.terminal
  assert.ok(terminal)
  const cleaned = (text: string) => stripVTControlCharacters(text).replace(/\s+/g, "")
  const includes = (text: string | RegExp, from = 0) => {
    const output = cleaned(transcript.slice(from))
    return typeof text === "string" ? output.includes(cleaned(text)) : text.test(output)
  }
  try {
    const result = await drive({
      pid: child.pid,
      alive,
      includes,
      outputFrom: (from) => transcript.slice(from),
      count: (pattern) => [...transcript.matchAll(pattern)].length,
      screenTransitions: () => [...transcript.matchAll(/\x1b\[\?1049[hl]/g)].length,
      wait: (text, from, signal) =>
        until(
          `${label}: ${text}`,
          () => {
            alive()
            return includes(text, from)
          },
          signal,
        ),
      focus: async (text) => {
        await until(`${label}: focused ${text}`, () => {
          alive()
          const repaint = transcript.slice(recent)
          const highlighted = `\x1b[48;2;35;52;75m ${text}`
          // A differential repaint can omit the trailing padding cell if it was already correct.
          return repaint.includes(`${highlighted} `) || repaint.includes(`${highlighted}\x1b[0m`)
        })
        // OpenTUI dispatches FRAME after output; do not send a key before the dispatch turn.
        await Bun.sleep(30)
      },
      key: (input) => {
        recent = transcript.length
        terminal.write(input)
      },
      resize: (cols, rows) => terminal.resize(cols, rows),
      exited: async () => {
        await until(`${label}: PTY exit`, () => child.exitCode !== null || child.signalCode !== null)
        assert.equal(await child.exited, 0, `Nonzero exit: ${label}`)
      },
    })
    if (child.exitCode !== null && !(bin === opm && args.length))
      assert.ok(transcript.includes("\x1b[?1049l"), `${label}: alternate screen not restored`)
    return result
  } catch (error) {
    console.error(`${label}: PTY tail:\n${stripVTControlCharacters(transcript).slice(-3_000)}`)
    throw error
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await child.exited
    terminal.close()
  }
}

if (import.meta.path === runner) {
  const scenario = process.argv[2] as keyof typeof scenarios
  assert.ok(Object.hasOwn(scenarios, scenario))
  await inner(scenario, process.argv.includes("--visual"))
} else await outer(process.argv.slice(2))
