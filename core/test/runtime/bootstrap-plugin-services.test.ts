import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAppEvent } from "@lando/engine/operations/events";
import { FileSyncResolver } from "@lando/engine/plugins/file-sync-resolver";
import { askAboutEventSteps } from "@lando/engine/project-approval/plan-exposure";
import { HostMaintenanceRegistry } from "@lando/engine/runtime/host-maintenance";
import { EventCommandExecutor } from "@lando/engine/services/event-command-executor";
import { ServiceNotReadyError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import { FileSyncEngine, ServiceReadiness, ShellRunner, ToolingEngine } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture } from "@lando/sdk/test";
import { Context, DateTime, Effect, Layer, Option } from "effect";
import { type LandoRuntimeOptions, makeLandoRuntime } from "../../src/runtime/layer.ts";

describe("bootstrap plugin services", () => {
  test("app bootstrap provides planned readiness that rejects an absent service", async () => {
    const failure = await Effect.runPromise(
      Effect.flatMap(ServiceReadiness, (readiness) =>
        readiness.wait({
          provider: TestRuntimeProvider,
          plan: {
            valueModel: 1,
            id: AppId.make("readiness-port"),
            name: "readiness-port",
            slug: "readiness-port",
            root: AbsolutePath.make("/readiness-port"),
            provider: ProviderId.make("test"),
            services: {},
            routes: [],
            stores: [],
            fileSync: [],
            extensions: {},
            metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "readiness-test", runtime: 4 },
          },
          services: [ServiceName.make("absent")],
        }),
      ).pipe(
        Effect.flip,
        Effect.provide(makeLandoRuntime({ bootstrap: "app", plugins: { policy: "bundled-only" } })),
      ),
    );
    expect(failure).toBeInstanceOf(ServiceNotReadyError);
    expect(failure).toMatchObject({ service: "absent", reason: "inspect-failed" });
  });

  test("app bootstrap provides file-sync resolver without an eager engine", async () => {
    // Given: the real app bootstrap layer with bundled plugin descriptors.
    const context = await Effect.runPromise(
      Effect.scoped(Layer.build(makeLandoRuntime({ bootstrap: "app", plugins: { policy: "bundled-only" } }))),
    );

    // When: resolver and engine tags are resolved from the built context.
    const fileSyncResolver = Context.getOption(context, FileSyncResolver);
    const fileSyncEngine = Context.getOption(context, FileSyncEngine);

    // Then: selection is lazy through the resolver; no eager FileSyncEngine layer.
    expect(Option.isSome(fileSyncResolver)).toBe(true);
    expect(Option.isNone(fileSyncEngine)).toBe(true);
    if (Option.isSome(fileSyncResolver)) {
      expect(fileSyncResolver.value.candidates.map(({ id }) => id)).toContain("mutagen");
      const selected = await Effect.runPromise(
        fileSyncResolver.value.select({
          platform: "win32",
          bindMountPerformance: "slow",
          fileSyncTargets: "prepared-volume",
        }),
      );
      expect(selected?.id).toBe("mutagen");
      const native = await Effect.runPromise(
        fileSyncResolver.value.select({
          platform: "linux",
          bindMountPerformance: "native",
        }),
      );
      expect(native).toBeUndefined();
      const passthrough = await Effect.runPromise(
        fileSyncResolver.value.select({
          platform: "linux",
          bindMountPerformance: "slow",
          defaultEngine: "passthrough",
        }),
      );
      expect(passthrough).toBeUndefined();
    }
  });

  test("minimal bootstrap exposes bundled host maintenance to teardown commands", async () => {
    // Given: the real minimal runtime used by apps:poweroff and meta:uninstall.
    const context = await Effect.runPromise(
      Effect.scoped(Layer.build(makeLandoRuntime({ bootstrap: "minimal" }))),
    );

    // When: the optional host-maintenance service is resolved.
    const registry = Context.getOption(context, HostMaintenanceRegistry);

    // Then: minimal-bootstrap commands receive the bundled maintainer registry.
    expect(Option.isSome(registry)).toBe(true);
    if (Option.isSome(registry)) {
      expect(registry.value.maintainers.map((maintainer) => maintainer.id)).toContain(
        "lando-runtime-service",
      );
    }
  });

  test("scratch bootstrap provides the app lifecycle services poweroff runs", async () => {
    // Given: the production scratch tier that apps:poweroff dispatches on.
    const context = await Effect.runPromise(
      Effect.scoped(
        Layer.build(makeLandoRuntime({ bootstrap: "scratch", plugins: { policy: "bundled-only" } })),
      ),
    );

    // When: the tags a stopped user app needs are resolved from the built context.
    // Then: event tooling and canonical command execution are present, as on the app tier.
    expect(Option.isSome(Context.getOption(context, ToolingEngine))).toBe(true);
    expect(Option.isSome(Context.getOption(context, EventCommandExecutor))).toBe(true);
  });

  test("scratch bootstrap asks the embedding host before a project post-stop step", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-event-")));
    const executions: string[] = [];
    const shell = Layer.succeed(ShellRunner, {
      exec: (command) =>
        Effect.sync(() => {
          executions.push(command);
          return { exitCode: 0, stdout: "", stderr: "" };
        }),
      run: () => Effect.die("Unexpected shell execution mode"),
      interactive: () => Effect.die("Unexpected interactive shell"),
      runScript: () => Effect.die("Unexpected script execution"),
    });
    const plan: AppPlan = makeAppPlanFixture({
      id: AppId.make("scratch-event"),
      name: "scratch-event",
      slug: "scratch-event",
      root: AbsolutePath.make(root),
      provider: ProviderId.make("lando"),
      services: {},
      events: {
        "post-stop": [
          {
            step: { cmd: "true", service: ":host", ignoreError: true },
            source: "project",
            sourceIndex: 0,
            status: "active",
          },
        ],
      },
    });

    try {
      const run = (projectHostApproval?: LandoRuntimeOptions["projectHostApproval"], selectedPlan = plan) =>
        askAboutEventSteps(selectedPlan, ["post-stop"]).pipe(
          Effect.andThen(runAppEvent(selectedPlan, "post-stop")),
          Effect.provide(
            makeLandoRuntime({
              bootstrap: "scratch",
              plugins: { policy: "bundled-only", layers: [shell] },
              ...(projectHostApproval === undefined ? {} : { projectHostApproval }),
            }),
          ),
        );
      const refusal = await Effect.runPromise(Effect.flip(run()));
      expect(refusal._tag).toBe("HostApprovalRequiredError");
      expect(executions).toEqual([]);
      // When: the scratch tier runs the same event poweroff runs after a user-app stop.
      await Effect.runPromise(
        run(({ appRoot, items }) => {
          expect(appRoot).toBe(root);
          expect(items[0]).toMatchObject({ kind: "event-command", path: ["events", "post-stop", 0] });
          return true;
        }),
      );
      // Then: the step ran instead of degrading to an unavailable-tooling warning.
      expect(executions).toEqual(["true"]);
      const installationPlan = {
        ...plan,
        events: {
          "post-stop": [
            {
              step: { cmd: "true installation-hook", service: ":host" },
              source: "host",
              sourceIndex: 0,
              status: "active",
            },
          ],
        },
      } satisfies AppPlan;
      await Effect.runPromise(
        run(() => {
          throw new Error("installation-owned events should not ask for project approval");
        }, installationPlan),
      );
      expect(executions).toEqual(["true", "true installation-hook"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
