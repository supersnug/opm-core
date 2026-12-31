#!/usr/bin/env bun
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"

const runner = "/fixture/opm-install-smoke.ts"
const opm = "/fixture/opm"
const stock = "/fixture/opencode"
const home = "/work/home"
const project = "/work/project"
const control = "/work/control"
const defaultRoot = `${home}/config/opencode`
const overrideRoot = `${home}/override`
const systemLoader = "/etc/opencode/opm/loader.ts"
const registrationFile = `${home}/state/opencode/service.json`
const health = "http://127.0.0.1:38417/api/info"
const mark = `${control}/candidate-evaluated`
const oldBytes = "old loader's extra file\n"
const oldLoader = "export async function bootstrap() {}\n"
const candidate = `await Bun.write(${JSON.stringify(mark)}, "candidate code ran")\n`
const scenarios = [
  "missing",
  "override",
  "stock",
  "quit",
  "default",
  "noninteractive",
  "stop",
  "stop-fetch-failure",
  "invalid",
  "conflict",
  "backup-failure",
] as const
type Scenario = (typeof scenarios)[number]
type Owner = { pid: number; id: string; version: string; password: string; mode?: "opm" }
type GitEvent = { args: string[]; validSource: boolean; backups: string[]; oldBytes: string | null; ownerAlive: boolean }

async function outer([stockArg, opmArg, ...requested]: string[]) {
  assert.ok(
    process.platform === "linux" && path.isAbsolute(stockArg ?? "") && path.isAbsolute(opmArg ?? ""),
    "Usage (Linux): bun --no-env-file script/opm-install-smoke.ts /absolute/stock/opencode /absolute/modded/opm [scenario ...]",
  )
  assert.ok(requested.every((scenario) => scenarios.some((known) => known === scenario)), "Unknown smoke scenario")
  const artifacts = await Promise.all([stockArg, opmArg].map((arg) => fs.realpath(arg)))
  const [stockStat, opmStat] = await Promise.all(artifacts.map((artifact) => fs.stat(artifact)))
  assert.ok(stockStat.ino !== opmStat.ino || stockStat.dev !== opmStat.dev, "Supply separate artifacts")
  for (const artifact of artifacts) {
    assert.deepEqual(new Uint8Array(await Bun.file(artifact).slice(0, 4).arrayBuffer()), Uint8Array.of(127, 69, 76, 70))
  }
  const mounts = ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/passwd", "/etc/group"]
  const env = {
    PATH: "/fixture/git-bin:/usr/bin:/bin",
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
  const failures = []
  for (const scenario of requested.length ? requested : scenarios) {
    console.log(`\n=== ${scenario} ===`)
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
        path.resolve(import.meta.dir, "../test/fixture/opm-install-smoke"),
        "/fixture/git-bin",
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
        "--tmpfs",
        "/etc/opencode",
        "--dir",
        project,
        "--dir",
        home,
        "--chdir",
        project,
        ...Object.entries(env).flatMap(([key, value]) => ["--setenv", key, value]),
        "/fixture/bun",
        "--no-env-file",
        runner,
        scenario,
      ],
      { stdin: "ignore", stdout: "inherit", stderr: "inherit", timeout: 120_000, killSignal: "SIGKILL" },
    )
    if ((await child.exited) !== 0) failures.push(scenario)
  }
  assert.deepEqual(failures, [], "Failed scenarios")
}

