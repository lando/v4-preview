import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { Cause, Effect, Exit, Result, Schema } from "effect";
import { makePluginStateStore } from "../../../src/plugin.ts";
import { makeStateStore } from "../../../src/service.ts";
import { lockTestAccess } from "../lock-test-access.ts";

const RegistryRecord = Schema.Struct({
  state: Schema.Literals(["creating", "running", "stopped"]),
  step: Schema.Int,
});

const registryTransitions = defineTransitions<"absent" | "creating" | "running" | "stopped">()({
  begin: { from: ["absent", "stopped"], to: "creating" },
  finish: { from: ["creating"], to: "running", settledIn: ["running"] },
});

const [userDataRoot, plugin, key, action, mode, transition] = process.argv.slice(2);
if (
  userDataRoot === undefined ||
  plugin === undefined ||
  key === undefined ||
  (action !== "hold" && action !== "probe" && action !== "core-probe" && action !== "read-registry") ||
  (mode !== undefined && mode !== "" && mode !== "shared" && mode !== "exclusive") ||
  process.send === undefined
) {
  throw new TypeError("Expected userDataRoot, plugin, key, action, optional mode, and IPC channel");
}

const send = process.send.bind(process);
const roots = {
  userConfRoot: userDataRoot,
  userCacheRoot: userDataRoot,
  userDataRoot,
  systemPluginRoot: userDataRoot,
};
const stateService = makeStateStore({ privateFileAccess: lockTestAccess, roots });
const pluginRoot = AbsolutePath.make(`${userDataRoot}/plugins/${plugin}`);
const store = makePluginStateStore(stateService, pluginRoot, lockTestAccess);
const controller = new AbortController();
const interrupt = (message: unknown) => {
  if (message === "interrupt") controller.abort();
};
let input: Promise<string> | undefined;
if (action === "hold") process.on("message", interrupt);

const registryBucket = () =>
  store.open({
    key: "registry.json",
    schema: RegistryRecord,
    version: 1,
    lock: "advisory",
  });

try {
  const effect: Effect.Effect<unknown, StateStoreError | Error, StateStore> =
    action === "core-probe"
      ? stateService.withLock(key, Effect.succeed("acquired"), {
          timeoutMs: 0,
          resource: "the core lock",
          ...(mode === "shared" || mode === "exclusive" ? { mode } : {}),
        })
      : action === "read-registry"
        ? registryBucket().pipe(Effect.flatMap((bucket) => bucket.get))
        : store.withLock(
            key,
            Effect.gen(function* () {
              const provided = yield* StateStore;
              if (provided !== stateService) throw new TypeError("The lock body received the wrong service");
              if (transition === "transition") {
                const bucket = yield* registryBucket();
                yield* bucket.transition({
                  transitions: registryTransitions,
                  operation: "begin",
                  state: (current) => (current === null ? "absent" : current.state),
                  next: (to, current) => ({
                    state: to === "absent" ? "stopped" : to,
                    step: (current?.step ?? 0) + 1,
                  }),
                  illegal: (verdict) => new Error(`Illegal transition: ${verdict.from}`),
                });
              }
              if (action === "hold") {
                input = Bun.stdin.text();
                send("held");
                const release = input;
                yield* Effect.promise(() => release);
                if (transition === "transition") {
                  const bucket = yield* registryBucket();
                  yield* bucket.transition({
                    transitions: registryTransitions,
                    operation: "finish",
                    state: (current) => (current === null ? "absent" : current.state),
                    next: (to, current) => ({
                      state: to === "absent" ? "stopped" : to,
                      step: (current?.step ?? 0) + 1,
                    }),
                    illegal: (verdict) => new Error(`Illegal transition: ${verdict.from}`),
                  });
                }
              }
              return "acquired";
            }),
            {
              timeoutMs: 0,
              resource: "the workspace",
              ...(mode === "shared" || mode === "exclusive" ? { mode } : {}),
            },
          );

  const result = await Effect.runPromiseExit(
    effect.pipe(Effect.result, Effect.provideService(StateStore, stateService)),
    { signal: controller.signal },
  );
  if (Exit.isSuccess(result)) {
    const lock = result.value;
    const output = Result.isSuccess(lock)
      ? { outcome: lock.success }
      : lock.failure instanceof StateStoreError
        ? {
            outcome: "failed",
            tag: lock.failure._tag,
            reason: lock.failure.reason,
            lockFailure: lock.failure.lockFailure,
            resource: lock.failure.resource,
            timeoutMs: lock.failure.timeoutMs,
          }
        : { outcome: "failed", message: lock.failure.message };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } else if (Exit.hasInterrupts(result)) {
    send("interrupted");
    // Hold the process alive without holding the lock until the parent closes stdin.
    await input;
  } else {
    throw Cause.squash(result.cause);
  }
} finally {
  process.off("message", interrupt);
  process.disconnect?.();
}
