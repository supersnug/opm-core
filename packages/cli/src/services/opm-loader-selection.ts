export * as OpmLoaderSelection from "./opm-loader-selection"

import { lstat } from "node:fs/promises"
import path from "node:path"
import { scanOpmLoaderInventory } from "./opm-loader-inventory"
import { discoverLoaderRoots, type LoaderRoot, type LoaderRootOptions } from "./opm-loader-roots"

export type Candidate = LoaderRoot & { readonly fingerprint: string }
export type Group = {
  readonly fingerprint: string
  readonly representative: Candidate
  readonly copies: readonly Candidate[]
}
export type Problem = { readonly path: string; readonly reason: string }
export type Scan =
  | { readonly kind: "missing"; readonly searched: readonly string[] }
  | {
      readonly kind: "incomplete"
      readonly searched: readonly string[]
      readonly problems: readonly Problem[]
      readonly groups: readonly Group[]
    }
  | { readonly kind: "found"; readonly groups: readonly [Group, ...Group[]] }

const issueLabels = {
  "extension-root-not-directory": "Configuration root is not a directory.",
  "loader-not-directory": "Expected an opm directory.",
  "loader-symlink": "The opm directory cannot be a symbolic link.",
  "scan-failed": "Could not read the loader directory.",
} as const
const overlayLabels = {
  "external-config": "External configuration may change whether the personal project overlay is enabled.",
  "managed-preferences": "Managed preferences may change whether the personal project overlay is enabled.",
  "project-identity": "The personal project overlay could not be located without a resolved project identity.",
} as const

/** Discover structurally eligible loaders, without evaluating a candidate or consulting a server. */
export async function discover(directory: string, options?: LoaderRootOptions): Promise<Scan> {
  const location = path.resolve(options?.cwd ?? process.cwd(), directory)
  const roots = await discoverLoaderRoots(location, options).catch(() => undefined)
  if (!roots)
    return {
      kind: "incomplete",
      searched: [],
      groups: [],
      problems: [{ path: location, reason: "Could not discover the OpenCode configuration roots." }],
    }

  const searched = roots.directories.map((root) => path.join(root, "opm"))
  const inventory = await scanOpmLoaderInventory(roots.directories)
  const byRoot = new Map(roots.sources.map((root) => [root.directory, root.source]))
  const problems: Problem[] =
    inventory.kind === "incomplete"
      ? inventory.issues.map((issue) => ({
          path: issue.path,
          reason: `${issueLabels[issue.reason]}${issue.code ? ` (${issue.code})` : ""}`,
        }))
      : []
  if (roots.overlay.status === "unresolved")
    problems.push({ path: roots.overlay.path ?? location, reason: overlayLabels[roots.overlay.reason] })

  const groups: Group[] = []
  for (const group of inventory.groups) {
    const copies = group.copies.map((copy) => ({
      directory: copy.path,
      // Inventory copies are drawn only from roots.directories, the same paths keyed by byRoot.
      source: byRoot.get(copy.extensionRoot)!,
      fingerprint: group.fingerprint,
    }))
    const eligible = (
      await Promise.all(
        copies.map(async (copy) => {
          const entrypoint = path.join(copy.directory, "loader.ts")
          const stat = await lstat(entrypoint).catch(() => undefined)
          if (stat?.isFile() && stat.nlink === 1) return { copy }
          return {
            problem: { path: entrypoint, reason: "Expected a readable, regular, unlinked loader.ts entrypoint." },
          }
        }),
      )
    ).flatMap((result) => {
      if (result.copy) return [result.copy]
      problems.push(result.problem)
      return []
    })
    // Within identical content, prefer the highest-precedence eligible non-project copy.
    // A project path is not upgraded to trusted merely because its bytes match.
    const representative = eligible.findLast((copy) => copy.source !== "project") ?? eligible.at(-1)
    if (representative) groups.push({ fingerprint: group.fingerprint, representative, copies })
  }
  if (problems.length) return { kind: "incomplete", searched, groups, problems }
  const [first, ...rest] = groups
  if (first) return { kind: "found", groups: [first, ...rest] }
  return { kind: "missing", searched }
}

/** A recorded fingerprint disambiguates a warm reuse; an incomplete scan cannot prove it. */
export function match(scan: Scan, recordedFingerprint: string | undefined): Candidate | undefined {
  if (scan.kind !== "found" || !recordedFingerprint) return
  return scan.groups.find((group) => group.fingerprint === recordedFingerprint)?.representative
}
