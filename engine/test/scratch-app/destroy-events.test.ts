import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { access, lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APPLIED_STATE_VERSION } from "@lando/container-runtime/applied-state";
import { makeLandoPaths, privateMountsContainerDir, privateMountsOwnerDir } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  AppPlan,
  ServiceName,
  appIdentityKey,
  planAppIdentity,
} from "@lando/sdk/schema";
import { ScratchAppService, StateStore } from "@lando/sdk/services";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import { SCRATCH_DESIRED_PLAN_VERSION, openScratchPlan } from "../../src/scratch-app/plan.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { BuildOwner, openAppBuildResults, recordBuildResult } from "../../src/services/build-results.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { runDestroy, seedScratchPlan, withDestroyFixture } from "./destroy-fixture.ts";

const bracket = [
  "pre-scratch-destroy",
  "pre-scratch-stop",
  "pre-stop",
  "post-stop",
  "post-scratch-stop",
  "pre-destroy",
  "post-destroy",
  "post-scratch-destroy",
];

test("explicit scratch destroy nests standard events and removes its snapshots before cleanup", async () => {
  // Given a registered scratch plan with its own snapshots.
  await withDestroyFixture({}, async (f) => {
    // When explicit destroy completes.
    await runDestroy(f);
    // Then the full lifecycle and cleanup order is observable.
    expect(f.calls.filter((tag) => bracket.includes(tag))).toEqual(bracket);
    expect(f.calls.indexOf("pre-stop")).toBeLessThan(f.calls.indexOf("stop"));
    expect(f.calls.indexOf("stop")).toBeLessThan(f.calls.indexOf("post-stop"));
    expect(f.calls.indexOf("pre-destroy")).toBeLessThan(f.calls.indexOf("snapshot:remove"));
    expect(f.calls.indexOf("destroy:true")).toBeLessThan(f.calls.indexOf("post-destroy"));
    expect(f.events.find((event) => event._tag === "post-destroy")).toMatchObject({
      evidence: "applied",
      outcome: "destroyed",
    });
    expect(f.events.find((event) => event._tag === "task.tree.complete")).toMatchObject({
      parentId: `destroy-${f.id}`,
      summary: `${f.id} destroyed`,
    });
    expect(f.calls.indexOf("post-destroy")).toBeLessThan(f.calls.indexOf("registry"));
    expect(f.calls.at(-1)).toBe("post-scratch-destroy");
    expect(f.removed).toEqual([`${f.id}-snapshot`]);
    expect(f.entries.size).toBe(0);
    await expect(access(f.instanceRoot)).rejects.toThrow();
    for (const event of f.events.filter((event) => bracket.includes(event._tag)))
      expect(event).toMatchObject({ app: { kind: "scratch" } });
    expect(f.events.at(-1)).toMatchObject({
      reason: "explicit",
      retainedArtifacts: { volumes: false, snapshots: "none" },
    });
  });
});

test("explicit scratch destroy closes an unchanged tree when it removes nothing", async () => {
  // Given a registered scratch whose plan is unknown and no provider resources exist.
  await withDestroyFixture({ skipDesiredPlan: true }, async (f) => {
    // When explicit destroy completes without removing anything.
    await runDestroy(f);
    // Then the result event and the progress tree both say unchanged.
    expect(f.events.find((event) => event._tag === "post-destroy")).toMatchObject({
      outcome: "unchanged",
    });
    expect(f.events.find((event) => event._tag === "task.tree.complete")).toMatchObject({
      parentId: `destroy-${f.id}`,
      summary: `${f.id} unchanged`,
    });
  });
});

