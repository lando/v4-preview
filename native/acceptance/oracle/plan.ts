// Provider-free oracle: prints the reference's resolved Landofile document and AppPlan for a project.
// Run from a bootstrapped checkout: bun native/acceptance/oracle/plan.ts APP_DIR [create|existing]
import "@lando/core/bundled-plugins";
import { openLandoRuntime } from "@lando/core";
import { resolveDesiredAppTarget } from "@lando/engine/landofile/app-resolution";
import { AppPlan } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Schema } from "effect";

const [root, purpose = "create"] = process.argv.slice(2);
if (root === undefined || (purpose !== "create" && purpose !== "existing"))
  throw new Error("usage: plan.ts APP_DIR [create|existing]");

process.chdir(root);
const exit = await Effect.runPromiseExit(
  Effect.scoped(
    Effect.gen(function* () {
      // Approval gates what a plan may do on this computer, not what the plan is.
      const runtime = yield* openLandoRuntime({
        bootstrap: "app",
        cwd: root,
        plugins: { policy: "bundled-only" },
        projectHostApproval: () => true,
      });
      return yield* runtime.run(resolveDesiredAppTarget("declared-first", purpose));
    }),
  ),
);
if (Exit.isSuccess(exit)) {
  const { plan, landofile } = exit.value;
  const encoded = Schema.encodeUnknownSync(Schema.toCodecJson(AppPlan))(plan);
  await Bun.write(
    Bun.stdout,
    `${JSON.stringify({ ok: true, document: landofile.document, plan: encoded }, null, 2)}\n`,
  );
} else {
  const failure = exit.cause.reasons.find(Cause.isFailReason)?.error ?? Cause.pretty(exit.cause);
  await Bun.write(Bun.stdout, `${JSON.stringify({ ok: false, error: failure }, null, 2)}\n`);
  process.exitCode = 1;
}
