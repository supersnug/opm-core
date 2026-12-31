#!/usr/bin/env bun
import assert from "node:assert/strict"
import { readSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"

const runner = "/fixture/opm-launch-smoke.ts"
const stock = "/fixture/opencode"
const opm = "/fixture/opm"
const home = "/work/home"
const url = "http://127.0.0.1:38417"
const visual = process.argv.includes("--visual")
const right = "\x1b[C"
const enter = "\r"
const escape = "\x1b"
const warning = "Switching can interrupt active work and disconnect clients."

if (import.meta.path !== runner) {
  const args = process.argv.slice(2).filter((arg) => arg !== "--visual")
  if (process.platform !== "linux" || args.length !== 2 || !args.every((arg) => path.isAbsolute(arg))) {
    throw new Error("Usage (Linux): bun opm-launch-smoke.ts /absolute/stock/opencode /absolute/modded/opm [--visual]")
  }
  if (visual && !(process.stdin.isTTY && process.stdout.isTTY))
    throw new Error("--visual needs an interactive terminal")
  const paths = await Promise.all(args.map((arg) => fs.realpath(arg)))
  assert.notEqual(paths[0], paths[1], "Supply separate stock and OPM native artifacts")
  console.log(`Testing ${visual ? "visually" : "on PTYs"}:\n  Stock: ${paths[0]}\n  OPM:   ${paths[1]}`)
  const results = []
  for (const scenario of ["stock", "opm"]) {
    // A fresh PID namespace also owns detached contenders and TUI helpers on every failure/interrupt.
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
        "--ro-bind",
        paths[0],
        stock,
        "--ro-bind",
        paths[1],
        opm,
        "--ro-bind",
        path.resolve(import.meta.dir, "../test/fixture/opm-loader-bootstrap"),
        "/fixture/loader",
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
        runner,
        scenario,
        ...(visual ? ["--visual"] : []),
      ],
      { stdin: visual ? "inherit" : "ignore", stdout: "inherit", stderr: "inherit" },
    )
    const status = await child.exited
    results.push(status)
  }
  process.exit(results.some((status) => status !== 0) ? 1 : 0)
}

// From here on there is no host HOME, state, network or PID visible to the test.
await fs.mkdir(`${home}/run`, { mode: 0o700 })
await fs.mkdir(`${home}/config/opencode`, { recursive: true })
await fs.mkdir("/work/control")
await fs.cp("/fixture/loader", `${home}/config/opencode/opm`, { recursive: true })
await Bun.write("/work/control/release-service", "")
await Bun.write("/work/control/release-terminal", "")
for (const bin of [stock, opm]) {
  const result = await command(bin, ["--version"])
  assert.equal(result.code, 0, `${bin} --version failed`)
  assert.match(result.output.trim(), /^(?:(?:opencode|opm) )?v?2\.4\.1$/, `Wrong ${bin} release`)
}
assert.equal((await command(stock, ["service", "set", "port", "38417"])).code, 0)
const names = (await fs.readdir(`${home}/config/opencode`)).filter((name) => /^service(?:-[\w.-]+)?\.json$/.test(name))
assert.equal(names.length, 1, "Expected one stock channel service config")
const file = `${home}/state/opencode/${names[0]}`