async function inner(scenario: Scenario) {
  assert.equal(process.env.HOME, home)
  assert.equal(process.cwd(), project)
  assert.equal(Bun.which("git"), "/fixture/git-bin/git")
  await fs.mkdir(defaultRoot, { recursive: true })
  await fs.mkdir(`${home}/run`, { mode: 0o700 })
  await fs.mkdir(control)
  for (const bin of [stock, opm]) {
    const result = await command(bin, ["--version"])
    assert.equal(result.code, 0, result.output)
    assert.match(result.output.trim(), /^(?:(?:opencode|opm) )?v?2\.4\.1$/)
  }
  const port = await command(stock, ["service", "set", "port", "38417"])
  assert.equal(port.code, 0, port.output)
  const root = scenario === "override" ? overrideRoot : defaultRoot
  const destination = `${root}/opm`
  const backupRoot = `${root}/opm-backups`
  const hadLoader = scenario !== "missing" && scenario !== "override"
  const projectLoader = `${project}/.opencode/opm/loader.ts`
  if (hadLoader) {
    await Bun.write(`${destination}/loader.ts`, oldLoader)
    await Bun.write(`${destination}/old-only.txt`, oldBytes)
  }
  if (scenario === "override") {
    await Bun.write(`${defaultRoot}/opm/loader.ts`, "// default config remains untouched\n")
    await Bun.write(projectLoader, "// project loader remains untouched\n")
    await Bun.write(systemLoader, "// system loader remains untouched\n")
  }
  if (scenario === "stock") {
    const help = await command(stock, ["--help"])
    assert.equal(help.code, 0, help.output)
    assert.doesNotMatch(help.output, /^[ \t]+install(?:[ \t]|$)/m)
  }
  if (scenario === "backup-failure") await Bun.write(backupRoot, "obstructed backup")

  const owner =
    scenario === "stock"
      ? await startStock()
      : ["quit", "default", "noninteractive", "stop", "stop-fetch-failure", "conflict", "backup-failure"].includes(
            scenario,
          )
        ? await startOpm()
        : undefined
  if (owner) console.log(`Verified live ${owner.mode ?? "stock"} owner PID ${owner.pid}`)
  const outcome = scenario === "invalid" ? "invalid" : scenario === "stop-fetch-failure" ? "fetch-failure" : "valid"
  await makeRepository(outcome)
  await Bun.write(`${control}/config.json`, JSON.stringify({ destination, backupRoot, oldPid: owner?.pid, outcome }))
  // All scenario setup finishes before the installer is invoked so backup changes are attributable to install.
  const before = await directory(root)
  const backupExpected = hadLoader && scenario !== "conflict" && scenario !== "backup-failure"
  const choices: Partial<Record<Scenario, string[]>> = {
    quit: ["--quit"],
    conflict: ["--stop", "--quit"],
    stop: ["--stop"],
    "stop-fetch-failure": ["--stop"],
    "backup-failure": ["--stop"],
  }
  const args = choices[scenario] ?? []
  const result =
    scenario === "default"
      ? await withPty(opm, ["install"], async (pty) => {
          await pty.wait(/quit/i)
          await pty.wait(/stop\s*(?:the\s*)?service\s*and\s*install/i)
          await pty.wait(/interrupt|disconnect/i)
          assert.ok(owner)
          await sameOwner(owner)
          const backup = await preservedBackup(backupRoot)
          assert.deepEqual(await gitEvents(), [])
          console.log(`Before confirming prompt: original owner still running, backup present at ${backup}, no git call`)
          pty.write("\r")
          return pty.exit()
        })
      : await command(
          opm,
          ["install", ...args],
          scenario === "override" ? { ...process.env, OPENCODE_CONFIG_DIR: overrideRoot } : process.env,
        )
  console.log(`opm install ${args.join(" ")}: exit ${result.code}\n${result.output.trim()}`)
  const published = ["missing", "override", "stock", "stop"].includes(scenario)
  const quit = scenario === "quit" || scenario === "default"
  if (published || quit) assert.equal(result.code, 0, result.output)
  else assert.notEqual(result.code, 0, result.output)
  if (published) {
    assert.match(result.output, /launch|run .?opm|start .?opm/i, "Success should advise launching OPM separately")
    assert.match(result.output, /static|runtime|not (?:run|executed|evaluated|guarantee)/i, "Missing validation limits")
  }
  if (quit) assert.match(result.output, /quit|cancel/i)
  if (scenario === "noninteractive") assert.match(result.output, /non.?interactive|tty|--stop|--quit/i)
  if (scenario === "conflict") assert.match(result.output, /--stop.*--quit|--quit.*--stop/s)
  if (scenario === "invalid") assert.match(result.output, /loader\.ts|bootstrap|validat/i)
  if (scenario === "backup-failure") assert.match(result.output, /backup/i)
  if (scenario === "stop-fetch-failure") {
    assert.match(result.output, /fetch|clone|fixture: clone failed/i)
    assert.match(result.output, /stopped/i)
    assert.match(result.output, /restart|launch|run .?opm/i)
  }

  const events = await gitEvents()
  const fetched = published || scenario === "invalid" || scenario === "stop-fetch-failure"
  assert.equal(events.length, Number(fetched), "Unexpected number of fixed-source fetch attempts")
  const backup = backupExpected ? await preservedBackup(backupRoot) : undefined
  if (backup) assert.ok(result.output.includes(backup), `Missing reported backup path: ${backup}`)
  if (!backupExpected && scenario !== "backup-failure") assert.deepEqual(await directory(backupRoot), [])
  if (fetched) {
    const { args: gitArgs, ...stateAtFetch } = events[0]
    assert.deepEqual(
      stateAtFetch,
      {
        validSource: true,
        backups: backup ? [`${path.relative(backupRoot, backup)}/old-only.txt`] : [],
        oldBytes: hadLoader ? oldBytes : null,
        ownerAlive: scenario === "stock",
      },
      "At clone: original loader and any backup must exist; stock remains alive and a confirmed OPM stop is done",
    )
    console.log(
      `git ${JSON.stringify(gitArgs)}; backup=${Boolean(backup)}, old loader=${hadLoader}, old pid alive=${scenario === "stock"}`,
    )
  }
  if (published) {
    assert.deepEqual(await directory(destination), ["loader.ts", "new-only.txt"])
    assert.equal(await Bun.file(`${destination}/loader.ts`).text(), `${candidate}export function bootstrap() {}\n`)
    assert.equal(await Bun.file(`${destination}/new-only.txt`).text(), "new loader's extra file\n")
  }
  if (!published && hadLoader) {
    assert.deepEqual(await directory(destination), ["loader.ts", "old-only.txt"])
    assert.equal(await Bun.file(`${destination}/loader.ts`).text(), oldLoader)
    assert.equal(await Bun.file(`${destination}/old-only.txt`).text(), oldBytes)
  }
  if (scenario === "override") {
    assert.equal(await Bun.file(`${defaultRoot}/opm/loader.ts`).text(), "// default config remains untouched\n")
    assert.equal(await Bun.file(projectLoader).text(), "// project loader remains untouched\n")
    assert.equal(await Bun.file(systemLoader).text(), "// system loader remains untouched\n")
  }
  const after = await directory(root)
  assert.deepEqual(
    after,
    [...new Set([...before, ...(backup ? ["opm-backups"] : []), ...(published ? ["opm"] : [])])].sort(),
  )
  assert.equal(await Bun.file(mark).exists(), false, "Installer evaluated candidate code")
  if (owner && scenario !== "stop" && scenario !== "stop-fetch-failure") await sameOwner(owner)
  else await noOwner()
  console.log(`PASS ${scenario}`)
}