test("a build-result index failure names the scratch owner and never prescribes deleting a path", async () => {
  // Given a scratch destroy whose build-result index cannot be opened or locked
  await withDestroyFixture({ buildResultIndexFail: true }, async (f) => {
    // When the destroy completes anyway
    await runDestroy(f);
    // Then the cleanup failure is one warning about the owner, not about a path a user should delete
    const warnings = f.events.filter(
      (event) => event._tag === "message.warn" && event.code === "LANDO_BUILD_OUTPUT_CLEANUP_FAILED",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      context: { provider: "lando", owner: f.id, phase: "composite" },
    });
    expect(warnings[0]?.context).not.toHaveProperty("path");
    // Teardown removed the registry entry, so re-running destroy cannot work; a retry of the next
    // build or sweep does.
    expect(warnings[0]?.remediation).toBe("Fix the reported error; the next build or sweep retries cleanup.");
    expect(warnings[0]?.remediation).not.toContain("Delete");
    // And the destroy itself is unchanged
    expect(f.events.find((event) => event._tag === "post-destroy")).toMatchObject({
      outcome: "destroyed",
    });
    expect(f.calls.at(-1)).toBe("post-scratch-destroy");
  });
});

test("scratch destroy clears app output and releases only its own built image", async () => {
  await withDestroyFixture({}, async (f) => {
    const dataRoot = process.env.LANDO_USER_DATA_ROOT ?? "";
    const appDir = join(dataRoot, "builds", "scratch", f.id);
    const transcript = join(appDir, "app", "web", "install.log");
    await mkdir(join(appDir, "app", "web"), { recursive: true });
    await writeFile(transcript, "output\n");
    const artifacts = await Effect.runPromise(openArtifactBuildResults(f.stateStore));
    for (const owner of [f.id, "scratch-sibling"])
      await Effect.runPromise(
        recordArtifactBuildResult(artifacts, {
          owner,
          providerId: "lando",
          phase: "artifact",
          service: ServiceName.make("web"),
          buildKey: "image",
          artifactRef: "shared-image",
          artifactOrigin: "build",
          outcome: "complete",
          durationMs: 1,
          transcriptPath: AbsolutePath.make(transcript),
        }),
      );
    const bucket = await Effect.runPromise(
      openAppBuildResults(f.stateStore, BuildOwner.scratch(AppId.make(f.id))),
    );
    await Effect.runPromise(
      recordBuildResult(bucket, {
        buildKey: "app-key",
        service: ServiceName.make("web"),
        phase: "app",
        step: "web:app:install",
        outcome: "complete",
        exitCode: 0,
        durationMs: 1,
        transcriptPath: AbsolutePath.make(transcript),
      }),
    );

    // When explicit destroy completes.
    await runDestroy(f);

    await expect(lstat(appDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(transcript)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await Effect.runPromise(bucket.exists)).toBe(false);
    const results = (await Effect.runPromise(artifacts.get))?.results;
    expect(results?.find((entry) => entry.owner === f.id)?.releasedAt).toBeDefined();
    expect(results?.find((entry) => entry.owner === "scratch-sibling")?.releasedAt).toBeUndefined();
    expect(results?.map((entry) => entry.owner)).toEqual(["scratch-sibling", f.id]);
  });
});

test("poweroff reaps an unregistered scratch through the standard bracket", async () => {
  // Given a directory orphan without a usable plan.
  await withDestroyFixture({ orphan: true }, async (f) => {
    // When poweroff asks the scratch service to reap the discovered id.
    await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.destroy(f.id, { reason: "poweroff" })).pipe(
        Effect.provide(f.layer),
      ),
    );
    // Then the orphan uses the same lifecycle and retains snapshots with unknown ownership.
    expect(f.calls.filter((tag) => bracket.includes(tag))).toEqual(bracket);
    expect(f.events.at(-1)).toMatchObject({
      reason: "poweroff",
      retainedArtifacts: { snapshots: "unknown-owner" },
    });
  });
});

test("keep-volumes retains both volumes and snapshots", async () => {
  // Given a registered scratch with snapshots.
  await withDestroyFixture({}, async (f) => {
    // When destroy retains volumes.
    await runDestroy(f, true);
    // Then neither snapshots nor volumes are removed.
    expect(f.removed).toEqual([]);
    expect(f.calls).not.toContain("snapshots:list");
    expect(f.calls).toContain("destroy:false");
    expect(f.events.at(-1)).toMatchObject({ retainedArtifacts: { volumes: true, snapshots: "kept" } });
  });
});

test("cwd scratch destroy preserves user snapshots sharing the same owner", async () => {
  // Given user and scratch snapshots under the source app's owner key.
  await withDestroyFixture({ cwd: true }, async (f) => {
    // When the cwd fork is destroyed.
    await runDestroy(f);
    // Then only the scratch app id's snapshot is selected.
    expect(f.removed).toEqual([`${f.id}-snapshot`]);
    expect(f.removed).not.toContain("user-app-snapshot");
  });
});

