import { expect, test } from "bun:test";
import type { DestroyAppOptions } from "@lando/sdk/app";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { type ConfirmSpec, InteractionService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { stopAppForTarget } from "../../src/operations/stop.ts";
import {
  advanceProvision,
  provisionBucketSpecForKey,
  readProvision,
} from "../../src/operations/worktree-provision.ts";
import { guardWorktreeCommands } from "../../src/operations/worktree-seed-guard.ts";
import * as ProcessRunner from "../../src/services/process-runner.ts";
import * as ProviderExec from "../../src/services/tooling-engine.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { byTag, harnessCapabilities, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const hooked = withAuthoredProjectEvents(plan, {
  "pre-stop": [{ service: web.name, cmd: "flush" }],
  "pre-destroy": [{ service: web.name, cmd: "backup", ephemeral: true }],
  "post-destroy": [{ lando: "app:info" }],
});
const corrupt = new TextEncoder().encode("incomplete provision frame");
const foreignRoot = AbsolutePath.make(`${plan.root}-other`);

const fixture = async (state: "writing" | "unreadable" | "foreign", applied = hooked) => {
  const target = {
    root: plan.root,
    plan: applied,
    app: { kind: "user" as const, id: plan.id, root: plan.root },
    landofile: literalTestLandofile({ name: plan.name, services: {} }, plan.root),
  };
  const actions: string[] = [];
  const harness = makeHarness({
    plannedApp: applied,
    appliedPlans: [applied],
    providerOverrides: {
      capabilities: { ...harnessCapabilities, ephemeralServiceRun: true },
      runEphemeralService: () => Stream.die("Ran a writer during teardown"),
      execStream: () => Stream.die("Ran a writer during teardown"),
      exec: () => Effect.die("Admitted a writer after teardown"),
    },
    onDestroy: (_, options) => actions.push(options.containers),
  });
  const { stateStore } = harness;
  const registry = RuntimeProviderRegistry.of({
    ...harness.runtimeProviderRegistry,
    select: (selected) =>
      harness.selectProvider(selected).pipe(
        Effect.map((provider) =>
          guardWorktreeCommands(provider, applied, {
            store: stateStore.service,
            registry: harness.runtimeProviderRegistry,
          }),
        ),
      ),
  });
  const bucket = await Effect.runPromise(
    stateStore.service.open(provisionBucketSpecForKey(`${appIdentityKey("owner", plan.root)}.json`)),
  );
  const digest = "a".repeat(64);
  const seed = { appRoot: plan.root, name: plan.name, request: digest, source: digest, target: digest };
  switch (state) {
    case "unreadable":
      await Effect.runPromise(stateStore.writeRaw(bucket.path, corrupt));
      break;
    case "foreign":
      await Effect.runPromise(bucket.set({ ...seed, appRoot: foreignRoot, phase: "writing" }));
      break;
    case "writing":
      await Effect.runPromise(
        advanceProvision(seed, { operation: "stage" }).pipe(
          Effect.andThen(advanceProvision(seed, { operation: "begin" })),
          Effect.provide(stateStore.layer),
        ),
      );
      break;
    default:
      return state satisfies never;
  }
  const teardown = (options: "stop" | DestroyAppOptions) =>
    Effect.gen(function* () {
      return yield* options === "stop" ? stopAppForTarget({}, target) : destroyAppForTarget(options, target);
    }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provide(ProviderExec.layer),
      Effect.provide(ProcessRunner.layer),
      Effect.provide(harness.layer),
    );
  return {
    actions,
    teardown,
    warning: () => {
      const warnings = byTag(harness.events, "message.warn").filter(
        ({ code }) => code === "LANDO_EVENTS_SKIPPED",
      );
      expect(warnings).toHaveLength(1);
      const [warning] = warnings;
      if (!warning?.context?.reason || !warning.remediation) throw new Error("Missing skip diagnostics");
      return { reason: warning.context.reason, remediation: warning.remediation };
    },
    pending: readProvision(plan.root).pipe(Effect.provide(stateStore.layer)),
    raw: stateStore.readRaw(bucket.path),
    write: registry
      .select(applied)
      .pipe(
        Effect.flatMap((provider) =>
          provider.exec({ app: plan.id, service: web.name }, { command: ["flush"] }),
        ),
      ),
  };
};

