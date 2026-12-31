#!/usr/bin/env bun
import path from "node:path"
import { scanOpmLoaderInventory } from "../src/services/opm-loader-inventory"
import { discoverLoaderRoots } from "../src/services/opm-loader-roots"
import type { DisplayData, DisplayGroup } from "../src/services/opm-loader-preview"

const usage = `Usage: bun --no-env-file script/opm-loader-preview.ts [--visual] <test-directory>

Pass an explicit fixture directory containing project/ and optionally user/ and system/.
Ancestor .opencode directories are also checked. No loader or service is started.`
const args = process.argv.slice(2)
const visual = args[0] === "--visual"
const directory = args[visual ? 1 : 0]

process.exitCode = await main()

async function main() {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage)
    return 0
  }
  if (args.length !== (visual ? 2 : 1) || !directory || directory.startsWith("-")) {
    console.error(usage)
    return 1
  }
  if (visual && !(process.stdin.isTTY && process.stdout.isTTY)) {
    console.error("--visual needs interactive stdin and stdout.")
    return 1
  }
  const base = path.resolve(directory)
  if (visual) {
    const { show } = await import("../src/services/opm-loader-preview")
    while ((await show(await scan(base))).action === "retry") {
      // A retry repeats discovery as well as fingerprinting; it does not change any settings.
    }
    return 0
  }
  console.log(format(await scan(base)))
  return 0
}

async function scan(base: string): Promise<DisplayData> {
  const project = path.join(base, "project")
  const user = path.join(base, "user")
  const roots = await discoverLoaderRoots(project, {
    env: { HOME: base, OPENCODE_CONFIG_DIR: user, OPENCODE_FLAGS: "project_overlay" },
    system: path.join(base, "system"),
  }).catch(() => undefined)
  if (!roots)
    return {
      kind: "incomplete",
      groups: [],
      problems: [{ path: project, reason: "root discovery failed" }],
      canRetry: true,
    }

  const inventory = await scanOpmLoaderInventory(roots.directories)
  const groups = inventory.groups.map((group) => ({
    id: group.fingerprint,
    representative: group.representative.path,
    duplicates: group.copies.slice(0, -1).map((copy) => copy.path),
  }))
  const problems =
    inventory.kind === "incomplete"
      ? inventory.issues.map((issue) => ({
          path: issue.path,
          reason: issue.code ? `${issue.reason} (${issue.code})` : issue.reason,
        }))
      : []
  if (roots.overlay.status === "unresolved")
    problems.unshift({
      path: roots.overlay.path ?? path.join(user, "project"),
      reason: `personal overlay unresolved (${roots.overlay.reason})`,
    })
  if (problems.length) return { kind: "incomplete", groups, problems, canRetry: true }
  const first = groups[0]
  if (first) return { kind: "found", groups: [first, ...groups.slice(1)] }
  return { kind: "missing", searched: roots.directories.map((root) => path.join(root, "opm")), canRetry: true }
}

function format(data: DisplayData) {
  const text = (value: string) =>
    value.replace(
      /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    )
  const details = (group: DisplayGroup) => [
    `  Representative: ${text(group.representative)}`,
    ...group.duplicates.map((duplicate) => `  Identical location: ${text(duplicate)}`),
  ]
  if (data.kind === "missing")
    return [
      "No OPM loader found",
      data.searched.length ? "Checked locations:" : "No OpenCode extension directories found.",
      ...data.searched.map((candidate) => `  ${text(candidate)}`),
    ].join("\n")
  if (data.kind === "incomplete")
    return [
      "OPM loader scan incomplete. No loader was selected.",
      ...data.problems.map((problem) => `  ${text(problem.path)}: ${text(problem.reason)}`),
      ...data.groups.flatMap((group, index) => [`Known group ${index + 1}:`, ...details(group)]),
    ].join("\n")
  if (data.groups.length === 1) return ["Selected group 1 of 1 (preview only)", ...details(data.groups[0])].join("\n")
  return [
    "Multiple OPM loaders found. No loader was selected; use --visual to preview a choice.",
    ...data.groups.flatMap((group, index) => [`Group ${index + 1}:`, ...details(group)]),
  ].join("\n")
}
