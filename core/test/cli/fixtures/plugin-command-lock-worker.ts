import { createBufferedRendererIO } from "@lando/renderer/io";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { PluginState } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { Context, Effect, Schema } from "effect";
import { specOwnerPolicy, splitCommandTokens } from "../../../src/cli/invocation-parse.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../../src/cli/invocation-selections.ts";
import { createPluginCommandCatalog } from "../../../src/cli/plugin-command-catalog.ts";
import { pluginFlagDefinitions } from "../../../src/cli/plugin-flag-definitions.ts";
import { tryPluginOwnedCommand } from "../../../src/cli/run-plugin-owned-command.ts";
import { processInvocationContext } from "../../../src/runtime/invocation-context.ts";

const [userDataRoot, pluginName, key, action, mode] = process.argv.slice(2);
if (
  userDataRoot === undefined ||
  pluginName === undefined ||
  key === undefined ||
  (action !== "hold" && action !== "probe") ||
  (mode !== "" && mode !== "shared" && mode !== "exclusive") ||
  process.send === undefined
) {
  throw new TypeError("Expected userDataRoot, pluginName, key, action, mode, and IPC channel");
}

const send = process.send.bind(process);
const controller = new AbortController();
let releaseInput: Promise<string> | undefined;
const onMessage = (message: unknown) => {
  if (message === "interrupt") controller.abort("SIGINT");
};
if (action === "hold") process.on("message", onMessage);

const RecordSchema = Schema.Struct({
  owner: Schema.String,
  state: Schema.Literals(["active", "done"]),
});
const transitions = defineTransitions<"absent" | "active" | "done">()({
  start: { from: ["absent", "done"], to: "active", settledIn: ["active"] },
  complete: { from: ["active"], to: "done", settledIn: ["done"] },
});

const spec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
  id: "fixture:lock",
  summary: "Exercise PluginState operation locks.",
  namespace: "fixture",
  bootstrap: "minimal",
  resultSchema: Schema.Struct({ outcome: Schema.String, bucketPath: Schema.String }),
  run: () =>
    Effect.gen(function* () {
      const state = yield* PluginState;
      const bucket = yield* state.open({
        key: "workspace.json",
        schema: RecordSchema,
        version: 1,
        lock: "advisory",
      });
      return yield* state.withLock(
        key,
        Effect.gen(function* () {
          if (action === "hold") {
            if (mode !== "shared") {
              yield* bucket.transition({
                transitions,
                operation: "start",
                state: (current) => (current === null ? "absent" : current.state),
                next: (to) => ({ owner: pluginName, state: to === "absent" ? "done" : to }),
                illegal: (verdict) => new Error(`Illegal transition from ${verdict.from}`),
              });
            }
            releaseInput = Bun.stdin.text();
            send("held");
            const wait = releaseInput;
            yield* Effect.promise(() => wait);
            if (mode !== "shared") {
              yield* bucket.transition({
                transitions,
                operation: "complete",
                state: (current) => (current === null ? "absent" : current.state),
                next: (to) => ({ owner: pluginName, state: to === "absent" ? "done" : to }),
                illegal: (verdict) => new Error(`Illegal transition from ${verdict.from}`),
              });
            }
          }
          return { outcome: "acquired", bucketPath: bucket.path };
        }),
        {
          timeoutMs: 0,
          resource: `workspace ${key}`,
          ...(mode === "shared" || mode === "exclusive" ? { mode } : {}),
        },
      );
    }),
};

const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
const exitCodes: number[] = [];
const env = {
  ...process.env,
  LANDO_USER_CONF_ROOT: `${userDataRoot}/conf`,
  LANDO_USER_CACHE_ROOT: `${userDataRoot}/cache`,
  LANDO_USER_DATA_ROOT: userDataRoot,
  LANDO_SYSTEM_PLUGIN_ROOT: `${userDataRoot}/system`,
};
const catalog = createPluginCommandCatalog({
  signal: controller.signal,
  acquireGraph: () =>
    Effect.succeed({
      commands: [
        {
          id: spec.id,
          descriptor: { id: spec.id, summary: spec.summary ?? "" },
          load: async () => spec as ExecutableCommandSpec,
          pluginName,
          source: "explicit",
        },
      ],
      plugins: [],
      globalPlugins: [],
      certificateAuthorities: [],
      hostContext: Context.empty(),
    }),
  context: {
    ...processInvocationContext(),
    env,
    io,
    setExitCode: (code) => exitCodes.push(code),
  },
});

try {
  const row = await catalog.resolve(spec.id);
  if (row === undefined || "unavailable" in row || row.spec === undefined) {
    throw new Error("Failed to resolve fixture command");
  }
  const tokens = splitCommandTokens([], specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "all").command;
  await tryPluginOwnedCommand(spec.id, row, tokens, controller.signal, catalog, {
    ...DEFAULT_CLI_OUTPUT_SELECTION,
    resultFormat: "json",
    rendererMode: "plain",
  });
  const exitCode = exitCodes.at(-1) ?? 0;
  if (controller.signal.aborted) {
    send("interrupted");
    // Stay alive after cancellation so the parent proves the lock released without process exit.
    await releaseInput;
  } else {
    process.stdout.write(`${JSON.stringify({ exitCode, envelope: JSON.parse(io.stdout()) })}\n`);
  }
} finally {
  process.off("message", onMessage);
  process.disconnect?.();
}