test.each(["provider", "route"] as const)(
  "scratch %s failure retains registry state and suppresses completion",
  async (failure) => {
    // Given a provider failure during destroy.
    await withDestroyFixture({ fail: failure === "provider", routeFail: failure === "route" }, async (f) => {
      // When teardown fails after stopping the scratch.
      await expect(runDestroy(f)).rejects.toThrow();
      // Then the entry is retryable and no completion event lies about cleanup.
      expect(f.entries.get(f.id)).toMatchObject({
        ...f.entry,
        status: "destroyed-pending-cleanup",
        updatedAt: expect.any(String),
      });
      expect(f.calls).toContain("pre-scratch-destroy");
      expect(f.calls).not.toContain("post-scratch-destroy");
      expect(f.calls).not.toContain("registry");
      const visible = await Effect.runPromise(
        Effect.gen(function* () {
          const scratch = yield* ScratchAppService;
          return { list: yield* scratch.list(), info: yield* scratch.info(f.id) };
        }).pipe(Effect.provide(f.layer)),
      );
      expect(visible.list.map((entry) => entry.id)).toContain(f.id);
      expect(visible.info).toMatchObject({ id: f.id, status: "orphan" });
    });
  },
);

test("a destroy that fails after its provider phase keeps the applied receipt for the retry", async () => {
  // Given a scratch known only by its applied receipt, whose first route withdrawal fails.
  await withDestroyFixture({ skipDesiredPlan: true, appliedPlan: true, routeFail: "once" }, async (f) => {
    // When destroy fails partway and is retried.
    await expect(runDestroy(f)).rejects.toThrow();
    const receiptAfterFailure = f.receipt();
    await runDestroy(f);
    // Then the receipt outlives the failure, so the retry still tears down the recovered plan.
    expect(receiptAfterFailure).toMatchObject({ id: f.id });
    expect(f.calls.filter((call) => call === "destroy:true")).toHaveLength(2);
    expect(f.calls.filter((call) => call === "forget")).toHaveLength(1);
    expect(f.calls.lastIndexOf("routes")).toBeLessThan(f.calls.indexOf("forget"));
    expect(f.receipt()).toBeUndefined();
    expect(f.entries.size).toBe(0);
  });
});

test("a failed route withdrawal leaves the ownership record a retry finds the scratch by", async () => {
  // Given a scratch known only by its ownership record, whose first route withdrawal fails.
  await withDestroyFixture({ ownershipOnly: true, routeFail: "once" }, async (f) => {
    const prune = () =>
      Effect.runPromise(
        Effect.flatMap(ScratchAppService, (s) => s.gc({ prune: true })).pipe(Effect.provide(f.layer)),
      );
    // When GC fails partway and runs again.
    const failed = await prune();
    const retried = await prune();
    // Then the second run still finds the scratch and withdraws its routes.
    expect(failed.errors.join()).toContain(f.id);
    expect(failed.reaped).toEqual([]);
    expect(retried).toMatchObject({ errors: [], reaped: [f.id] });
  });
});

test("pending-cleanup write failure preserves the original provider failure", async () => {
  // Given a provider teardown failure and an unavailable registry writer.
  await withDestroyFixture({ fail: true, registryFail: true }, async (f) => {
    // When explicit destroy attempts best-effort pending cleanup persistence.
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.destroy(f.id)).pipe(Effect.result, Effect.provide(f.layer)),
    );
    // Then persistence is attempted without replacing the original error or completing the bracket.
    expect(f.calls).toContain("registry:upsert");
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { cause: { _tag: "ProviderUnavailableError" } },
    });
    expect(f.calls).not.toContain("post-scratch-destroy");
  });
});

test("a failed post-scratch-destroy event cannot bring back the removed entry", async () => {
  // Given a destroy whose resources and registry entry are removed before the closing event fails.
  await withDestroyFixture({ postScratchDestroyFail: true }, async (f) => {
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.destroy(f.id)).pipe(Effect.result, Effect.provide(f.layer)),
    );
    // Then the failure surfaces but no pending-cleanup entry is written for resources that are gone.
    expect(result._tag).toBe("Failure");
    expect(f.calls).not.toContain("registry:upsert");
    expect(f.entries.size).toBe(0);
  });
});

