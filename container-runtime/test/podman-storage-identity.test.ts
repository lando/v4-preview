import { expect, test } from "bun:test";
import { matchesEnginePlacement } from "@lando/sdk/engine-placement";
import { Effect } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { makePodmanStorageIdentity } from "../src/podman/storage-identity.ts";

const uuid = "c58cacbb-4dbe-4f0b-bd86-8dc9bf9a390c";
const marker = (id = uuid) => ({
  Name: "lando-storage-identity-v1",
  Driver: "local",
  Options: null,
  Labels: { "dev.lando.storage-identity-version": "1", "dev.lando.storage-identity": id },
});
const fixture = (responses: ReadonlyArray<{ status: number; body?: unknown }>) => {
  const calls: EngineHttpRequest[] = [];
  let index = 0;
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        calls.push(request);
        const response = responses[index++];
        if (response === undefined) throw new Error("Unexpected metadata request");
        return { status: response.status, body: JSON.stringify(response.body ?? {}) };
      }),
  };
  return {
    calls,
    identity: (endpoint = "unix:///first.sock") =>
      makePodmanStorageIdentity(api, endpoint, {
        providerId: "podman",
        remediation: "Retry",
        env: {},
      }),
  };
};

test("marker identity is independent of connection endpoint", async () => {
  const f = fixture([
    { status: 200, body: marker() },
    { status: 200, body: marker() },
  ]);
  const native = await Effect.runPromise(f.identity().read());
  const compat = await Effect.runPromise(f.identity("unix:///alias.sock").read());
  expect(native?.fingerprint).toBe(compat?.fingerprint);
  expect(native?.endpoint).not.toBe(compat?.endpoint);
  expect(f.calls.map((call) => call.method)).toEqual(["GET", "GET"]);
});

test("replacement storage at the same endpoint never matches a strong placement", async () => {
  const f = fixture([
    { status: 200, body: marker() },
    { status: 200, body: marker("32f5a63e-1ffc-40ec-9823-52c4bdb13531") },
  ]);
  const first = await Effect.runPromise(f.identity().read());
  const replaced = await Effect.runPromise(f.identity().read());
  expect(first).toBeDefined();
  expect(replaced).toBeDefined();
  if (!first || !replaced) throw new Error("Missing fixture identity");
  expect(matchesEnginePlacement(first, replaced)).toBe(false);
});

test("missing marker inspection is read-only and does not cache absence", async () => {
  const f = fixture([{ status: 404 }, { status: 200, body: marker() }]);
  const identity = f.identity();
  expect(await Effect.runPromise(identity.read())).toBeUndefined();
  expect(await Effect.runPromise(identity.read())).toBeDefined();
  expect(f.calls.every((call) => call.method === "GET")).toBe(true);
});

for (const status of [201, 409])
  test(`initialization reads the server winner after HTTP ${status}`, async () => {
    const f = fixture([
      { status: 404 },
      { status },
      { status: 200, body: marker() },
      { status: 200, body: marker() },
    ]);
    const actual = await Effect.runPromise(f.identity().ensure());
    expect(actual).toEqual(await Effect.runPromise(f.identity().read()));
    expect(f.calls.map((call) => call.method)).toEqual(["GET", "POST", "GET", "GET"]);
    expect(f.calls[1]?.body).not.toEqual({ ...marker() });
  });

test("existing valid marker needs no mutation", async () => {
  const f = fixture([{ status: 200, body: marker() }]);
  expect(await Effect.runPromise(f.identity().ensure())).toBeDefined();
  expect(f.calls).toHaveLength(1);
});

for (const body of [
  {},
  { ...marker(), Driver: "image" },
  { ...marker(), Options: { type: "tmpfs" } },
  marker("invalid"),
  { ...marker(), Labels: { ...marker().Labels, "dev.lando.storage-identity-version": "2" } },
]) {
  test(`invalid marker is never overwritten: ${JSON.stringify(body)}`, async () => {
    const f = fixture([{ status: 200, body }]);
    await expect(Effect.runPromise(f.identity().ensure())).rejects.toMatchObject({
      _tag: "ProviderUnavailableError",
    });
    expect(f.calls.map((call) => call.method)).toEqual(["GET"]);
  });
}

for (const status of [403, 500])
  test(`HTTP ${status} never becomes absence`, async () => {
    const f = fixture([{ status }]);
    await expect(Effect.runPromise(f.identity().ensure())).rejects.toMatchObject({
      _tag: "ProviderUnavailableError",
    });
    expect(f.calls).toHaveLength(1);
  });

test("marker loss during creation fails without returning a proposed identity", async () => {
  const f = fixture([{ status: 404 }, { status: 201 }, { status: 404 }]);
  await expect(Effect.runPromise(f.identity().ensure())).rejects.toMatchObject({
    _tag: "ProviderUnavailableError",
  });
});
