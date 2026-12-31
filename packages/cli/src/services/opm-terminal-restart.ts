import { dlopen, FFIType, ptr } from "bun:ffi"
import { createHash } from "node:crypto"
import { closeSync, fstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs"
import { Option, Schema } from "effect"
import type { VerifiedOwner } from "@opencode/client/effect/service"
import { Location } from "@opencode/schema/location"
import { PromptMention } from "@opencode/schema/prompt"
import { PromptInput } from "@opencode/schema/prompt-input"
import type { TuiRestartState } from "@opencode/tui"

const fdVariable = "OPM_TERMINAL_RESTART_FD"
const descriptorName = "opm-terminal-restart"
const executable = "/proc/self/exe"
const maximumBytes = 16 * 1024 * 1024
const seals = 0x0f // F_SEAL_SEAL | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE
const setFd = 2 // F_SETFD
const addSeals = 1033 // F_ADD_SEALS
const getSeals = 1034 // F_GET_SEALS

const wire = Schema.Struct({
  version: Schema.Literal(1),
  owner: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  state: Schema.Struct({
    route: Schema.Union([
      Schema.Struct({ type: Schema.Literal("home"), location: Schema.optional(Location.Ref) }),
      Schema.Struct({
        type: Schema.Literal("session"),
        sessionID: Schema.String.check(Schema.isMinLength(1)),
      }),
    ]),
    draft: Schema.optional(
      Schema.Struct({
        cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        prompt: Schema.Struct({
          ...PromptInput.Prompt.fields,
          files: Schema.optional(
            Schema.Array(Schema.Struct({ ...PromptInput.FileAttachment.fields, path: Schema.optional(Schema.String) })),
          ),
          mode: Schema.optional(Schema.Literals(["normal", "shell"])),
          pasted: Schema.Array(Schema.Struct({ text: Schema.String, source: PromptMention })),
        }),
      }),
    ),
  }),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(wire), { onExcessProperty: "error" })

export function ownerToken(owner: VerifiedOwner) {
  const { id, pid, version, mode, url, password, loaderFingerprint } = owner.info
  return createHash("sha256")
    .update(JSON.stringify([id, pid, version, mode, url, password, loaderFingerprint]))
    .digest("hex")
}

function native() {
  if (
    process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64") ||
    !Bun.main.startsWith("/$bunfs/")
  )
    throw new Error("A fresh OPM terminal restart requires a compiled Linux client.")
  return dlopen("libc.so.6", {
    memfd_create: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  })
}

// Store both the pointer table and all C strings in a single allocation kept live by the native call.
function strings(values: string[]) {
  if (values.some((value) => value.includes("\0"))) throw new Error("Invalid OPM restart arguments or environment.")
  const length = (values.length + 1) * 8
  const buffer = Buffer.alloc(length + values.reduce((total, value) => total + Buffer.byteLength(value) + 1, 0))
  const base = BigInt(ptr(buffer))
  let cursor = length
  values.forEach((value, index) => {
    buffer.writeBigUInt64LE(base + BigInt(cursor), index * 8)
    cursor += buffer.write(value, cursor, "utf8") + 1
  })
  return buffer
}

type Flags = { auto?: boolean; showCoreIntro?: boolean; skipLoaderScreen?: boolean }
let pending: { run: () => void; discard: () => void; armed: boolean } | undefined

export function stage(state: TuiRestartState, owner: string, flags: Flags) {
  if (pending) throw new Error("A fresh OPM terminal restart is already staged.")
  const text = JSON.stringify({ version: 1, owner, state })
  if (Buffer.byteLength(text) > maximumBytes)
    throw new Error("This draft is too large to carry through a terminal restart.")
  if (Option.isNone(decode(text)))
    throw new Error("This draft or route cannot be preserved through a terminal restart.")
  const api = native()
  let fd = -1
  try {
    readlinkSync(executable)
    fd = api.symbols.memfd_create(Buffer.from(`${descriptorName}\0`), 3) // MFD_CLOEXEC | MFD_ALLOW_SEALING
    if (fd < 3) throw new Error("Could not open a private OPM restart descriptor.")
    writeFileSync(fd, text, "utf8")
    if (api.symbols.fcntl(fd, addSeals, seals) === -1)
      throw new Error("Could not seal the private OPM restart descriptor.")
    const args = strings([
      "opm",
      ...(flags.auto ? ["--auto"] : []),
      ...(flags.showCoreIntro ? ["--show-core-intro"] : []),
      ...(flags.skipLoaderScreen ? ["--skip-loader-screen"] : []),
    ])
    const env = strings([
      ...Object.entries(process.env).flatMap(([key, value]) =>
        key !== fdVariable && value !== undefined ? [`${key}=${value}`] : [],
      ),
      `${fdVariable}=${fd}`,
    ])
    if (args.length + env.length > 128 * 1024)
      throw new Error("The environment is too large to safely restart the OPM terminal.")
    const discard = () => {
      closeSync(fd)
      api.close()
    }
    const launch = {
      armed: false,
      discard,
      run() {
        try {
          // Bun's process.execve closes inherited descriptors, even with CLOEXEC cleared.
          if (api.symbols.fcntl(fd, setFd, 0) !== -1) api.symbols.execve(Buffer.from(`${executable}\0`), args, env)
          throw new Error(
            state.draft
              ? "Could not open the fresh OPM terminal. Its unsent draft was not restored."
              : "Could not open the fresh OPM terminal.",
          )
        } finally {
          discard()
        }
      },
    }
    pending = launch
    return () => {
      launch.armed = true
    }
  } catch (error) {
    if (fd >= 0) closeSync(fd)
    api.close()
    throw error
  }
}

/** Call after CLI scopes have released; a successful exec does not return. */
export function runIfArmed() {
  const launch = pending
  pending = undefined
  if (launch?.armed) launch.run()
  if (launch && !launch.armed) launch.discard()
}

export function take(): { owner: string; state: TuiRestartState } | undefined {
  const marker = process.env[fdVariable]
  if (marker === undefined) return
  delete process.env[fdVariable]
  const fd = Number(marker)
  const invalid = () => new Error("Could not read the private OPM terminal restart state. No draft was restored.")
  if (!/^[1-9]\d{0,8}$/u.test(marker) || fd < 3) throw invalid()
  let privateFd = false
  try {
    if (readlinkSync(`/proc/self/fd/${fd}`) !== `/memfd:${descriptorName} (deleted)`) throw invalid()
    privateFd = true
    const api = native()
    try {
      if (api.symbols.fcntl(fd, getSeals, 0) !== seals) throw invalid()
    } finally {
      api.close()
    }
    const size = fstatSync(fd).size
    if (!size || size > maximumBytes) throw invalid()
    // A positional read starts at zero; the descriptor's shared file offset is past the write.
    const text = readFileSync(`/proc/self/fd/${fd}`, "utf8")
    const decoded = decode(text)
    if (Option.isNone(decoded)) throw invalid()
    return { owner: decoded.value.owner, state: decoded.value.state as TuiRestartState }
  } catch {
    throw invalid()
  } finally {
    if (privateFd) closeSync(fd)
  }
}

export * as OpmTerminalRestart from "./opm-terminal-restart"