test("a mismatched cached plan cannot delete another app's snapshots", async () => {
  // Given a scratch cache containing a different app id under the same owner.
  await withDestroyFixture({ cwd: true }, async (f) => {
    await seedScratchPlan(f.instanceRoot, { ...f.plan, id: AppId.make("user-app") });
    // When destroy reads that cache.
    await expect(runDestroy(f)).rejects.toThrow();
    // Then validation fails before events or destructive work.
    expect(f.calls).toEqual([]);
    expect(f.removed).toEqual([]);
    expect(f.entries.get(f.id)).toEqual(f.entry);
  });
});

test("explicit scratch destroy carries a historical cached plan without retired networks on both bracket events", async () => {
  // Given a registered scratch whose cached wire plan still has the retired field.
  await withDestroyFixture({}, async (f) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const bucket = yield* makeStateStore({ privateFileAccess: ownerOnlyFileAccess }).open({
          root: { path: AbsolutePath.make(f.instanceRoot) },
          key: "plan.bin",
          schema: Schema.Unknown,
          version: SCRATCH_DESIRED_PLAN_VERSION,
          codec: "binary",
          mode: 0o600,
        });
        yield* bucket.set({
          ...Schema.encodeSync(AppPlan)(f.plan),
          networks: [{ name: `lando-${f.plan.slug}`, shared: false, driver: "bridge" }],
        });
      }),
    );
    // When explicit destroy completes.
    await runDestroy(f);
    // Then both boundary payloads carry that plan without retired network fields.
    for (const _tag of ["pre-scratch-destroy", "post-scratch-destroy"]) {
      expect(f.events.find((event) => event._tag === _tag)).toMatchObject({ plan: f.plan });
      expect(f.events.find((event) => event._tag === _tag)).not.toHaveProperty("plan.networks");
    }
  });
});

test("explicit scratch destroy and scratch gc remove the scratch app's private mounts", async () => {
  await withDestroyFixture({}, async (f) => {
    const userDataRoot = makeLandoPaths().roots.userDataRoot;
    const ownerKey = planAppIdentity(f.plan).ownerKey;
    const copy = join(privateMountsContainerDir(userDataRoot, ownerKey, "lando", "web"), "copy-a");
    await Bun.write(copy, "scratch-secret");
    await runDestroy(f);
    expect(existsSync(privateMountsOwnerDir(userDataRoot, ownerKey))).toBe(false);
  });

  await withDestroyFixture({}, async (f) => {
    const userDataRoot = makeLandoPaths().roots.userDataRoot;
    const ownerKey = planAppIdentity(f.plan).ownerKey;
    const copy = join(privateMountsContainerDir(userDataRoot, ownerKey, "lando", "web"), "copy-b");
    await Bun.write(copy, "gc-scratch-secret");
    await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.gc({ prune: true })).pipe(Effect.provide(f.layer)),
    );
    expect(existsSync(privateMountsOwnerDir(userDataRoot, ownerKey))).toBe(false);
  });
});

test.each([false, true])("GC retries failed destroy despite a live owner, detached=%s", async (detached) => {
  // Given a failed explicit destroy whose owner is still alive.
  const options = { fail: true };
  await withDestroyFixture(options, async (f) => {
    f.entries.set(f.id, { ...f.entry, detached, ownerPid: process.pid });
    await expect(runDestroy(f)).rejects.toThrow();
    options.fail = false;
    // When prune retries after the provider recovers.
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.gc({ prune: true })).pipe(Effect.provide(f.layer)),
    );
    // Then pending cleanup is reaped regardless of lifetime policy.
    expect(result).toMatchObject({ reaped: [f.id], errors: [] });
    expect(f.events.at(-1)).toMatchObject({ _tag: "post-scratch-gc", reason: "gc" });
    expect(f.entries.size).toBe(0);
  });
});