async function makeRepository(outcome: string) {
  const repo = `${control}/repo`
  await fs.mkdir(repo)
  const init = await command("/usr/bin/git", ["-C", repo, "init", "--initial-branch=main"])
  assert.equal(init.code, 0, init.output)
  const exported = outcome === "invalid" ? "export function unrelated() {}\n" : "export function bootstrap() {}\n"
  await Bun.write(`${repo}/loader.ts`, candidate + exported)
  await Bun.write(`${repo}/new-only.txt`, "new loader's extra file\n")
  for (const args of [
    ["add", "."],
    ["-c", "user.name=Smoke Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture main"],
  ]) {
    const result = await command("/usr/bin/git", ["-C", repo, ...args])
    assert.equal(result.code, 0, result.output)
  }
}

async function directory(dir: string) {
  return (await fs.readdir(dir).catch((error) => {
    if (error.code === "ENOENT") return []
    throw error
  })).sort()
}

async function gitEvents(): Promise<GitEvent[]> {
  const log = Bun.file(`${control}/git.jsonl`)
  return (await log.exists()) ? (await log.text()).trim().split("\n").map((entry) => JSON.parse(entry)) : []
}

async function preservedBackup(root: string) {
  assert.equal((await directory(root)).length, 1, `Expected exactly one retained backup at ${root}`)
  const entries = await Array.fromAsync(new Bun.Glob("**/old-only.txt").scan({ cwd: root }))
  assert.equal(entries.length, 1, `Expected exactly one copy of the old tree inside ${root}`)
  const backup = path.dirname(path.join(root, entries[0]))
  assert.equal((await fs.stat(root)).mode & 0o077, 0, "Backup container is not private")
  assert.equal(await Bun.file(`${backup}/loader.ts`).text(), oldLoader)
  assert.equal(await Bun.file(`${backup}/old-only.txt`).text(), oldBytes)
  return backup
}

