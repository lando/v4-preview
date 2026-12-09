import { readdir, rmdir } from "node:fs/promises";
import { UpdateResultSchema, makeUpdateHandoff } from "@lando/engine/operations/update";
import { CORE_VERSION } from "@lando/engine/version";
import { type LandoRoots, updateHandoffDir } from "@lando/paths";
import { StateStore } from "@lando/sdk/services";
import { isNewerVersionStoreError } from "@lando/state-store";
import * as StateStoreLayer from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { formatBugReport } from "./bug-report.ts";
import { renderUpdateResult } from "./command-specs/meta/update.ts";
import { readConfigCliGlobals } from "./config-cli-globals.ts";
import { staticCommandTailSplit } from "./failure-payload-stdout";
import { extractFormatFlags, resolveResultFormat, supportsResultFormat } from "./format-flags.ts";
import { runWithRendererHandling } from "./renderer-boundary.ts";
import { resolveCliRendererMode } from "./renderer-mode-resolution.ts";

export const surfaceDeferredUpdateReceipts = async (
  argv: ReadonlyArray<string>,
  roots: LandoRoots,
  { env, coldConfig }: Pick<CliInvocationContext, "env" | "coldConfig">,
): Promise<boolean> => {
  const split = staticCommandTailSplit(argv);
  const flags =
    split?.command.argv.slice(0, split.command.tailStart) ??
    argv.slice(0, argv.indexOf("--") === -1 ? undefined : argv.indexOf("--"));
  const globals = split?.globals ?? argv;
  if (flags.some((arg) => arg === "--dry-run" || arg.startsWith("--dry-run="))) return false;
  const formatFlags = extractFormatFlags(globals);
  if (formatFlags.jsonList) return false;
  const renderer = await resolveCliRendererMode({
    argv: globals,
    env,
    loadConfigRenderer: async () => (await readConfigCliGlobals(env, coldConfig)).renderer,
  });
  const { format } = resolveResultFormat({ argv: globals, rendererMode: renderer.mode });
  // meta:update declares no opt-in format. Leave the receipt for a later run
  // rather than remapping it into a format the user did not ask for; the
  // requested command then refuses the format on its own terms.
  if (!supportsResultFormat(undefined, format)) return false;
  const handoffDir = updateHandoffDir(roots.userDataRoot);
  const receipt = await Effect.runPromise(
    Effect.gen(function* () {
      const handoff = makeUpdateHandoff(yield* StateStore);
      const names = yield* Effect.tryPromise(() =>
        readdir(handoffDir).catch((cause: unknown) => {
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return [];
          throw cause;
        }),
      );
      for (const name of names.filter((name) => /^[0-9a-f-]{36}\.json$/u.test(name)).sort()) {
        const result = yield* handoff.consumeDeferred(name.slice(0, -5)).pipe(
          Effect.catchIf(
            (error) => isNewerVersionStoreError(error.cause),
            () => Effect.succeed(undefined),
          ),
        );
        if (result !== undefined) return result;
      }
      return undefined;
    }).pipe(Effect.provide(StateStoreLayer.layerAt(roots, { writer: CORE_VERSION }))),
  );
  await rmdir(handoffDir).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && (cause.code === "ENOTEMPTY" || cause.code === "ENOENT"))
      return;
    throw cause;
  });
  if (receipt === undefined) return false;
  await runWithRendererHandling(Effect.succeed(receipt), {
    runtime: Layer.empty,
    command: "meta:update",
    rendererMode: renderer.mode,
    resultFormat: format,
    resultSchema: UpdateResultSchema,
    deprecationWarnings: false,
    completion: (result) =>
      result.hasFailures === true || result.coreFailure !== undefined || result.coreBlocked === true
        ? { ok: false, exitCode: 1 }
        : { ok: true, exitCode: 0 },
    render: (result) => `Previous Windows update result:\n${renderUpdateResult(result)}`,
    formatError: (failure, redactor) =>
      formatBugReport({
        ...failure,
        redactor,
        sourceEnv: env,
        context: { commandId: "meta:update", coldConfig },
        rendererMode: renderer.mode,
      }),
    formatErrorAlreadyRedacted: true,
  });
  return true;
};