test.each(["stop", "destroy"] as const)(
  "%s skips authored writers but still tears down an interrupted worktree",
  async (operation) => {
    const app = await fixture("writing");
    const result = await Effect.runPromise(
      app.teardown(operation === "stop" ? "stop" : { volumes: true, yes: true }),
    );
    expect(app.actions).toEqual([operation === "stop" ? "stop" : "remove"]);
    const { reason, remediation } = app.warning();
    expect(result.landofileEvents).toEqual({ status: "skipped", reason });
    expect(remediation).toContain("lando worktree:list");
    const pending = await Effect.runPromise(app.pending);
    if (operation === "stop") expect(pending?.phase).toBe("writing");
    else expect(pending).toBeNull();
  },
);

test.each([true, false])("destroy preserves seed recovery advice (interactive: %s)", async (interactive) => {
  const app = await fixture("writing");
  const prompts: ConfirmSpec[] = [];
  const failure = await Effect.runPromise(
    app.teardown({ volumes: true }).pipe(
      Effect.provideService(InteractionService, {
        id: "test",
        isInteractive: Effect.succeed(interactive),
        prompt: () => Effect.die("unexpected prompt"),
        promptAll: () => Effect.die("unexpected prompt"),
        secret: () => Effect.die("unexpected secret"),
        select: () => Effect.die("unexpected selection"),
        confirm: (spec) =>
          Effect.sync(() => {
            prompts.push(spec);
            return false;
          }),
      }),
      Effect.flip,
    ),
  );
  expect(app.actions).toEqual([]);
  expect((await Effect.runPromise(app.pending))?.phase).toBe("writing");
  const { reason, remediation } = app.warning();
  expect(remediation).toContain("lando worktree:list");
  expect(prompts).toHaveLength(interactive ? 1 : 0);
  if (interactive) {
    expect(prompts[0]?.default).toBe(false);
    expect(prompts[0]?.message).toContain(remediation);
  }
  expect(failure).toMatchObject({ _tag: "LandofileEventsSkippedError", reason, remediation });
});

test.each(["stop", "destroy"] as const)(
  "%s can retain data with unreadable provisioning without admitting writers",
  async (operation) => {
    const app = await fixture("unreadable");
    const refusal = await Effect.runPromise(Effect.flip(app.teardown({ volumes: true })));
    expect(refusal).toMatchObject({ _tag: "StateStoreError", reason: "decode" });
    expect(app.actions).toEqual([]);
    const result = await Effect.runPromise(app.teardown(operation === "stop" ? "stop" : {}));
    expect(app.actions).toEqual([operation === "stop" ? "stop" : "remove"]);
    const { reason, remediation } = app.warning();
    expect(result.landofileEvents).toEqual({ status: "skipped", reason });
    expect(refusal).toMatchObject({ remediation });
    expect(await Effect.runPromise(app.raw)).toEqual(corrupt);
    expect(await Effect.runPromise(Effect.flip(app.write))).toMatchObject({
      _tag: "ProviderUnavailableError",
      operation: "activate-worktree",
    });
  },
);

test.each([
  { label: "volumes", options: { volumes: true }, applied: hooked },
  { label: "cache purge", options: { purgeCaches: true }, applied: hooked },
  { label: "snapshot purge", options: { purgeSnapshots: true }, applied: hooked },
  { label: "volumes without hooks", options: { volumes: true }, applied: plan },
])("unreadable provisioning blocks $label even with yes", async ({ options, applied }) => {
  const app = await fixture("unreadable", applied);
  const failure = await Effect.runPromise(Effect.flip(app.teardown({ ...options, yes: true })));
  expect(app.actions).toEqual([]);
  expect(failure).toMatchObject({
    _tag: "StateStoreError",
    reason: "decode",
    remediation: expect.stringContaining("lando worktree:list"),
  });
  expect(await Effect.runPromise(app.raw)).toEqual(corrupt);
});

test("a seed record for another root cannot authorize data removal", async () => {
  const app = await fixture("foreign");
  const failure = await Effect.runPromise(Effect.flip(app.teardown({ volumes: true, yes: true })));
  expect(app.actions).toEqual([]);
  expect(failure).toMatchObject({ _tag: "StateStoreError", reason: "path" });
  expect((await Effect.runPromise(app.pending))?.appRoot).toBe(foreignRoot);
});
