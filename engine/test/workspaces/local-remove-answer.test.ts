import { expect, setDefaultTimeout, test } from "bun:test";
import { exists } from "node:fs/promises";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { RemovalPreview } from "../../src/workspaces/local.ts";
import { withWorkspace } from "./removal-fixture.ts";

setDefaultTimeout(60_000);

test("a volume that the question did not name is not deleted, and the next question names it", () =>
  withWorkspace({}, async ({ fixture, folder, commit, refused, removed }) => {
    await commit("one");
    const refusal = await refused({
      race: {
        at: "update-ref",
        run: async () => void fixture.volumes.set("late", AbsolutePath.make(folder)),
      },
    });
    expect(refusal).toMatchObject({ reason: "changed", receipt: { delivery: "settled" } });
    expect(refusal.message).toEndWith("Nothing was removed.");
    expect(fixture.volumes.size).toBe(2);
    expect(fixture.appliedPlans).toHaveLength(1);

    const asked: RemovalPreview[] = [];
    const { result } = await removed({
      confirm: (preview) => Effect.sync(() => void asked.push(preview)).pipe(Effect.as([])),
    });
    expect(asked[0]?.volumes).toContain("late");
    expect(result.removed).toContain("volume late");
    expect(fixture.volumes.size).toBe(0);
  }));

test("volumes that a runtime at rest cannot list are all agreed to, and the result says they are gone", () => {
  let idle = false;
  return withWorkspace({ idle: () => idle }, async ({ fixture, folder, removed }) => {
    idle = true;
    const asked: RemovalPreview[] = [];
    const { result, details } = await removed({
      confirm: (preview) => Effect.sync(() => void asked.push(preview)).pipe(Effect.as([])),
    });
    expect(asked[0]).toMatchObject({ volumes: [], volumesUnlisted: true });
    expect(result.removed).toEqual([folder, "volumes that Lando could not name"]);
    expect(details.volumesUnlisted).toBe(true);
    expect(fixture.volumes.size).toBe(0);
  });
});

test("a runtime that went to rest after the question cannot hide a new volume", () => {
  let idle = false;
  return withWorkspace({ idle: () => idle }, async ({ fixture, commit, refused }) => {
    await commit("one");
    const refusal = await refused({
      race: {
        at: "update-ref",
        run: async () => {
          idle = true;
        },
      },
    });
    expect(refusal).toMatchObject({ reason: "changed" });
    expect(fixture.volumes.size).toBe(1);
  });
});

test("a commit that only the reflog has, and that the question did not count, stops the removal", () => {
  let whileDestroying = async () => {};
  return withWorkspace(
    { beforeBringDown: Effect.suspend(() => Effect.promise(whileDestroying)) },
    async ({ fixture, folder, commit, refused, removed, row }) => {
      const { git } = fixture;
      await commit("one");
      const loseOne = async (content: string) => {
        await commit(content);
        git(folder, "reset", "-q", "--hard", "HEAD~1");
      };
      await loseOne("agreed");
      const early = await refused({ race: { at: "update-ref", run: () => loseOne("early") } });
      expect(early).toMatchObject({ reason: "changed", receipt: { delivery: "settled" } });
      expect(early.message).toEndWith("Nothing was removed.");
      expect(fixture.volumes.size).toBe(1);

      whileDestroying = () => loseOne("late");
      const late = await refused();
      whileDestroying = async () => {};
      expect(late).toMatchObject({ reason: "changed", receipt: { completed: ["destroy"] } });
      expect(await exists(folder)).toBe(true);

      const asked: RemovalPreview[] = [];
      await removed({
        requestId: late.receipt?.requestId ?? "",
        confirm: (preview) => Effect.sync(() => void asked.push(preview)).pipe(Effect.as([])),
      });
      expect(asked[0]?.reflogCommits).toHaveLength(3);
      expect(await row()).toBeUndefined();
    },
  );
});

test("a reset commit that a branch of the project has is not lost", () =>
  withWorkspace({}, async ({ fixture, folder, commit, removed }) => {
    const { git, projectRoot } = fixture;
    await commit("one");
    git(projectRoot, "fetch", "-q", folder, "HEAD:refs/heads/saved");
    git(folder, "reset", "-q", "--hard", "HEAD~1");
    const asked: RemovalPreview[] = [];
    await removed({
      confirm: (preview) => Effect.sync(() => void asked.push(preview)).pipe(Effect.as([])),
    });
    expect(asked[0]?.reflogCommits).toEqual([]);
  }));
