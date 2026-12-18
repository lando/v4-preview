import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import { makeTestStateStore } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import type { EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { type VolumeDeletionCandidate, deleteVolumeSnapshot } from "../src/teardown-volumes.ts";

const name = "myapp--db";
const key = JSON.stringify(["endpoint:test", name]);
const appId = AppId.make("myapp");
const ownerRoot = AbsolutePath.make("/apps/myapp");
const generation = "gen-1";

const labelsFor = (instanceGeneration: string) => ({
  [VOLUME_INSTANCE_LABEL]: instanceGeneration,
  "dev.lando.app": String(appId),
});

const candidate = (overrides: Partial<VolumeDeletionCandidate> = {}): VolumeDeletionCandidate => ({
  key,
  name,
  generation,
  appId,
  volumeClass: "data",
  ownerRoot,
  shared: false,
  matches: (labels) => labels["dev.lando.app"] === String(appId),
  ...overrides,
});

const runRecheck = (input: {
  readonly target: VolumeDeletionCandidate;
  readonly inspectStatus: 200 | 404;
  readonly inspectGeneration?: string;
  readonly deleteStatus?: number;
}) =>
  Effect.gen(function* () {
    const state = makeTestStateStore();
    yield* volumeInitialization(state.service, {
      coordinationKey: input.target.key,
      nativeName: input.target.name,
      generation: input.target.generation,
      ownerRoot: input.target.ownerRoot,
      origin: "created",
    }).pipe(Effect.flatMap((initialization) => initialization.recordCreation));
    const requests: string[] = [];
    const request = (request: EngineHttpRequest): Effect.Effect<EngineHttpResponse> => {
      requests.push(request.method);
      if (request.method === "GET")
        return Effect.succeed(
          input.inspectStatus === 404
            ? { status: 404, body: "" }
            : {
                status: 200,
                body: JSON.stringify({
                  Name: input.target.name,
                  Labels: labelsFor(input.inspectGeneration ?? input.target.generation),
                }),
              },
        );
      return Effect.succeed({ status: input.deleteStatus ?? 404, body: "" });
    };
    const result = yield* deleteVolumeSnapshot(
      {
        request,
        ctx: { providerId: ProviderId.make("test"), remediation: "Retry cleanup.", env: {} },
      },
      [input.target],
    ).pipe(Effect.provide(state.layer));
    const remaining = yield* readVolumeInitialization(state.service, input.target.key);
    return { result, remaining, requests };
  });

test("a volume absent at the recheck retires its creation receipt without a skip", async () => {
  const { result, remaining, requests } = await Effect.runPromise(
    runRecheck({ target: candidate(), inspectStatus: 404 }),
  );

  expect(requests).toEqual(["GET"]);
  expect(result.skipped).toEqual([]);
  expect(result.retired.has(name)).toBe(true);
  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(remaining).toBeNull();
});

test("a volume with a different generation at the recheck is skipped and keeps its receipt", async () => {
  const { result, remaining, requests } = await Effect.runPromise(
    runRecheck({ target: candidate(), inspectStatus: 200, inspectGeneration: "gen-2" }),
  );

  expect(requests).toEqual(["GET"]);
  expect(result.skipped).toEqual([{ appId, resource: name, reason: "volume changed after enumeration" }]);
  expect(result.retired.size).toBe(0);
  expect(remaining?.identity.generation).toBe(generation);
});

test("a volume whose ownership no longer matches at the recheck is skipped and kept", async () => {
  const { result, remaining, requests } = await Effect.runPromise(
    runRecheck({ target: candidate({ matches: () => false }), inspectStatus: 200 }),
  );

  expect(requests).toEqual(["GET"]);
  expect(result.skipped).toEqual([{ appId, resource: name, reason: "volume changed after enumeration" }]);
  expect(result.retired.size).toBe(0);
  expect(remaining?.identity.generation).toBe(generation);
});

test("a shared cache gone at the recheck retires the same way as one whose delete returns not-found", async () => {
  const share = candidate({
    key: JSON.stringify(["endpoint:test", "shared--cache"]),
    name: "shared--cache",
    volumeClass: "cache",
    shared: true,
    matches: () => true,
  });
  const absent = await Effect.runPromise(runRecheck({ target: share, inspectStatus: 404 }));
  const removedAfterRecheck = await Effect.runPromise(
    runRecheck({ target: share, inspectStatus: 200, deleteStatus: 404 }),
  );

  const summarized = (outcome: typeof absent) => ({
    retired: [...outcome.result.retired],
    skipped: outcome.result.skipped,
    volumesRemoved: outcome.result.volumesRemoved,
    remaining: outcome.remaining,
  });
  expect(summarized(removedAfterRecheck)).toEqual(summarized(absent));
  expect(summarized(absent)).toEqual({
    retired: [share.name],
    skipped: [],
    volumesRemoved: { data: 0, cache: 0 },
    remaining: null,
  });
  expect(absent.requests).toEqual(["GET"]);
  expect(removedAfterRecheck.requests).toEqual(["GET", "DELETE"]);
});
