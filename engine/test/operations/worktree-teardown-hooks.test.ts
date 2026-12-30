import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { AbsolutePath, type LandofileEvents, planAppIdentity } from "@lando/sdk/schema";
import { AppPlanner, LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { provisionBucketSpecForKey } from "../../src/operations/worktree-provision.ts";
import { refuseWorktreeTeardownHooks } from "../../src/operations/worktree-teardown-hooks.ts";
import { compileEffectiveEvents } from "../../src/planner/effective-events.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";

const step = { cmd: "echo preserved > teardown.log", service: ":host" };

const preflight = async (events: LandofileEvents, applied: boolean, seed?: "unreadable") => {
  const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-hooks-"))));
  try {
    await writeFile(join(root, ".lando.yml"), "name: myapp\n");
    const identity = planAppIdentity({ root });
    const plan = makeExecutableAppPlanFixture({ root, identity });
    const store = makeTestStateStore();
    if (seed === "unreadable") {
      const bucket = await Effect.runPromise(
        store.service.open(provisionBucketSpecForKey(`${identity.ownerKey}.json`)),
      );
      await Effect.runPromise(store.writeRaw(bucket.path, "corrupt"));
    }
    const registry = makeTestRuntimeProviderRegistry({
      resolveAppliedPlan: () => Effect.succeed(applied ? plan : undefined),
    });
    return await Effect.runPromise(
      withAppDiscovery(root, refuseWorktreeTeardownHooks(root)).pipe(
        Effect.provide(store.layer),
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provideService(LandofileService, {
          discover: Effect.succeed(literalTestLandofile({ name: "myapp", events }, root)),
        }),
        Effect.provideService(AppPlanner, {
          plan: ({ document }) =>
            Effect.succeed({ ...plan, events: compileEffectiveEvents({ landofile: document }) }),
        }),
        Effect.result,
      ),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
};

test("unreadable seed evidence cannot clear the hook check for combined Git removal", async () => {
  const result = await preflight({ "pre-stop": [step] }, true, "unreadable");
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "StateStoreError", reason: "decode" } });
});

test.each(["pre-init", "post-init", "pre-destroy", "pre-stop", "post-stop", "post-destroy"] as const)(
  "blocks combined clean removal when an applied app can run %s",
  async (event) => {
    const result = await preflight({ [event]: [step] }, true);
    expect(result._tag === "Failure" && "reason" in result.failure ? result.failure.reason : undefined).toBe(
      "teardown-hooks",
    );
  },
);

test.each([
  {
    label: "an uninitialized app with authored teardown hooks",
    events: { "post-destroy": [step] },
    applied: false,
  },
  { label: "an applied app with only startup hooks", events: { "pre-start": [step] }, applied: true },
  {
    label: "an applied app with a disabled teardown hook",
    events: { "post-destroy": [{ ...step, if: false }] },
    applied: true,
  },
])("allows combined clean removal for $label", async ({ events, applied }) => {
  expect((await preflight(events, applied))._tag).toBe("Success");
});
