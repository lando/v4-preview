// Loader-only oracle: prints the reference's resolved Landofile document without planning.
// Run from a bootstrapped checkout: bun native/acceptance/oracle/load.ts APP_DIR
import "@lando/core/bundled-plugins";
import { openLandoRuntime } from "@lando/core";
import { loadUserLandofile } from "@lando/engine/landofile/app-resolution";
import { LandofileService } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";

const root = process.argv[2];
if (root === undefined) throw new Error("usage: load.ts APP_DIR");

process.chdir(root);
const exit = await Effect.runPromiseExit(
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* openLandoRuntime({
        bootstrap: "app",
        cwd: root,
        plugins: { policy: "bundled-only" },
      });
      return yield* runtime.run(
        Effect.gen(function* () {
          return yield* loadUserLandofile(yield* LandofileService);
        }),
      );
    }),
  ),
);
if (Exit.isSuccess(exit)) {
  const loaded = exit.value;
  await Bun.write(
    Bun.stdout,
    `${JSON.stringify(
      {
        ok: true,
        document: loaded.document,
        pendingSites: loaded.pendingSites.map((site) => ({
          path: site.path,
          source: site.source,
        })),
      },
      null,
      2,
    )}\n`,
  );
} else {
  const failure = exit.cause.reasons.find(Cause.isFailReason)?.error ?? Cause.pretty(exit.cause);
  await Bun.write(Bun.stdout, `${JSON.stringify({ ok: false, error: failure }, null, 2)}\n`);
  process.exitCode = 1;
}
