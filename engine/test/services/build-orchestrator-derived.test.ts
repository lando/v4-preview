import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { type ArtifactBuildRequest, BuildOrchestrator, EventService, StateStore } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Queue } from "effect";
import { openArtifactBuildResults } from "../../src/services/build-artifact-results.ts";
import { withOperationBuilds } from "../../src/services/build-orchestrator.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { makeLayer, withTempRoots } from "./build-app-runner-test-support.ts";

const fixture = async () => {
  const root = AbsolutePath.make(await mkdtemp(join(makeLandoPaths().roots.userDataRoot, "rails-")));
  const web = makeServicePlanFixture({
    type: "ruby:3.4",
    artifact: { kind: "build", context: root, specInline: "FROM ruby:3.4\n" },
    command: ["bin/rails", "server"],
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [
          { phase: "build", command: "mkdir /app/vendor" },
          { phase: "app", command: "bin/rails db:prepare" },
        ],
      },
    },
  });
  const worker = makeServicePlanFixture({
    ...web,
    name: ServiceName.make("worker"),
    command: ["bin/jobs"],
    provenance: { derivedFrom: "web" },
    extensions: {
      "@lando/core/service-features": { buildSteps: [{ phase: "build", command: "mkdir /app/vendor" }] },
    },
  });
  const selected = (...services: readonly ServicePlan[]) =>
    makeAppPlanFixture({
      root,
      services: Object.fromEntries(services.map((service) => [service.name, service])),
    });
  const requests: ArtifactBuildRequest[] = [];
  const base = makeTestRuntimeProvider();
  const provider = {
    ...base,
    buildArtifact: (request: ArtifactBuildRequest) =>
      base.buildArtifact(request).pipe(
        Effect.map((image) => {
          requests.push(request);
          return { ...image, digest: `sha256:build-${requests.length}` };
        }),
      ),
  };
  return { web, worker, selected, requests, layer: makeLayer(provider, makeTestStateStore().layer) };
};

test("a cold worker-only build records the source image without adding the source to apply", () =>
  withTempRoots(async () => {
    const { web, worker, selected, requests, layer } = await fixture();
    const { built, results, events } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* (yield* EventService).subscribeQueue;
          const built = yield* (yield* BuildOrchestrator).build(selected(worker));
          const bucket = yield* openArtifactBuildResults(yield* StateStore);
          return { built, results: (yield* bucket.get)?.results, events: yield* Queue.clear(queue) };
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(requests.map(({ service }) => service)).toEqual([web.name]);
    expect(requests[0]?.plan.services[web.name]).toMatchObject({ name: "web", artifact: web.artifact });
    expect(results?.map(({ service }) => service)).toEqual([web.name]);
    expect(events.filter((event) => event._tag === "task.complete").map((event) => event.taskId)).toEqual([
      "web",
    ]);
    expect(Object.keys(built.plan.services)).toEqual(["worker"]);
    expect(built.plan.services[worker.name]).toMatchObject({
      name: "worker",
      command: ["bin/jobs"],
      provenance: { derivedFrom: "web" },
      artifact: { kind: "ref", origin: "build", ref: requests[0]?.ref, digest: "sha256:build-1" },
    });
    const builtRef = requests[0]?.ref;
    if (builtRef === undefined) throw new TypeError("expected a build request");
    expect(built.artifacts.get(String(worker.name))).toEqual({
      ref: builtRef,
      digest: "sha256:build-1",
      outcome: "built",
    });
  }));

test("refresh builds the selected source once for every worker, even when listed last", () =>
  withTempRoots(async () => {
    const { web, worker, selected, requests, layer } = await fixture();
    const mail = { ...worker, name: ServiceName.make("mail"), command: ["bin/mail"] };
    const built = await Effect.runPromise(
      Effect.gen(function* () {
        const builds = yield* BuildOrchestrator;
        yield* builds.build(selected(web));
        return yield* builds.build(selected(worker, mail, web), { refresh: true });
      }).pipe(Effect.provide(layer)),
    );

    expect(requests.map(({ service }) => service)).toEqual([web.name, web.name]);
    expect(requests[1]?.plan.services[web.name]?.command).toEqual(web.command);
    expect(built.plan.services[web.name]?.artifact).toMatchObject({ digest: "sha256:build-2" });
    for (const service of [worker, mail]) {
      expect(built.plan.services[service.name]).toMatchObject({
        command: service.command,
        extensions: service.extensions,
        artifact: built.plan.services[web.name]?.artifact,
      });
    }
  }));

test.each([
  ["default", {}, 1],
  ["build", { pullPolicy: "build" }, 2],
] as const)(
  "one early worker refresh covers the source; the next operation honors %s policy after a command edit",
  (_policy, overrides, generations) =>
    withTempRoots(async () => {
      const { web, worker, selected, requests, layer } = await fixture();
      const edited = { ...worker, ...overrides, command: ["bin/jobs", "--verbose"] };
      const [early, main, later] = await Effect.runPromise(
        Effect.gen(function* () {
          const builds = yield* BuildOrchestrator;
          const options = { refresh: true };
          const [early, main] = yield* withOperationBuilds(
            Effect.all([
              builds.build(selected({ ...worker, ...overrides }), options),
              builds.build(selected({ ...web, ...overrides }), options),
            ]),
            options,
          );
          return [early, main, yield* builds.build(selected(edited))] as const;
        }).pipe(Effect.provide(layer)),
      );

      expect(main.plan.services[web.name]?.artifact).toEqual(early.plan.services[worker.name]?.artifact);
      expect(requests).toHaveLength(generations);
      expect(later.plan.services[worker.name]).toMatchObject({
        command: edited.command,
        artifact: { ref: requests[0]?.ref, digest: `sha256:build-${generations}` },
      });
    }),
);

test("a generated companion retains its own build even when it inherits the worker's provenance", () =>
  withTempRoots(async () => {
    const { web, worker, selected, requests, layer } = await fixture();
    const scheduler = {
      ...worker,
      name: ServiceName.make("worker-schedule"),
      provenance: { ...worker.provenance, clonedBy: { feature: "schedule.compile", from: "worker" } },
    };
    const built = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (builds) => builds.build(selected(scheduler, worker))).pipe(
        Effect.provide(layer),
      ),
    );

    expect(requests.map(({ service }) => service)).toEqual([web.name, scheduler.name]);
    expect(built.plan.services[scheduler.name]?.artifact).not.toEqual(
      built.plan.services[worker.name]?.artifact,
    );
  }));