test("explicit destroy fails and keeps the scratch when a volume was replaced", async () => {
  await withDestroyFixture({ changedVolume: true }, async (f) => {
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (scratch) => scratch.destroy(f.id)).pipe(
        Effect.result,
        Effect.provide(f.layer),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ScratchAppError",
        operation: "destroy",
        scratchId: f.id,
      },
    });
    if (result._tag !== "Failure") return;
    expect(result.failure.message).toContain(f.id);
    expect(result.failure.message).toContain("data");
    expect(result.failure.message).toMatch(/kept|retained/i);
    expect(result.failure.remediation).toMatch(/inspect/i);
    expect(result.failure.remediation).toContain(`lando scratch:destroy ${f.id}`);
    expect(f.entries.has(f.id)).toBe(true);
    await access(f.instanceRoot);
  });
});

test.each(["plan", "orphan", "inventory"] as const)(
  "GC keeps a scratch candidate when a volume was replaced (%s)",
  async (mode) => {
    await withDestroyFixture(
      {
        changedVolume: true,
        orphan: mode === "orphan",
        ownershipOnly: mode === "inventory",
      },
      async (f) => {
        const gc = (prune: boolean) =>
          Effect.runPromise(
            Effect.flatMap(ScratchAppService, (s) => s.gc({ prune })).pipe(Effect.provide(f.layer)),
          );
        const pruned = await gc(true);
        expect(pruned.reaped).toEqual([]);
        expect(pruned.errors).toEqual([]);
        expect(pruned.skipped).toEqual([
          { appId: f.id, kind: "volume", resource: "data", reason: "volume changed after enumeration" },
        ]);
        const after = await gc(false);
        expect(after.candidates).toContain(f.id);
        if (mode === "plan") {
          expect(f.entries.has(f.id)).toBe(true);
          await access(f.instanceRoot);
        }
        if (mode === "inventory") {
          expect(f.ownership().some((group) => group.appIds.includes(f.id))).toBe(true);
          expect(f.calls).not.toContain(`cleanup:${f.id}:releaseCaches=true`);
        }
      },
    );
  },
);

test("scratch GC inspection reports candidates without publishing a reap", async () => {
  await withDestroyFixture({ orphan: true }, async (f) => {
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.gc()).pipe(Effect.provide(f.layer)),
    );
    expect(result).toMatchObject({ candidates: [f.id], reaped: [], errors: [] });
    expect(f.events).toEqual([]);
    await access(f.instanceRoot);
  });
});

test.each([false, true])("GC brackets scratch reaps without a task tree, orphan=%s", async (orphan) => {
  // Given a dead registered owner or a directory-only orphan.
  await withDestroyFixture({ orphan }, async (f) => {
    // When GC prunes it.
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.gc({ prune: true })).pipe(Effect.provide(f.layer)),
    );
    // Then GC nests the same lifecycle, without foreground progress.
    expect(result.reaped).toEqual([f.id]);
    expect(f.calls.filter((tag) => bracket.includes(tag))).toEqual(bracket);
    const gcBracket = ["pre-scratch-gc", ...bracket, "post-scratch-gc"];
    expect(f.calls.filter((tag) => gcBracket.includes(tag))).toEqual(gcBracket);
    expect(f.calls.some((tag) => tag.startsWith("task."))).toBe(false);
    expect(f.events.at(-1)).toMatchObject({
      reason: "gc",
      retainedArtifacts: { snapshots: orphan ? "unknown-owner" : "none" },
    });
    expect(f.removed).toEqual(orphan ? [] : [`${f.id}-snapshot`]);
  });
});

test.each([2, 3, 4])("v%d desired state misses without quarantine", async (version) => {
  await withDestroyFixture({ desiredPlanVersion: version }, async (f) => {
    const bucket = await Effect.runPromise(
      openScratchPlan(AbsolutePath.make(join(f.instanceRoot, "plan.bin"))).pipe(
        Effect.provideService(StateStore, f.stateStore),
      ),
    );
    expect(await Effect.runPromise(bucket.get)).toBeNull();
    expect(await Effect.runPromise(bucket.exists)).toBe(true);
  });
});

