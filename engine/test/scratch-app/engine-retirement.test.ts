import { expect, test } from "bun:test";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { ScratchAppService } from "@lando/sdk/services";
import { Effect } from "effect";
import { makeScratchReaper } from "../../src/scratch-app/destroy.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { BuildOwner } from "../../src/services/build-owner.ts";
import { runDestroy, withDestroyFixture } from "./destroy-fixture.ts";

test("explicit scratch destroy prepares an idle owner before removing its resources", () =>
  withDestroyFixture({ appliedPlan: "idle-marker" }, async (f) => {
    await runDestroy(f, true);

    expect(
      f.calls.filter((call) => call === "ensureReady" || call === "stop" || call === "destroy:false"),
    ).toEqual(["ensureReady", "stop", "destroy:false"]);
    expect(f.receipt()).toBeUndefined();
    expect(f.entries.has(f.id)).toBe(false);
  }));

test("scratch destroy keeps a bound receipt if preparation cannot prove the marker", () =>
  withDestroyFixture({ appliedPlan: "idle-unreadable-marker" }, async (f) => {
    const before = f.receipt();

    await expect(runDestroy(f, true)).rejects.toMatchObject({
      _tag: "ScratchAppError",
      cause: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    });
    expect(f.calls).toEqual(["ensureReady"]);
    expect(f.receipt()).toEqual(before);
    expect(f.entries.has(f.id)).toBe(true);
  }));

test("explicit scratch destroy retires an unbound idle record without starting the runtime", () =>
  withDestroyFixture({ appliedPlan: "idle-unbound" }, async (f) => {
    await runDestroy(f, true);

    expect(f.calls).not.toContain("ensureReady");
    expect(f.calls).not.toContain("stop");
    expect(f.calls).not.toContain("destroy:false");
    expect(f.receipt()).toBeUndefined();
    expect(f.entries.has(f.id)).toBe(false);
  }));

test("record-only scratch retirement through applied evidence does not clean up the current engine's inventory", () =>
  withDestroyFixture({ skipDesiredPlan: true, appliedPlan: "unbound-with-inventory" }, async (f) => {
    await runDestroy(f, true);

    expect(f.receipt()).toBeUndefined();
    expect(f.calls.some((call) => call.startsWith("cleanup:"))).toBe(false);
    expect(f.ownership().map(({ appIds }) => appIds)).toEqual([[f.id]]);
  }));

test.each(["applied", "inventory", "verified"] as const)(
  "scratch destroy only sweeps native build images after verified teardown (%s)",
  async (mode) => {
    const unrelatedImage = { id: "unrelated-build-image", refs: [] };
    let present = true;
    let imageReads = 0;
    await withDestroyFixture(
      {
        ...(mode === "applied"
          ? { appliedPlan: "replaced-marker" as const }
          : mode === "inventory"
            ? { ownershipOnly: true, lookalikeInventory: "foreign" as const }
            : { appliedPlan: "idle-marker" as const }),
        images: {
          listArtifacts: () =>
            Effect.sync(() => {
              imageReads += 1;
              return present ? [unrelatedImage] : [];
            }),
          removeArtifact: ({ ref }) =>
            Effect.sync(() => {
              if (ref !== unrelatedImage.id) return { kind: "absent" };
              present = false;
              return { kind: "removed" };
            }),
        },
      },
      async (f) => {
        const bucket = await Effect.runPromise(openArtifactBuildResults(f.stateStore));
        await Effect.runPromise(
          recordArtifactBuildResult(bucket, {
            owner: BuildOwner.scratch(f.id).key,
            providerId: f.plan.provider,
            phase: "artifact",
            service: ServiceName.make("web"),
            buildKey: "scratch-image",
            artifactRef: "scratch-owned-image",
            artifactOrigin: "build",
            outcome: "complete",
            durationMs: 1,
            transcriptPath: AbsolutePath.make(`${f.instanceRoot}/image.log`),
          }),
        );

        await runDestroy(f);

        expect(f.entries.has(f.id)).toBe(false);
        expect(f.receipt()).toBeUndefined();
        expect(present).toBe(mode !== "verified");
        if (mode !== "verified") expect(imageReads).toBe(0);
      },
    );
  },
);

test("scratch destroy refuses a receipt stamped for a different scratch", () =>
  withDestroyFixture({ recordedScratchId: "scratch-other-654321" }, async (f) => {
    const before = f.receipt();

    await expect(runDestroy(f)).rejects.toMatchObject({ _tag: "ScratchAppError", operation: "destroy" });
    expect(f.receipt()).toEqual(before);
    expect(f.calls).toEqual([]);
  }));

test("explicit reaping warns about the recorded engine without an ambient event bus", () =>
  withDestroyFixture({ appliedPlan: "other-engine" }, async (f) => {
    const { reaper, instanceRoot } = await Effect.runPromise(
      Effect.gen(function* () {
        const reaper = yield* makeScratchReaper;
        const scratch = yield* ScratchAppService;
        const { instanceRoot } = yield* scratch.paths(f.id);
        return { reaper, instanceRoot };
      }).pipe(Effect.provide(f.layer)),
    );
    await Effect.runPromise(reaper({ id: f.id, instanceRoot, reason: "explicit" }));
    expect(f.entries.has(f.id)).toBe(false);
    expect(f.receipt()).toBeUndefined();
    const warnings = f.events.flatMap((event) => (event._tag === "message.warn" ? [event] : []));
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "LANDO_SCRATCH_RESOURCES_MAY_REMAIN",
        context: { scratch: f.id },
        remediation: "Reconnect to it and run `lando scratch:gc --prune` to remove verified orphans.",
      }),
    ]);
    expect(warnings[0]?.body).toContain("tcp://old.example:2375");
    expect(`${warnings[0]?.body} ${warnings[0]?.remediation ?? ""}`).not.toContain("secret");
  }));

test("GC retains a scratch on another engine and reports the placement mismatch", () =>
  withDestroyFixture({ appliedPlan: "other-engine" }, async (f) => {
    const report = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (scratch) => scratch.gc({ prune: true })).pipe(
        Effect.provide(f.layer),
      ),
    );
    expect(report.candidates).toContain(f.id);
    expect(report.reaped).toEqual([]);
    expect(report.errors).toContainEqual(expect.stringContaining("tcp://old.example:2375"));
    expect(report.errors).toContainEqual(expect.stringContaining("unix:///current.sock"));
    expect(f.entries.has(f.id)).toBe(true);
    expect(f.receipt()?.id).toBe(f.id);
    expect(f.calls).not.toContain("stop");
  }));
