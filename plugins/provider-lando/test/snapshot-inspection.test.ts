import { expect, test } from "bun:test";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeRuntimeProvider } from "@lando/provider-lando";
import { Effect } from "effect";
import {
  snapshotStorageIdentity,
  snapshotStoragePath,
  snapshotStorageResponse,
} from "./snapshot-storage-fixture.ts";

const digest = `sha256:${"a".repeat(64)}`;
const legacy = { provider: "lando", id: "saved", digest, sizeBytes: 7, format: "native" } as const;
const snapshot = {
  ...legacy,
  engine: snapshotStorageIdentity("/test/managed.sock"),
};
const tag = "localhost/lando-volume-snapshot:saved";

test.each([
  "matching",
  "legacy",
  "foreign",
  "gone",
  "untagged",
  "hidden-tag",
  "broken-inventory",
  "inventory-switch",
  "renamed",
  "replaced",
  "shared",
  "malformed",
  "unreadable",
  "unknown-engine",
  "changed-engine",
])(
  "managed snapshot inspection checks both the tag and immutable image on one engine (%s)",
  async (scenario) => {
    let storage: "original" | "replacement" = "original";
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        providerSocketPath: "/test/managed.sock",
        podmanApiFactory: () => ({
          ping: Effect.die("Inspection must not start the runtime"),
          info: Effect.die("Inspection must not depend on engine info"),
          request: ({ method, path }) =>
            Effect.sync(() => {
              if (method !== "GET") throw new Error("Inspection must not mutate the runtime");
              if (scenario === "foreign") throw new Error("A foreign reference must fail before probing");
              if (path === snapshotStoragePath)
                return scenario === "unknown-engine"
                  ? { status: 404, body: "" }
                  : snapshotStorageResponse(storage);
              if (scenario === "changed-engine") storage = "replacement";
              if (scenario === "unreadable") return { status: 500, body: "" };
              if (path === "/libpod/images/json?all=true") {
                if (scenario === "inventory-switch") storage = "replacement";
                if (scenario === "broken-inventory") return { status: 500, body: "" };
                return {
                  status: 200,
                  body: JSON.stringify([
                    {
                      Id: scenario === "untagged" ? digest.slice(7) : "b".repeat(64),
                      RepoTags: scenario === "hidden-tag" ? [tag] : [],
                    },
                  ]),
                };
              }
              const ref = decodeURIComponent(
                path.replace(/^\/(?:libpod\/)?images\//u, "").slice(0, -"/json".length),
              );
              if (scenario === "malformed" && ref === tag)
                return { status: 200, body: JSON.stringify({ Id: digest, Size: 7 }) };
              if (scenario === "renamed" && (ref === digest || ref === digest.slice(7)))
                return {
                  status: 200,
                  body: JSON.stringify({ Id: digest, Size: 7, RepoTags: ["other:name"] }),
                };
              if (
                (scenario === "matching" ||
                  scenario === "legacy" ||
                  scenario === "shared" ||
                  scenario === "changed-engine") &&
                ref === tag
              )
                return {
                  status: 200,
                  body: JSON.stringify({
                    Id: digest,
                    Size: 7,
                    RepoTags: scenario === "shared" ? [tag, "other:name"] : [tag],
                  }),
                };
              if (scenario === "replaced" && ref === tag)
                return {
                  status: 200,
                  body: JSON.stringify({ Id: `sha256:${"b".repeat(64)}`, Size: 7, RepoTags: [tag] }),
                };
              return { status: 404, body: "{}" };
            }),
        }),
      }),
    );
    expect(provider.engineIdentity).toBeUndefined();
    if (!provider.inspectVolumeSnapshot) throw new Error("Cannot verify a managed snapshot on demand");
    const ref =
      scenario === "foreign"
        ? { ...snapshot, provider: "docker" }
        : scenario === "legacy"
          ? legacy
          : snapshot;
    const observed = await Effect.runPromise(provider.inspectVolumeSnapshot(ref).pipe(Effect.result));
    if (scenario === "matching" || scenario === "gone")
      expect(observed).toMatchObject({
        _tag: "Success",
        success: {
          status: scenario === "gone" ? "absent" : "present",
          engine: snapshot.engine,
        },
      });
    else expect(observed).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  },
);

for (const startRuntime of [false, true]) {
  test.each([
    "before-delete",
    "during-delete",
    "delete-404",
    "delete-500",
    "tag-404",
    "bad-marker",
    "prior-inspection",
  ])(`snapshot removal refuses an unverified engine (startRuntime=${startRuntime}, %s)`, async (scenario) => {
    let storage: "original" | "replacement" = "original";
    let deleted = false;
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        providerSocketPath: "/test/managed.sock",
        podmanApiFactory: () => ({
          ping: Effect.void,
          info: Effect.succeed({ host: { hostname: "unchanged" }, store: { graphRoot: "/storage" } }),
          request: ({ method, path }) =>
            Effect.sync(() => {
              if (path === snapshotStoragePath)
                return scenario === "bad-marker"
                  ? { status: 200, body: "{}" }
                  : snapshotStorageResponse(storage);
              if (method === "DELETE") {
                deleted = true;
                if (scenario === "during-delete" || scenario === "delete-404" || scenario === "delete-500")
                  storage = "replacement";
                return {
                  status: scenario === "delete-404" ? 404 : scenario === "delete-500" ? 500 : 204,
                  body: "",
                };
              }
              if (path === "/libpod/images/json?all=true") return { status: 200, body: "[]" };
              if (scenario === "tag-404" || scenario === "before-delete") storage = "replacement";
              if (deleted || scenario === "tag-404") return { status: 404, body: "" };
              return { status: 200, body: JSON.stringify({ Id: digest, Size: 7, RepoTags: [tag] }) };
            }),
        }),
      }),
    );
    if (!provider.inspectVolumeSnapshot) throw new Error("Missing snapshot inspection");
    const expectedEngine =
      scenario === "prior-inspection"
        ? (await Effect.runPromise(provider.inspectVolumeSnapshot(snapshot))).engine
        : undefined;
    if (expectedEngine) storage = "replacement";
    const result = await Effect.runPromise(
      Effect.scoped(
        provider.removeVolumeSnapshot(snapshot, {
          startRuntime,
          ...(expectedEngine === undefined ? {} : { expectedEngine }),
        }),
      ).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    expect(deleted).toBe(
      scenario === "during-delete" || scenario === "delete-404" || scenario === "delete-500",
    );
  });
}
