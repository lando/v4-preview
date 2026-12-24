import { hostProxyWorkerEntry } from "@lando/engine/composition";
import { disablePluginsFromSources } from "@lando/engine/runtime/cli-options";
import { hostProxyWorkerArgv } from "@lando/engine/subsystems/host-proxy/worker-process";
import type { PluginManifest } from "@lando/sdk/schema";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";

const PLUGIN_COMMAND_INPUTS_COMMAND = "__internal:plugin-command-inputs";

/**
 * Load a newly activated plugin's commands once so their inputs are known before the first run. The
 * load runs plugin code, which can print, exit, or never return, so it gets its own process with
 * private output. That process ends itself when the load takes too long; the limit here stops one
 * whose thread a plugin blocks. Nothing that happens there reaches the caller. A disabled plugin is
 * not loaded: its first run after it is enabled records the same thing.
 */
export const refreshPluginCommandInputs = Effect.fnUntraced(
  function* (input: {
    readonly manifest: PluginManifest;
    readonly packageRoot: string;
    readonly cacheRoot: string;
  }) {
    if ((input.manifest.contributes?.commands ?? []).length === 0) return;
    const { env, cwd, coldConfig } = yield* CliInvocation;
    if (disablePluginsFromSources({ env, coldConfig }).includes(input.manifest.name)) return;
    const runner = yield* ProcessRunner;
    const [cmd = process.execPath, ...entry] = hostProxyWorkerArgv(hostProxyWorkerEntry()).slice(0, -1);
    yield* runner.run({
      cmd,
      args: [...entry, PLUGIN_COMMAND_INPUTS_COMMAND, input.packageRoot, input.cacheRoot],
      cwd,
      env: Object.fromEntries(
        Object.entries(env).filter(
          (variable): variable is [string, string] =>
            variable[1] !== undefined && variable[0].toUpperCase() !== "BUN_BE_BUN",
        ),
      ),
      replaceEnv: true,
      capture: true,
      timeoutMs: 10_000,
    });
  },
  Effect.catchCause(() => Effect.void),
);
