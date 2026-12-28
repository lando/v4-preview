import { expect, test } from "bun:test";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeRuntimeProvider } from "@lando/provider-lando";
import { Effect } from "effect";

const digest = `sha256:${"a".repeat(64)}`;
const snapshot = { provider: "lando", id: "saved", digest, sizeBytes: 7, format: "native" } as const;
const tag = "localhost/lando-volume-snapshot:saved";

test.each([
  "matching",
  "foreign",
  "gone",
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
    let hostname = "original";
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        providerSocketPath: "/test/managed.sock",
        podmanApiFactory: () => ({
          ping: Effect.die("Inspection must not start the runtime"),
          info: Effect.sync(() => {
            if (scenario === "foreign")
              throw new Error("A foreign reference must fail before contacting the engine");
            return scenario === "unknown-engine"
              ? {}
              : { host: { hostname }, store: { graphRoot: "/storage" } };
          }),
          request: ({ method, path }) =>
            Effect.sync(() => {
              if (method !== "GET") throw new Error("Inspection must not mutate the runtime");
              if (scenario === "changed-engine") hostname = "replacement";
              if (scenario === "unreadable") return { status: 500, body: "" };
              const ref = decodeURIComponent(path.slice("/images/".length, -"/json".length));
              if (scenario === "malformed" && ref === tag)
                return { status: 200, body: JSON.stringify({ Id: digest, Size: 7 }) };
              if (scenario === "renamed" && ref === digest)
                return {
                  status: 200,
                  body: JSON.stringify({ Id: digest, Size: 7, RepoTags: ["other:name"] }),
                };
              if ((scenario === "matching" || scenario === "shared") && ref === tag)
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
    const ref = scenario === "foreign" ? { ...snapshot, provider: "docker" } : snapshot;
    const observed = await Effect.runPromise(provider.inspectVolumeSnapshot(ref).pipe(Effect.result));
    if (scenario === "matching" || scenario === "gone")
      expect(observed).toMatchObject({
        _tag: "Success",
        success: {
          status: scenario === "matching" ? "present" : "absent",
          engine: { endpoint: "/test/managed.sock" },
        },
      });
    else expect(observed).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  },
);
