import { expect, test } from "bun:test";
import type { ArtifactListing } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { BUILT_ARTIFACT_STORE_LABEL } from "../../src/services/build-artifact-name.ts";
import { sweepBuiltArtifacts } from "../../src/services/build-artifact-reclamation.ts";
import { reclamationFixture } from "./build-artifact-reclamation-fixture.ts";

type Image = ArtifactListing & {
  readonly store: string;
  readonly parent?: string;
};

test.each([
  { scenario: "owned chain", remaining: [], removed: 3 },
  { scenario: "tag removal leaves an untagged child", remaining: [], removed: 3 },
  { scenario: "live claim", remaining: ["parent", "middle", "child"], removed: 0 },
  { scenario: "unrelated live claim", remaining: ["parent", "middle"], removed: 1 },
  { scenario: "foreign child", remaining: ["parent", "foreign"], removed: 2 },
  { scenario: "foreign parent", remaining: ["parent"], removed: 2 },
] as const)("reclaims only unused owned images: $scenario", async ({ scenario, remaining, removed }) => {
  const f = await reclamationFixture();
  try {
    const childRef = f.ref("child");
    const parentStore = scenario === "foreign parent" ? "another-store" : f.storeKey;
    const images = new Map<string, Image>([
      ["parent", { id: "parent", refs: [], store: parentStore }],
      ["middle", { id: "middle", refs: [], store: f.storeKey, parent: "parent" }],
      ["child", { id: "child", refs: [childRef], store: f.storeKey, parent: "middle" }],
    ]);
    if (scenario === "foreign child")
      images.set("foreign", { id: "foreign", refs: ["user/app"], store: "another-store", parent: "parent" });
    if (scenario === "live claim" || scenario === "unrelated live claim")
      await Effect.runPromise(
        f.bucket.set({
          results: [],
          claims: [
            {
              id: "claim",
              providerId: "other",
              artifactRef: scenario === "live claim" ? childRef : f.ref("in-flight"),
              pid: process.pid,
              claimedAt: DateTime.makeUnsafe("2026-11-14T00:00:00Z"),
            },
          ],
        }),
      );

    const hasChildren = (id: string) => [...images.values()].some((image) => image.parent === id);
    const provider: RuntimeProviderShape = {
      ...f.provider,
      listArtifacts: ({ labels }) =>
        Effect.sync(() =>
          [...images.values()].filter(
            (image) =>
              labels[BUILT_ARTIFACT_STORE_LABEL] === image.store &&
              (image.refs.length > 0 || !hasChildren(image.id)),
          ),
        ),
      removeArtifact: ({ ref, pruneParents }) =>
        Effect.sync(() => {
          const image = [...images.values()].find(({ id, refs }) => id === ref || refs.includes(ref));
          if (!image) return { kind: "absent" };
          if (scenario === "tag removal leaves an untagged child" && ref === childRef) {
            images.set(image.id, { ...image, refs: [] });
            return { kind: "removed" };
          }
          images.delete(image.id);
          // A backend can ignore implicit pruning or prune beyond the requested build store.
          if (pruneParents && (scenario === "foreign parent" || scenario === "unrelated live claim")) {
            let parent = image.parent;
            while (parent !== undefined && !hasChildren(parent)) {
              const next = images.get(parent)?.parent;
              images.delete(parent);
              parent = next;
            }
          }
          return { kind: "removed" };
        }),
    };
    const result = await Effect.runPromise(
      sweepBuiltArtifacts(["test"]).pipe(
        Effect.provideService(RuntimeProviderRegistry, {
          ...f.registry,
          select: () => Effect.succeed(provider),
        }),
        Effect.provide(f.layer),
      ),
    );

    expect([...images.keys()]).toEqual([...remaining]);
    expect(result).toEqual({ removed, inUse: [] });
  } finally {
    await f.close();
  }
});
