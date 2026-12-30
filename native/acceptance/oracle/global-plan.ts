import "@lando/core/bundled-plugins";
import { openLandoRuntime } from "@lando/core";
import { loadGlobalPlan } from "@lando/engine/global-app/catalog";
import { AppPlan } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Schema } from "effect";

const [root, purpose = "create"] = process.argv.slice(2);
if (root === undefined || (purpose !== "create" && purpose !== "existing")) throw new Error("usage");
process.chdir(root);
const exit = await Effect.runPromiseExit(
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* openLandoRuntime({ bootstrap: "app", cwd: root, plugins: { policy: "bundled-only" } });
      return yield* runtime.run(loadGlobalPlan({ purpose }));
    }),
  ),
);
if (Exit.isSuccess(exit)) {
  const v = exit.value;
  const out = v.materialized
    ? { ok: true, document: v.landofile.document, plan: Schema.encodeUnknownSync(Schema.toCodecJson(AppPlan))(v.plan) }
    : { ok: true, materialized: false };
  await Bun.write(Bun.stdout, `${JSON.stringify(out, null, 2)}\n`);
} else {
  const failure = exit.cause.reasons.find(Cause.isFailReason)?.error ?? Cause.pretty(exit.cause);
  await Bun.write(Bun.stdout, `${JSON.stringify({ ok: false, error: failure }, null, 2)}\n`);
  process.exitCode = 1;
}
