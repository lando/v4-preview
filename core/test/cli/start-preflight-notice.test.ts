import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { CommandWarnings, makeCommandWarnings } from "@lando/engine/services/command-warnings";
import { LandofileParseError, LandofileValidationError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { AppPlanner, LandofileService, PluginRegistry, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";

import { rebuildSpec } from "../../src/cli/command-specs/app/rebuild";
import { restartSpec } from "../../src/cli/command-specs/app/restart";
import { startSpec } from "../../src/cli/command-specs/app/start";
import { storageResetSpec } from "../../src/cli/command-specs/app/storage/reset";
import { type AppRuntimeServices, makeLandoRuntime } from "../../src/runtime/layer";
import { literalLandofile } from "../_support/value-contracts.ts";

describe("start-like command preflight notices", () => {
  for (const spec of [startSpec, restartSpec, rebuildSpec]) {
    test.each(["text", "json", "yaml"])(`${spec.id} preserves refresh failure in %s mode`, async (format) => {
      // Given: cache refresh fails while loading the app, before any engine mutation.
      const failure = new LandofileParseError({
        message: "Invalid app file",
        filePath: "/app/.lando.yml",
        line: undefined,
        column: undefined,
        remediation: "Correct the YAML syntax in /app/.lando.yml.",
      });
      const warnings = makeCommandWarnings({ failureNotices: format === "text" });
      const runtime = Layer.mergeAll(
        makeLandoRuntime({ bootstrap: "app", telemetry: false }),
        Layer.succeed(LandofileService, LandofileService.of({ discover: Effect.fail(failure) })),
      );
      const command: Effect.Effect<unknown, unknown, AppRuntimeServices> = spec.run({
        flags: { yes: true, format },
      });

      // When: the actual spec runs its refresh preflight with a command warning sink.
      const error = await Effect.runPromise(
        command.pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(runtime), Effect.flip),
      );
      const notices = await Effect.runPromise(warnings.failureNotices);

      // Then: the exact primary failure survives; only human output gets one no-mutation notice.
      expect(error).toBe(failure);
      expect(notices).toHaveLength(format === "text" ? 1 : 0);
      if (format === "text") expect(notices[0]).toContain("No app resources changed.");
    });
  }

  test("declining rebuild does not begin an attempt or record a notice", async () => {
    // Given: confirmation is declined and app discovery must not run.
    const warnings = makeCommandWarnings({ failureNotices: true });
    const runtime = Layer.mergeAll(
      makeLandoRuntime({ bootstrap: "app", telemetry: false }),
      Layer.succeed(ConfirmationPrompt, { canPresent: true, confirm: () => Effect.succeed("declined") }),
      Layer.succeed(LandofileService, { discover: Effect.die("Unexpected app discovery") }),
    );

    // When: rebuild is invoked without --yes.
    const result = await Effect.runPromise(
      rebuildSpec
        .run({ flags: {} })
        .pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(runtime), Effect.result),
    );

    // Then: confirmation, not start, fails and no incomplete-start notice is recorded.
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandConfirmationError", reason: "declined" },
    });
    expect(await Effect.runPromise(warnings.failureNotices)).toEqual([]);
  });
  for (const [spec, flags] of [
    [startSpec, {}],
    [restartSpec, {}],
    [rebuildSpec, { yes: true }],
    [storageResetSpec, { yes: true, service: ["web"] }],
  ] as const) {
    test(`${spec.id} plans with the provider's live capabilities, not its offline declaration`, async () => {
      // Given: the app's provider declares offline a refusal that the live provider lifts.
      const root = await realpath(await mkdtemp(join(tmpdir(), "lando-start-capabilities-")));
      const appProvider = ProviderId.make("app-engine");
      const declared = { ...TestRuntimeProvider.capabilities, serviceHealth: "none" as const };
      const live = { ...TestRuntimeProvider.capabilities, serviceHealth: "native" as const };
      const planned: unknown[] = [];
      const stop = new LandofileValidationError({
        message: "Stop after planning.",
        file: join(root, ".lando.yml"),
        issues: [],
        remediation: "None.",
      });
      const runtime = Layer.mergeAll(
        makeLandoRuntime({ bootstrap: "app", telemetry: false }),
        Layer.succeed(
          LandofileService,
          LandofileService.of({
            discover: Effect.succeed(
              literalLandofile({ name: "start-capabilities", provider: appProvider, services: {} }, root),
            ),
          }),
        ),
        Layer.succeed(
          PluginRegistry,
          PluginRegistry.of({
            list: Effect.succeed([]),
            declaredProviderCapabilities: () => declared,
            load: () => Effect.die("plugin load must not run"),
            loadServiceType: () => Effect.die("service type load must not run"),
            loadServiceFeature: () => Effect.die("service feature load must not run"),
            loadAppFeature: () => Effect.die("app feature load must not run"),
          }),
        ),
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            capabilities: Effect.die("the host provider's live capabilities must not be read"),
            select: (target) =>
              target === appProvider
                ? Effect.succeed({ ...TestRuntimeProvider, id: appProvider, capabilities: live })
                : Effect.die(`unexpected provider ${String(target)}`),
          }),
        ),
        Layer.succeed(
          AppPlanner,
          AppPlanner.of({
            plan: (_landofile, offered) => {
              planned.push(offered);
              return Effect.fail(stop);
            },
          }),
        ),
      );
      const command: Effect.Effect<unknown, unknown, AppRuntimeServices> = spec.run({ flags });

      try {
        // When: the command runs its refresh preflight.
        const error = await Effect.runPromise(command.pipe(Effect.provide(runtime), Effect.flip));

        // Then: planning saw only the live capabilities of the provider the Landofile names.
        expect(error).toBe(stop);
        expect(planned).toEqual([live]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