test.each([1, 2])(
  "destroy recovers the applied plan when the desired cache misses a v%d frame",
  async (desiredPlanVersion) => {
    await withDestroyFixture({ desiredPlanVersion, appliedPlan: true }, async (f) => {
      const applied = f.receipt();
      // When explicit destroy completes.
      await runDestroy(f);
      // Then teardown owns the applied plan: snapshots go and events carry it.
      expect(f.removed).toEqual([`${f.id}-snapshot`]);
      expect(f.calls).toContain("destroy:true");
      for (const _tag of ["pre-scratch-destroy", "post-scratch-destroy"])
        expect(f.events.find((event) => event._tag === _tag)).toMatchObject({ plan: applied });
      expect(f.events.find((event) => event._tag === "post-destroy")).toMatchObject({
        evidence: "applied",
        outcome: "destroyed",
      });
      expect(f.events.at(-1)).toMatchObject({
        retainedArtifacts: { volumes: false, snapshots: "none" },
      });
    });
  },
);

test("GC recovers the applied plan when the desired cache misses a v4 frame", async () => {
  // The old cache and the provider's applied receipt describe different plans.
  await withDestroyFixture({ skipDesiredPlan: true, appliedPlan: true }, async (f) => {
    const applied = f.receipt();
    await seedScratchPlan(f.instanceRoot, { ...f.plan, name: "superseded-scratch" }, 4);
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (s) => s.gc({ prune: true })).pipe(Effect.provide(f.layer)),
    );
    expect(result).toMatchObject({ reaped: [f.id], errors: [] });
    expect(f.removed).toEqual([`${f.id}-snapshot`]);
    expect(f.events.at(-1)).toMatchObject({
      reason: "gc",
      plan: applied,
      retainedArtifacts: { snapshots: "none" },
    });
  });
});

test("GC reaps a scratch whose only trace is its provider ownership inventory", async () => {
  // Given an inventory under a scratch's managed root that no registry entry, workspace, or plan
  // knows, beside a source app inventory that recorded a scratch before scratches had their own root.
  await withDestroyFixture({ ownershipOnly: true }, async (f) => {
    const gc = (prune: boolean) =>
      Effect.runPromise(
        Effect.flatMap(ScratchAppService, (s) => s.gc({ prune })).pipe(Effect.provide(f.layer)),
      );
    // When GC prunes, then looks again.
    const pruned = await gc(true);
    const after = await gc(false);
    // Then only the managed root's scratch is a candidate, its reap releases the inventory, and
    // nothing is left to find.
    expect(pruned).toMatchObject({ candidates: [f.id], reaped: [f.id], errors: [] });
    expect(f.calls).toContain(`cleanup:${f.id}:releaseCaches=true`);
    expect(f.events.find((event) => event._tag === "post-destroy")).toMatchObject({ evidence: "inventory" });
    expect(after.candidates).toEqual([]);
  });
});

test.each(["app", "provider"] as const)(
  "scratch destroy preserves the workspace and registry when the offline %s receipt is newer",
  async (scope) => {
    await withDestroyFixture({ skipDesiredPlan: true, offlineNewerReceipt: scope }, async (f) => {
      await expect(runDestroy(f)).rejects.toMatchObject({
        _tag: "ScratchAppError",
        cause: { _tag: "AppliedStateVersionError", storedVersion: 11 },
      });
      await access(f.instanceRoot);
      expect(f.entries.has(f.id)).toBe(true);
      expect(f.events.map((event) => event._tag)).not.toContain("pre-scratch-destroy");
    });
  },
);

const unreadableBareReceipts = [
  ["damaged", "{ truncated", "ProviderUnavailableError"],
  ["damaged older", JSON.stringify({ version: 25, data: {} }), "ProviderUnavailableError"],
  ["newer", JSON.stringify({ version: APPLIED_STATE_VERSION + 1, data: {} }), "AppliedStateVersionError"],
] as const;
const cachedPlans = [
  ["a cached plan", false],
  ["no cached plan", true],
] as const;