if (process.argv[2] === "stock") {
  const service = Bun.spawn([stock, "serve", "--service"], { stdout: "ignore", stderr: "inherit" })
  const original = await ready("stock")
  assert.equal(original.pid, service.pid)
  await stockProbe(original)
  const request = await command(opm, ["api", "get", "/api/info"])
  if (request.code === 0) {
    assert.notEqual(JSON.parse(request.output).pid, original.pid, "OPM api silently used the stock owner")
  }
  await unchanged(original)
  await command(opm, [])
  await unchanged(original)
  console.log(
    `PASS stock ${names[0]} registration, authenticated health and OPM api did not use stock pid=${original.pid}`,
  )
  for (const choice of ["quit", "stock", "cancel", "switch"] as const) {
    const steps = {
      quit: "Check that Quit is highlighted first. Enter (or Esc) to quit without switching.",
      stock: "Right to highlight Launch stock, then Enter. Wait for the normal stock home screen, then exit.",
      cancel:
        "Right twice to highlight Switch to OPM, then Enter. Check that Go back is highlighted. Esc, then Enter on Quit.",
      switch:
        "Right twice to highlight Switch to OPM, then Enter. Read the warning; Right to highlight Confirm switch, then Enter. Exit after the OPM home screen appears.",
    }
    if (visual) await show(steps[choice])
    else
      await onPty(`stock conflict: ${choice}`, async ({ wait, focus, key, exited }) => {
        await wait("Stock OpenCode is running")
        await wait(`PID ${original.pid} · version 2.4.1`)
        await wait(warning)
        await focus("Quit")
        await unchanged(original)
        if (choice !== "quit") {
          key(right)
          await focus("Launch stock")
        }
        if (choice === "quit" || choice === "stock") key(enter)
        if (choice === "stock") {
          await wait("Ask anything")
          const pids = (await fs.readdir("/proc")).filter((pid) => /^\d+$/.test(pid) && Number(pid) !== service.pid)
          assert.ok(
            (await Promise.all(pids.map((pid) => fs.readlink(`/proc/${pid}/exe`).catch(() => "")))).includes(stock),
            "Stock choice did not run the supplied stock executable",
          )
          key("\x04")
        }
        if (choice === "cancel" || choice === "switch") {
          key(right)
          await focus("Switch to OPM")
          key(enter)
          await wait("Confirm switch")
          await focus("Go back")
          await unchanged(original)
          if (choice === "cancel") {
            key(escape)
            await wait("Launch stock")
            await focus("Quit")
            await unchanged(original)
            key(enter)
          } else {
            key(right)
            await focus("Confirm switch")
            await unchanged(original)
            key(enter)
            await wait("Ask anything")
            key("\x04")
          }
        }
        await exited()
      })
    if (choice !== "switch") {
      await unchanged(original)
      console.log(`PASS ${choice}: stock identity unchanged`)
    }
  }
  const switched = await ready("opm")
  assert.notEqual(switched.id, original.id)
  assert.notEqual(switched.pid, original.pid)
  assert.equal(await Promise.race([service.exited.then(() => true), Bun.sleep(10_000).then(() => false)]), true)
  await stockProbe(switched)
  console.log(`PASS confirmed switch: stock pid=${original.pid} exited; opm pid=${switched.pid} answered stock client`)
} else {
  await homeScreen("Cold OPM launch", true)
  const original = await ready("opm")
  await homeScreen("Warm OPM launch", false)
  await unchanged(original)
  await stockProbe(original)
  console.log(`PASS cold/warm OPM, same id=${original.id} pid=${original.pid}; untouched stock api read that pid`)
}

async function command(bin: string, args: string[]) {
  const child = Bun.spawn([bin, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 45_000,
    killSignal: "SIGKILL",
  })
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  assert.ok(!child.signalCode, `${bin} ${args[0]} terminated by signal`)
  return { output, code }
}

async function until(label: string, done: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 75_000
  do {
    if (await done()) return
    await Bun.sleep(50)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

async function ready(mode: "stock" | "opm") {
  await until(`shared ${mode} registration`, () => Bun.file(file).exists())
  const record = await Bun.file(file).json()
  assert.equal(record.mode, mode === "stock" ? undefined : "opm", "Wrong registration marker")
  assert.equal(record.version, "2.4.1")
  assert.equal(new URL(record.url).origin, url)
  assert.ok(Number.isSafeInteger(record.pid) && record.pid > 1 && typeof record.id === "string" && record.id.length)
  assert.ok(typeof record.password === "string" && record.password.length, "Missing generated service credential")
  const info = (headers?: HeadersInit) =>
    fetch(`${url}/api/info`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    })
  const authorization = "Basic " + btoa("opencode:" + record.password)
  await until(`${mode} authenticated readiness`, async () => {
    const response = await info({ authorization })
    if (response.status === 503) return false
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.pid, record.pid)
    assert.equal(data.version, record.version)
    return true
  })
  assert.equal((await info()).status, 401)
  assert.equal(await fs.realpath(`/proc/${record.pid}/exe`), mode === "stock" ? stock : opm)
  return { id: String(record.id), pid: Number(record.pid), mode }
}

async function unchanged(owner: Awaited<ReturnType<typeof ready>>) {
  assert.deepEqual(await ready(owner.mode), owner)
}

async function stockProbe(owner: Awaited<ReturnType<typeof ready>>) {
  const result = await command(stock, ["api", "get", "/api/info"])
  assert.equal(result.code, 0)
  assert.equal(JSON.parse(result.output).pid, owner.pid)
  await unchanged(owner)
}

