import { expect, test } from "bun:test";
import { ScratchAppService } from "@lando/sdk/services";
import { Effect } from "effect";
import { makeScratchReaper } from "../../src/scratch-app/destroy.ts";
import { withDestroyFixture } from "./destroy-fixture.ts";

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
