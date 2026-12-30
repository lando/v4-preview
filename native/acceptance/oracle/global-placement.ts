import "@lando/core/bundled-plugins";
import { openLandoRuntime } from "@lando/core";
import { globalCreateProviderId, globalObserveProviderId } from "@lando/engine/global-app/placement";
import { Cause, Effect, Exit } from "effect";

const [root, query = "observe"] = process.argv.slice(2);
if (root === undefined || (query !== "create" && query !== "observe")) throw new Error("usage");
process.chdir(root);
const exit = await Effect.runPromiseExit(
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* openLandoRuntime({ bootstrap: "app", cwd: root, plugins: { policy: "bundled-only" } });
      return yield* runtime.run(query === "create" ? globalCreateProviderId() : globalObserveProviderId);
    }),
  ),
);
if (Exit.isSuccess(exit)) {
  await Bun.write(Bun.stdout, `${JSON.stringify({ ok: true, providerId: exit.value })}\n`);
} else {
  const failure = exit.cause.reasons.find(Cause.isFailReason)?.error ?? Cause.pretty(exit.cause);
  await Bun.write(Bun.stdout, `${JSON.stringify({ ok: false, error: failure }, null, 2)}\n`);
  process.exitCode = 1;
}
