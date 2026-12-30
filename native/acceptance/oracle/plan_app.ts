// The reference's resolved Landofile document and AppPlan for one project, without an engine.
import "@lando/core/bundled-plugins";
import { openLandoRuntime } from "@lando/core";
import { resolveDesiredAppTarget } from "@lando/engine/landofile/app-resolution";
import { AppPlan } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Schema } from "effect";

const PURPOSES = ["create", "existing"] as const;
const CAPABILITIES = ["declared-first", "live"] as const;
export const OPTIONS = "[create|existing] [declared-first|live]";

const encodePlan = Schema.encodeUnknownSync(Schema.toCodecJson(AppPlan));

/** Splits `[create|existing] [declared-first|live]` from the other arguments. */
export const planOptions = (args: ReadonlyArray<string>) => {
  const purpose = PURPOSES.find((value) => args.includes(value)) ?? "create";
  const capabilities = CAPABILITIES.find((value) => args.includes(value)) ?? "declared-first";
  const known: ReadonlyArray<string> = [...PURPOSES, ...CAPABILITIES];
  return { options: { purpose, capabilities }, rest: args.filter((value) => !known.includes(value)) };
};

/** The JSON text for one project, and whether the reference planned it. */
export const planApp = async (root: string, options: ReturnType<typeof planOptions>["options"]) => {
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
        return yield* runtime.run(resolveDesiredAppTarget(options.capabilities, options.purpose));
      }),
    ),
  );
  const ok = Exit.isSuccess(exit);
  const answer = ok
    ? { ok, document: exit.value.landofile.document, plan: encodePlan(exit.value.plan) }
    : { ok, error: exit.cause.reasons.find(Cause.isFailReason)?.error ?? Cause.pretty(exit.cause) };
  return { ok, text: `${JSON.stringify(answer, null, 2)}\n` };
};