async function show(step: string) {
  console.log(`\n${step}\nPress Enter when ready to launch.`)
  // Leave no async stdin reader competing with the foreground TUI for the next key.
  assert.ok(readSync(0, Buffer.alloc(4096), 0, 4096, null) > 0, "Terminal closed before launch")
  const child = Bun.spawn([opm], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
  assert.equal(await child.exited, 0, `Interactive launch failed: ${step}`)
}

async function homeScreen(label: string, recruitsService: boolean) {
  if (visual)
    return show(
      `${label}: ${recruitsService ? "Look for Launching OPM… while the service starts." : "An existing OPM service should be reused without Launching OPM…."} Opening the terminal interface… may flash briefly. Exit after the normal home screen appears.`,
    )
  const startup = await onPty(label, async ({ wait, key, exited }) => {
    await wait("Ask anything")
    key("\x04")
    await exited()
  })
  assert.ok(startup.checking, `${label}: no local-service check before the home prompt`)
  // Recruitment stays up while the cold service becomes ready. The handoff is transient and
  // the binary may repaint only changed cells, so exact handoff copy belongs to the frame test.
  if (recruitsService) assert.ok(startup.loaderLaunch, `${label}: missing Launching OPM…`)
  else assert.ok(!startup.loaderLaunch, `${label}: displayed loader launch during warm reuse`)
  console.log(`PASS ${label}: ${recruitsService ? "Launching OPM… painted, then " : ""}normal home prompt on PTY`)
}

async function onPty(
  label: string,
  drive: (terminal: {
    wait: (text: string) => Promise<void>
    focus: (label: string) => Promise<void>
    key: (input: string) => void
    exited: () => Promise<void>
  }) => Promise<void>,
) {
  const output = {
    text: "",
    upgrade: false,
    alternate: false,
    restored: false,
    checking: false,
    loaderLaunch: false,
    background: false,
    logo: false,
    oldWarning: false,
  }
  const child = Bun.spawn([opm], {
    terminal: {
      cols: 120,
      rows: 40,
      data(_terminal, bytes) {
        const chunk = Buffer.from(bytes).toString()
        const tail = output.text.slice(-512) + chunk
        output.text = (output.text + chunk).slice(-512_000)
        output.alternate ||= tail.includes("\x1b[?1049h")
        output.restored ||= tail.includes("\x1b[?1049l")
        output.background ||= tail.includes("\x1b[48;2;8;8;8m")
        const text = stripVTControlCharacters(tail).replace(/\s+/g, "")
        output.upgrade ||= /OpenCodeisupdating|OpenCodeupdatedto|Startingthenewbackgroundservice/.test(text)
        output.checking ||= text.includes("Checkingthelocalservice")
        output.loaderLaunch ||= text.includes("LaunchingOPM")
        output.logo ||= text.includes("█▀▀█")
        output.oldWarning ||= text.includes("cannotbefullyenumerated")
      },
    },
  })
  try {
    const terminal = child.terminal
    assert.ok(terminal)
    await drive({
      wait: (text) =>
        until(`${label}: ${text}`, () => {
          assert.equal(child.exitCode, null, `TUI exited while waiting for ${label}: ${text}`)
          // OpenTUI can position separately coloured spans with cursor moves rather than literal spaces.
          return stripVTControlCharacters(output.text).replace(/\s+/g, "").includes(text.replace(/\s+/g, ""))
        }),
      focus: async (labelText) => {
        let seen = false
        await until(`${label}: highlighted ${labelText}`, () => {
          assert.equal(child.exitCode, null, `TUI exited while waiting for ${label}: highlighted ${labelText}`)
          if (!output.text.includes(`\x1b[48;2;35;52;75m ${labelText} `)) return false
          // ANSI bytes may arrive before OpenTUI delivers FRAME to JS. Yield one poll after observing the paint.
          // Focused renderer tests separately assert the actual frame event.
          if (seen) return true
          seen = true
          return false
        })
      },
      key: (input) => {
        output.text = ""
        terminal.write(input)
      },
      exited: async () => {
        await until(`${label}: TUI exit`, () => child.exitCode !== null || child.signalCode !== null)
        assert.equal(await child.exited, 0, `Nonzero exit: ${label}`)
      },
    })
    assert.ok(output.alternate, `${label}: never entered the alternate screen`)
    assert.ok(output.restored, `${label}: did not restore the terminal`)
    assert.ok(output.background && output.logo, `${label}: no painted startup background or block logo`)
    assert.ok(!output.oldWarning, `${label}: saw an obsolete activity-enumeration warning`)
    assert.ok(!output.upgrade, `${label}: saw stock service-upgrade footer`)
    return { checking: output.checking, loaderLaunch: output.loaderLaunch }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await child.exited
    child.terminal?.close()
  }
}
