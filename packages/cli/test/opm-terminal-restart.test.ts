import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test.skipIf(process.platform !== "linux" || !["x64", "arm64"].includes(process.arch))(
  "compiled terminal restart keeps a private draft and loads a fresh loader and hook registry",
  async () => {
    await using root = await tmpdir()
    const loader = path.join(root.path, "opm")
    await mkdir(loader)
    await Bun.write(
      path.join(loader, "loader.ts"),
      `
        let boots = 0
        export function bootstrap(host) {
          if (host.target !== "terminal" || ++boots !== 1) throw new Error("not a fresh terminal")
          host.status("terminal bootstrap " + boots)
          host.registerHook({ target: "terminal.prompt.placeholder", phase: "replace", run: () => "fresh terminal hook" })
          host.registerTuiSetup(() => {})
        }
      `,
    )
    const outfile = path.join(root.path, "compiled-terminal-restart")
    const compile = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "build",
        "--compile",
        path.join(import.meta.dir, "fixture/opm-terminal-restart-probe.ts"),
        "--outfile",
        outfile,
      ],
      { env: isolatedEnv(root.path) },
    )
    expect(compile.exitCode, compile.stderr.toString()).toBe(0)
    const child = Bun.spawnSync([outfile, "--prompt", "previous startup prompt", "--continue"], {
      cwd: root.path,
      env: isolatedEnv(root.path, { OPM_RESTART_TEST_ROOT: root.path }),
      timeout: 5_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(child.stdout.toString().trim().split("\n")).toEqual([
      "terminal bootstrap 1",
      `pid ${child.pid}`,
      "terminal bootstrap 1",
      `pid ${child.pid}`,
      "restored",
    ])
  },
)