async function startStock() {
  const service = Bun.spawn([stock, "serve", "--service"], { stdin: "ignore", stdout: "ignore", stderr: "inherit" })
  // Leave stock running through every assertion; the sandbox PID namespace tears it down on exit.
  service.unref()
  const owner = await ready(stock)
  assert.equal(owner.pid, service.pid)
  return owner
}

async function startOpm() {
  return withPty(opm, [], async (pty) => {
    await pty.wait(/Ask\s*anything/i)
    const owner = await ready(opm)
    pty.write("\x04")
    const result = await pty.exit()
    assert.equal(result.code, 0, result.output)
    await sameOwner(owner)
    return owner
  })
}

async function ready(bin: typeof stock | typeof opm): Promise<Owner> {
  let registration: string | undefined
  await until("published registration file", async () => {
    // A Bun.file first probed before the atomic rename can retain a zero-byte read size.
    registration = await fs.readFile(registrationFile, "utf8").catch((error) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
    return registration !== undefined
  })
  assert.ok(registration !== undefined)
  const owner: Owner = JSON.parse(registration)
  assert.equal(owner.mode, bin === opm ? "opm" : undefined)
  assert.equal(owner.version, "2.4.1")
  assert.ok(owner.password && owner.id)
  assert.equal(await fs.readlink(`/proc/${owner.pid}/exe`), bin)
  await sameOwner(owner)
  return owner
}

async function sameOwner(owner: Owner) {
  assert.deepEqual(await Bun.file(registrationFile).json(), owner, "Registration changed")
  await until("authenticated service health", async () => {
    const response = await fetch(health, {
      headers: { authorization: `Basic ${btoa(`opencode:${owner.password}`)}` },
      signal: AbortSignal.timeout(1_500),
      redirect: "error",
    }).catch(() => undefined)
    if (!response || response.status === 503) return false
    assert.equal(response.status, 200)
    assert.equal((await response.json()).pid, owner.pid, "Different service answered health check")
    return true
  })
}

async function noOwner() {
  assert.equal(await Bun.file(registrationFile).exists(), false, "Unexpected service registration")
  assert.equal(
    await fetch(health, { signal: AbortSignal.timeout(1_500), redirect: "error" }).catch(() => undefined),
    undefined,
    "Unexpected service listener",
  )
}

async function command(bin: string, args: string[], env = process.env) {
  const child = Bun.spawn([bin, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    killSignal: "SIGKILL",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  assert.equal(child.signalCode, null, `${bin} ${args.join(" ")}: ${stderr}`)
  return { code, output: `${stdout}\n${stderr}` }
}

async function until(label: string, predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 25_000
  do {
    if (await predicate()) return
    await Bun.sleep(30)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

type Pty = {
  wait(text: RegExp): Promise<void>
  write(text: string): void
  exit(): Promise<{ code: number; output: string }>
}

async function withPty<T>(bin: string, args: string[], drive: (pty: Pty) => Promise<T>) {
  const decoder = new TextDecoder()
  let transcript = ""
  const child = Bun.spawn([bin, ...args], {
    terminal: {
      cols: 120,
      rows: 40,
      data(_terminal, bytes) {
        transcript += decoder.decode(bytes, { stream: true })
      },
    },
  })
  const terminal = child.terminal
  assert.ok(terminal)
  const output = () => stripVTControlCharacters(transcript)
  try {
    return await drive({
      wait: (text) =>
        until(`${bin} ${args.join(" ")} PTY ${text}`, () => {
          if (text.test(output())) return true
          assert.equal(child.exitCode ?? child.signalCode, null, "PTY exited before expected output")
          return false
        }),
      write: (text) => terminal.write(text),
      exit: async () => {
        await until("PTY exit", () => child.exitCode !== null || child.signalCode !== null)
        assert.equal(child.signalCode, null)
        await Bun.sleep(30)
        return { code: await child.exited, output: output() }
      },
    })
  } catch (error) {
    console.error(`PTY transcript:\n${output().slice(-3_000)}`)
    throw error
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await child.exited
    terminal.close()
  }
}

if (import.meta.path === runner) {
  const scenario = scenarios.find((name) => name === process.argv[2])
  assert.ok(scenario)
  await inner(scenario)
} else await outer(process.argv.slice(2))
