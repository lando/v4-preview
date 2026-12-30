// Runs in a disposable tree linked to the reference source and its dependencies.
import "@lando/core/bundled-plugins";
import { statSync } from "node:fs";
import { providerHostInputs } from "@lando/container-runtime/provider-assembly";
import { openLandoRuntime } from "@lando/core";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { AbsolutePath, AppPlan } from "@lando/sdk/schema";
import { BuildOrchestrator, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result, Schema } from "effect";
import { waitForServiceReadiness } from "../../../engine/src/operations/service-readiness.ts";
import { withBuildProvider } from "../../../engine/src/services/build-orchestrator.ts";
import { makeRuntimeProvider as makeDocker } from "../../../plugins/provider-docker/src/index.ts";
import { makeRuntimeProvider as makePodman } from "../../../plugins/provider-lando/src/index.ts";

const [input, socket, dialect, operation = "apply"] = Bun.argv.slice(2);
if (!input || !socket?.startsWith("/") || (dialect !== "docker" && dialect !== "podman")) {
  throw new TypeError("Expected a plan, a disposable Unix socket and a dialect");
}
if (!statSync(socket).isSocket()) throw new TypeError("The recording endpoint must be a Unix socket");
if (!["apply", "restart", "stop", "destroy", "keep-data"].includes(operation)) {
  throw new TypeError("Expected apply, restart, stop, destroy, or keep-data");
}

const plan = Schema.decodeUnknownSync(Schema.toCodecJson(AppPlan))(await Bun.file(input).json());
const result = await Effect.runPromise(
  Effect.result(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* openLandoRuntime({
          bootstrap: "app",
          cwd: plan.root,
          plugins: { policy: "bundled-only" },
        });
        return yield* runtime.run(
          Effect.gen(function* () {
            const { paths, ...host } = yield* providerHostInputs;
            const store = yield* StateStore;
            const access = yield* PrivateFileAccessService;
            const appliedPlanStateDir = AbsolutePath.make(
              paths.pluginStateDir(dialect === "docker" ? "provider-docker" : "provider-lando"),
            );
            const options = {
              ...host,
              userDataRoot: paths.roots.userDataRoot,
              appliedPlanStateDir,
              appliedPlanState: makePluginStateStore(store, appliedPlanStateDir, access),
            };
            const provider = yield* dialect === "docker"
              ? makeDocker({ ...options, dockerHost: socket })
              : makePodman({ ...options, socketPath: socket });
            const target = { app: plan.id };
            if (operation === "stop") return yield* provider.bringDown(target, { containers: "stop" });
            if (operation === "destroy" || operation === "keep-data") {
              return yield* provider.bringDown(target, {
                containers: "remove",
                volumes: operation === "destroy",
              });
            }
            return yield* withBuildProvider(
              Effect.gen(function* () {
                const build = yield* BuildOrchestrator;
                const built = yield* build.build(plan);
                if (operation === "restart") yield* provider.bringDown(target, { containers: "stop" });
                const applied = yield* provider.apply(built.plan, { complete: true, reconcile: false });
                yield* build.buildApp(built.plan);
                yield* waitForServiceReadiness({
                  provider,
                  plan: built.plan,
                  services: Object.values(built.plan.services).map(({ name }) => name),
                });
                return applied;
              }),
              provider,
            );
          }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        );
      }),
    ),
  ),
);
if (Result.isFailure(result)) {
  process.exitCode = 1;
  await Bun.write(Bun.stdout, `${JSON.stringify({ ok: false, error: result.failure })}\n`);
} else {
  await Bun.write(Bun.stdout, `${JSON.stringify({ ok: true, result: result.success })}\n`);
}
