import { expect, test } from "bun:test";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { DataTransferError } from "@lando/sdk/errors";
import { ProviderId, type VolumeSnapshotArtifact } from "@lando/sdk/schema";
import { DataMover, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { metaSnapshotsGcSpec } from "../../src/cli/command-specs/meta-basic";

const orphan = (provider: string, id: string): VolumeSnapshotArtifact => ({
  ref: { provider, id, digest: `sha256:${id}`, sizeBytes: 1024, format: "native" },
  createdAt: DateTime.makeUnsafe(0),
  labels: {},
});

const gc = async (
  orphans: Readonly<Record<string, ReadonlyArray<VolumeSnapshotArtifact> | "broken">>,
  flags: Readonly<Record<string, unknown>>,
  answer: "accepted" | "declined" | "unavailable" = "unavailable",
  refuseRemoval?: string,
) => {
  const asked: string[] = [];
  const removed: string[] = [];
  const failure = (message: string) =>
    new DataTransferError({ operation: "test", message, remediation: "Retry." });
  const result = await Effect.runPromise(
    (metaSnapshotsGcSpec.run({ flags }) as Effect.Effect<unknown, unknown>).pipe(
      Effect.provideService(ConfirmationPrompt, {
        canPresent: answer !== "unavailable",
        confirm: ({ message }) =>
          Effect.sync(() => {
            asked.push(message);
            return answer;
          }),
      }),
      Effect.provideService(DataMover, {
        ...makeTestDataMover().service,
        findOrphanedSnapshots: Effect.gen(function* () {
          const found = orphans[(yield* RuntimeProvider).id] ?? [];
          return found === "broken" ? yield* failure("image listing failed") : found;
        }) as never,
        removeOrphanedSnapshot: ({ ref }) =>
          ref.id === refuseRemoval
            ? Effect.fail(failure("no longer eligible"))
            : Effect.sync(() => void removed.push(`${ref.provider}/${ref.id}`)),
      }),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed(Object.keys(orphans).map((id) => ProviderId.make(id))),
          select: (target) =>
            Effect.succeed({
              ...TestRuntimeProvider,
              id: String(target),
              capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native" as const },
              getStatus: Effect.succeed({ state: "running" as const }),
            }),
        }),
      ),
      Effect.result,
    ),
  );
  return { result, asked, removed };
};

const two = { lando: [orphan("lando", "a"), orphan("lando", "b")], docker: [orphan("docker", "c")] };

test.each(["declined", "unavailable"] as const)(
  "snapshots:gc --prune deletes nothing when the question is %s",
  async (answer) => {
    const { result, asked, removed } = await gc(two, { prune: true }, answer);

    expect(result).toMatchObject({
      failure: {
        _tag: "CommandConfirmationError",
        commandId: "meta:snapshots:gc",
        reason: answer === "declined" ? "declined" : "non-interactive",
      },
    });
    expect(asked).toHaveLength(1);
    for (const fact of ["3 orphaned", "3 KiB", "lando", "docker"]) expect(asked[0]).toContain(fact);
    expect(removed).toEqual([]);
  },
);

test("snapshots:gc --prune asks once for every provider and deletes exactly what it showed", async () => {
  const { result, asked, removed } = await gc(two, { prune: true }, "accepted");

  expect(result).toMatchObject({ success: { removedCount: 3, totalCount: 3 } });
  expect(asked).toHaveLength(1);
  expect(removed).toEqual(["lando/a", "lando/b", "docker/c"]);
});

test.each([
  { name: "without --prune", orphans: two, flags: {}, removed: 0 },
  { name: "with no orphans", orphans: { lando: [] }, flags: { prune: true }, removed: 0 },
  { name: "with --yes", orphans: two, flags: { prune: true, yes: true }, removed: 3 },
])("snapshots:gc asks nothing $name", async ({ orphans, flags, removed }) => {
  const outcome = await gc(orphans, flags);

  expect(outcome.result._tag).toBe("Success");
  expect(outcome.asked).toEqual([]);
  expect(outcome.removed).toHaveLength(removed);
});

test("snapshots:gc --prune still cleans one provider and reports another it could not read", async () => {
  const { result, removed } = await gc(
    { broken: "broken", lando: [orphan("lando", "a")] },
    { prune: true },
    "accepted",
  );

  expect(removed).toEqual(["lando/a"]);
  expect(result).toMatchObject({
    failure: { message: expect.stringContaining("broken: image listing failed") },
  });
});

test("snapshots:gc --prune stops one provider at a refused image and continues with the next", async () => {
  const { result, removed } = await gc(two, { prune: true }, "accepted", "a");

  expect(removed).toEqual(["docker/c"]);
  expect(result).toMatchObject({
    failure: { message: expect.stringMatching(/lando: no longer eligible.*Removed 1/u) },
  });
});