describe.each(cachedPlans)("a scratch app with %s", (_plan, skipDesiredPlan) => {
  test.each(unreadableBareReceipts)(
    "is kept by destroy and gc while only a %s receipt sits under its bare id",
    async (_label, bareReceipt, tag) => {
      await withDestroyFixture({ bareReceipt, skipDesiredPlan }, async (f) => {
        await expect(runDestroy(f)).rejects.toMatchObject({ _tag: "ScratchAppError", cause: { _tag: tag } });
        const pruned = await Effect.runPromise(
          Effect.flatMap(ScratchAppService, (s) => s.gc({ prune: true })).pipe(Effect.provide(f.layer)),
        );
        expect(pruned).toMatchObject({ reaped: [], errors: [expect.stringContaining(f.id)] });
        await access(f.instanceRoot);
        expect(f.entries.has(f.id)).toBe(true);
        expect(await Bun.file(f.bareReceiptPath).text()).toBe(bareReceipt);
        expect(f.events.map((event) => event._tag)).not.toContain("pre-scratch-destroy");
      });
    },
  );

  test.each(["destroy", "gc"] as const)(
    "with its own receipt ignores an unreadable bare file on %s",
    async (via) => {
      for (const [, bareReceipt] of unreadableBareReceipts) {
        await withDestroyFixture({ bareReceipt, ownReceipt: true, skipDesiredPlan }, async (f) => {
          if (via === "destroy") await runDestroy(f);
          else
            expect(
              await Effect.runPromise(
                Effect.flatMap(ScratchAppService, (s) => s.gc({ prune: true })).pipe(Effect.provide(f.layer)),
              ),
            ).toMatchObject({ reaped: [f.id], errors: [] });
          expect(f.entries.size).toBe(0);
          expect(await Bun.file(f.ownReceiptPath).exists()).toBe(false);
          expect(await Bun.file(f.bareReceiptPath).text()).toBe(bareReceipt);
        });
      }
    },
  );

  test("is not held by a damaged receipt only a user app of that name can own", async () => {
    const bareReceipt = JSON.stringify({ version: APPLIED_STATE_VERSION, data: {} });
    await withDestroyFixture({ bareReceipt, skipDesiredPlan }, async (f) => {
      await runDestroy(f);
      expect(f.entries.size).toBe(0);
      expect(await Bun.file(f.bareReceiptPath).text()).toBe(bareReceipt);
    });
  });
});

test("destroy falls back to orphan cleanup when desired and applied plans both miss", async () => {
  // Given no desired cache and no applied plan.
  await withDestroyFixture({ skipDesiredPlan: true, orphan: false }, async (f) => {
    await runDestroy(f);
    // Then planless orphan path keeps snapshot ownership unknown and still cleans the registry.
    expect(f.removed).toEqual([]);
    expect(f.calls).not.toContain("destroy:true");
    expect(f.events.find((event) => event._tag === "post-destroy")).toMatchObject({
      evidence: "orphans",
    });
    expect(f.events.at(-1)).toMatchObject({
      retainedArtifacts: { snapshots: "unknown-owner" },
    });
    expect(f.entries.size).toBe(0);
  });
});

const planlessOwnerCases: ReadonlyArray<
  readonly [
    string,
    { readonly cwd?: boolean; readonly orphan?: boolean },
    ReadonlyArray<"legacy" | "managed">,
  ]
> = [
  ["a managed scratch withdraws its instance-root owner", {}, ["managed"]],
  ["a historical scratch withdraws its scratch-id owner", { cwd: true }, ["legacy"]],
  ["an unregistered scratch withdraws both owners", { orphan: true }, ["legacy", "managed"]],
];

test.each(planlessOwnerCases)("planless destroy: %s", async (_label, options, expected) => {
  // Given neither a desired nor an applied plan records the route owner.
  await withDestroyFixture({ skipDesiredPlan: true, ...options }, async (f) => {
    const owners = {
      legacy: appIdentityKey("owner", `scratch:${f.id}`),
      managed: appIdentityKey("owner", await realpath(join(f.instanceRoot, "root"))),
    };
    // An unregistered scratch is only reaped by poweroff or GC.
    await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (scratch) =>
        scratch.destroy(f.id, options.orphan === true ? { reason: "poweroff" } : {}),
      ).pipe(Effect.provide(f.layer)),
    );
    // Then routes are withdrawn from the owner that published them.
    expect(f.withdrawnOwnerKeys).toEqual(expected.map((layout) => owners[layout]));
  });
});
