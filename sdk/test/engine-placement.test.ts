import { expect, test } from "bun:test";
import {
  destroyCommand,
  engineEndpointDisplay,
  enginePlacementMismatch,
  matchesEnginePlacement,
  observeEnginePlacement,
} from "@lando/sdk/engine-placement";
import { AbsolutePath, AppId, type EngineIdentity, ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";

const identity = (fingerprint: string, endpoint: string): EngineIdentity => ({ fingerprint, endpoint });

const record = (provider: string, root: string, engine: EngineIdentity | undefined) => ({
  id: AppId.make("app"),
  provider: ProviderId.make(provider),
  root: AbsolutePath.make(root),
  ...(engine === undefined ? {} : { engineIdentity: engine }),
});

test("an equal fingerprint or an equal canonical endpoint is the same engine", () => {
  expect(
    matchesEnginePlacement(
      identity("same", "unix:///first/podman.sock"),
      identity("same", "unix:///second/podman.sock"),
    ),
  ).toBe(true);
  // The same address is one engine even when its storage identity changed, so it may reconcile.
  expect(
    matchesEnginePlacement(
      identity("first", "unix:///first/podman.sock"),
      identity("second", "unix:///first/podman.sock"),
    ),
  ).toBe(true);
  expect(
    matchesEnginePlacement(
      identity("first", "unix:///first/podman.sock"),
      identity("second", "unix:///second/podman.sock"),
    ),
  ).toBe(false);
});

test("named-pipe spellings of one socket compare equal", () => {
  expect(
    matchesEnginePlacement(
      identity("recorded", "npipe://./pipe/podman-lando"),
      identity("current", "\\\\.\\pipe\\podman-lando"),
    ),
  ).toBe(true);
});

test("a Podman storage marker follows the store, never the socket", () => {
  const marker = identity(`podman-storage-v1:${"a".repeat(64)}`, "unix:///initial.sock");
  expect(matchesEnginePlacement(marker, { ...marker, endpoint: "unix:///alias.sock" })).toBe(true);
  expect(
    matchesEnginePlacement(marker, { ...marker, fingerprint: `podman-storage-v1:${"b".repeat(64)}` }),
  ).toBe(false);
  expect(matchesEnginePlacement(marker, { ...marker, fingerprint: "legacy" })).toBe(false);
});

test("Podman placement rejects a missing current marker and a missing recorded marker", () => {
  const marker = identity(`podman-storage-v1:${"a".repeat(64)}`, "unix:///podman.sock");
  expect(
    enginePlacementMismatch({
      provider: { id: "docker" },
      kind: "user",
      records: [record("docker", "/apps/one", marker)],
    })?._tag,
  ).toBe("AppPlacementError");
  expect(
    enginePlacementMismatch({
      provider: { id: "docker", engineIdentity: marker },
      kind: "user",
      records: [record("docker", "/apps/one", undefined)],
    })?._tag,
  ).toBe("AppPlacementError");
});

test("placement observes the matching Podman record instead of trusting cached identity", async () => {
  const marker = identity(`podman-storage-v1:${"a".repeat(64)}`, "unix:///podman.sock");
  const replacement = identity(`podman-storage-v1:${"b".repeat(64)}`, marker.endpoint);
  const provider = {
    id: "docker",
    engineIdentity: marker,
    readEngineIdentity: Effect.succeed(replacement),
  };
  const refusal = await Effect.runPromise(
    observeEnginePlacement({
      provider,
      kind: "user",
      records: [record("docker", "/apps/one", marker)],
    }),
  );
  expect(refusal?._tag).toBe("AppPlacementError");
  const absent = await Effect.runPromise(
    observeEnginePlacement({
      provider: { ...provider, readEngineIdentity: Effect.die("contacted an unrelated provider") },
      kind: "user",
      records: [record("podman", "/apps/one", marker)],
    }),
  );
  expect(absent).toBeUndefined();
});

test.each([
  { id: "lando", readEngineIdentity: Effect.succeed(undefined) },
  { id: "docker", engineIdentity: identity("docker-daemon-id", "unix:///docker.sock") },
] as const)(
  "a $id provider without a Podman marker does not suggest retiring a bound record",
  async (provider) => {
    const marker = identity(`podman-storage-v1:${"a".repeat(64)}`, "unix:///podman.sock");
    const refusal = await Effect.runPromise(
      observeEnginePlacement({
        provider,
        kind: "user",
        records: [record(provider.id, "/apps/one", marker)],
      }),
    );

    expect(refusal?._tag).toBe("AppPlacementError");
    expect(refusal?.remediation).not.toContain("lando destroy");
  },
);

test.each(["owning", "foreign", "missing", "unbound"] as const)(
  "an authorized idle runtime must prove the %s store after preparation",
  async (store) => {
    const marker = identity(`podman-storage-v1:${"a".repeat(64)}`, "unix:///podman.sock");
    const foreign = identity(`podman-storage-v1:${"b".repeat(64)}`, marker.endpoint);
    let prepared = false;
    const refusal = await Effect.runPromise(
      observeEnginePlacement({
        provider: {
          id: "lando",
          readEngineIdentity: Effect.sync(() => {
            if (!prepared || store === "missing") return undefined;
            return store === "owning" ? marker : foreign;
          }),
          getStatus: Effect.succeed({ state: "idle" }),
        },
        kind: "user",
        records: [record("lando", "/apps/one", store === "unbound" ? undefined : marker)],
        prepareIdle: Effect.sync(() => {
          prepared = true;
        }),
      }),
    );

    expect(prepared).toBe(store !== "unbound");
    expect(refusal?._tag).toBe(store === "owning" ? undefined : "AppPlacementError");
  },
);

test("a refusal names the redacted endpoints and never the secret prefix", () => {
  const recorded = identity("first", "tcp://user:password@dev:2375/secret-prefix");
  const provider = { id: ProviderId.make("docker"), engineIdentity: identity("second", "unix:///two.sock") };

  const mismatch = enginePlacementMismatch({
    provider,
    kind: "user",
    records: [record("docker", "/apps/one", recorded)],
  });

  expect(mismatch?._tag).toBe("AppPlacementError");
  expect(mismatch?.message).toContain("tcp://dev:2375#prefix=");
  expect(mismatch?.message).not.toContain("secret-prefix");
  expect(mismatch?.message).not.toContain("password");
  expect(mismatch?.message).toContain(engineEndpointDisplay(recorded.endpoint));
});

test("a record that names another engine is refused with both endpoints", () => {
  const first = identity("first", "unix:///first/podman.sock");
  const second = identity("second", "unix:///second/podman.sock");
  const provider = { id: ProviderId.make("podman"), engineIdentity: second };

  const mismatch = enginePlacementMismatch({
    provider,
    kind: "user",
    records: [record("podman", "/apps/one", first)],
  });

  expect(mismatch?._tag).toBe("AppPlacementError");
  expect(mismatch?.message).toContain("unix:///first/podman.sock");
  expect(mismatch?.message).toContain("unix:///second/podman.sock");
  expect(mismatch?.remediation).toContain("lando destroy --provider=podman --keep-data --yes");
  expect(mismatch?.remediation).toContain("DOCKER_HOST");
});

test("records without identity and providers without one are never judged", () => {
  const provider = { id: ProviderId.make("podman"), engineIdentity: identity("other", "unix:///other.sock") };

  expect(enginePlacementMismatch({ provider, kind: "user", records: [undefined] })).toBeUndefined();
  expect(
    enginePlacementMismatch({
      provider,
      kind: "user",
      records: [record("podman", "/apps", undefined)],
    }),
  ).toBeUndefined();
  expect(
    enginePlacementMismatch({
      provider: { id: ProviderId.make("podman") },
      kind: "user",
      records: [record("podman", "/apps", identity("recorded", "unix:///recorded.sock"))],
    }),
  ).toBeUndefined();
  // Another provider's record belongs to another engine space and is not this provider's to judge.
  expect(
    enginePlacementMismatch({
      provider,
      kind: "user",
      records: [record("docker", "/apps", identity("recorded", "unix:///recorded.sock"))],
    }),
  ).toBeUndefined();
});

test("a refusal names the command that retires each app kind", () => {
  expect(destroyCommand({ kind: "user", id: AppId.make("web") }, ProviderId.make("podman"))).toBe(
    "lando destroy --provider=podman --keep-data --yes",
  );
  expect(destroyCommand({ kind: "global", id: AppId.make("global") }, ProviderId.make("podman"))).toBe(
    "lando global:destroy --provider=podman --yes",
  );
  expect(destroyCommand({ kind: "scratch", id: AppId.make("quick") }, ProviderId.make("podman"))).toBe(
    "lando scratch:destroy quick --keep-volumes --yes",
  );
});
