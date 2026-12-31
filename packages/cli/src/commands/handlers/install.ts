import { Global } from "@opencode/util/global"
import { Console, Effect } from "effect"
import path from "node:path"
import { Runtime } from "../../framework/runtime"
import { withOpmBootstrapLock, withOpmLaunchLock } from "../../services/opm-launch-coordination"
import { OpmLoaderInstallService } from "../../services/opm-loader-install-service"
import {
  backupInstallTarget,
  fetchInstallStage,
  publishInstallStage,
  validateInstallStage,
  verifyInstallTarget,
} from "../../services/opm-loader-install-tree"
import { ServiceConfig } from "../../services/service-config"
import { handlePromptErrors } from "../../ui/prompt"
import { errorMessage } from "../../util/error"
import { Commands } from "../commands"

export default Runtime.handler(
  Commands.commands.install,
  Effect.fn("cli.opm.install")(function* (input) {
    const explicit = yield* OpmLoaderInstallService.explicitChoice(input)
    const global = yield* Global.Service
    const location = { file: path.join(global.state, ServiceConfig.filename()) }
    const owner = yield* OpmLoaderInstallService.inspect(location)
    const target = yield* installIO(() => backupInstallTarget(path.resolve(global.config))).pipe(
      Effect.mapError((cause) => new Error(`Could not prepare the OPM loader backup: ${errorMessage(cause)}`)),
      Effect.tap((target) =>
        target.backupPath ? Console.log(`OPM loader backup: ${target.backupPath}`) : Effect.void,
      ),
      Effect.uninterruptible,
    )

    // Never keep an election lock while waiting for the user.
    const decision = yield* OpmLoaderInstallService.decide(owner, explicit)
    if (decision === "quit") {
      yield* Console.log("Quit: no service was stopped and the OPM loader was left unchanged.")
      return
    }
    const expected = yield* withOpmLaunchLock(
      location.file,
      Effect.gen(function* () {
        yield* installIO(() => verifyInstallTarget(target))
        const expected = owner.type === "opm" ? { type: "missing" as const } : owner
        if (decision === "stop" && owner.type === "opm") {
          yield* OpmLoaderInstallService.stopConfirmed(location, owner).pipe(
            Effect.tap(() => Console.log("OPM background service stopped. No restart will be attempted by install.")),
          )
        }
        yield* OpmLoaderInstallService.assertInstallable(location, expected)
        return expected
      }),
    )

    yield* Console.log("Fetching the OPM loader…")
    yield* Effect.acquireUseRelease(
      installIO(() => fetchInstallStage(target)),
      (stage) =>
        Effect.gen(function* () {
          const validated = yield* installIO(() => validateInstallStage(stage))
          yield* withOpmLaunchLock(
            location.file,
            withOpmBootstrapLock(
              location.file,
              OpmLoaderInstallService.assertInstallable(location, expected).pipe(
                // The filesystem promise must finish (including rollback) before either lock or the stage is released.
                Effect.andThen(installIO(() => publishInstallStage(target, validated)).pipe(Effect.uninterruptible)),
              ),
            ),
          )
        }),
      (stage) =>
        installIO(() => stage.dispose()).pipe(
          Effect.catch((cause) =>
            Console.warn(`Could not clean OPM install staging at ${stage.scratch}: ${errorMessage(cause)}`),
          ),
        ),
    )
    yield* Console.log(`Installed the OPM loader at ${target.destination}.`)
    yield* Console.log(
      "Static validation found a named bootstrap export in loader.ts. It did not execute the loader or verify runtime compatibility.",
    )
    yield* Console.log("Launch `opm` when ready; install does not start the service.")
  }, handlePromptErrors),
)

function installIO<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (cause) => cause })
}
