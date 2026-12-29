import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { matchesArtifactSource } from "@lando/container-runtime/artifact-input";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import {
  type ArtifactBuildRequest,
  BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  StateStore,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Queue, Redacted } from "effect";
import { ProjectApprovals } from "../../src/project-approval/authorize.ts";
import { openArtifactBuildResults } from "../../src/services/build-artifact-results.ts";
import { withAppServices } from "../../src/services/build-orchestrator.ts";
import { withRefreshedImages } from "../../src/services/operation-images.ts";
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
    // The test provider takes no build secrets; what it was given stays in `requests`.
    buildArtifact: (request: ArtifactBuildRequest) =>
      base.buildArtifact({ ...request, secrets: [] }).pipe(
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
    const realized = built.plan.services[worker.name];
    if (realized === undefined) throw new TypeError("Missing built worker.");
    expect(await Effect.runPromise(matchesArtifactSource(realized, worker))).toBe(true);
    expect(realized).toMatchObject({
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
          const [early, main] = yield* withRefreshedImages(
            Effect.all([
              builds.build(selected({ ...worker, ...overrides }), options),
              builds.build(selected({ ...web, ...overrides }), options),
            ]),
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

const schedulerOf = (parent: ServicePlan, user?: string): ServicePlan =>
  makeServicePlanFixture({
    ...parent,
    name: ServiceName.make(`${parent.name}-schedule`),
    command: ["schedule-serve"],
    ...(user === undefined ? {} : { user }),
    provenance: { ...parent.provenance, clonedBy: { feature: "schedule.compile", from: parent.name } },
  });
const unused = () => Effect.die(new Error("Only build secrets are read here."));
const resolver = Layer.succeed(EnvironmentValueResolver, {
  openSession: () =>
    Effect.succeed({
      resolveEnvironment: unused,
      resolveSecretFiles: unused,
      resolveBuildSecrets: () =>
        Effect.succeed([
          {
            id: "npm",
            uid: 0,
            gid: 0,
            mode: 0o444,
            content: Redacted.make(new TextEncoder().encode("a token")),
          },
        ]),
    }),
});
const buildSecrets: NonNullable<ServicePlan["buildSecrets"]> = [
  {
    name: "token",
    id: "npm",
    uid: 0,
    gid: 0,
    mode: 0o444,
    source: { kind: "environment", variable: "PATH" },
  },
];

test.each([
  ["without build secrets", {}],
  ["with build secrets", { buildSecrets }],
] as const)(
  "a service, its schedule sidecar, and its worker's sidecar build one image %s",
  (_label, inputs) =>
    withTempRoots(async () => {
      const f = await fixture();
      const web = { ...f.web, ...inputs };
      const worker = { ...f.worker, ...inputs };
      const [sidecar, workerSidecar] = [schedulerOf(web), schedulerOf(worker)];
      const built = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (builds) =>
          builds.build(f.selected(workerSidecar, sidecar, worker, web), { refresh: true }),
        ).pipe(
          Effect.provideService(ProjectApprovals, () => Effect.void),
          Effect.provide(f.layer.pipe(Layer.provide(resolver))),
        ),
      );

      expect(f.requests.map(({ service }) => service)).toEqual([web.name]);
      expect(f.requests[0]?.secrets?.map(({ id }) => id) ?? []).toEqual(
        web.buildSecrets?.map(({ id }) => id) ?? [],
      );
      for (const service of [sidecar, worker, workerSidecar])
        expect(built.plan.services[service.name]).toMatchObject({
          name: service.name,
          artifact: built.plan.services[web.name]?.artifact,
        });
    }),
);

test("a sidecar whose user changes the image keeps its own build", () =>
  withTempRoots(async () => {
    const { web, selected, requests, layer } = await fixture();
    const sidecar = schedulerOf(web, "www-data");
    const built = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (builds) => builds.build(selected(web, sidecar))).pipe(
        Effect.provide(layer),
      ),
    );

    expect(requests.map(({ service }) => service)).toEqual([web.name, sidecar.name]);
    expect(built.plan.services[sidecar.name]?.artifact).not.toEqual(built.plan.services[web.name]?.artifact);
  }));

test("restarting only a sidecar keeps the image it shares with its parent", () =>
  withTempRoots(async () => {
    const { web, selected, requests, layer } = await fixture();
    const sidecar = schedulerOf(web);
    const app = selected(web, sidecar);
    const [whole, alone] = await Effect.runPromise(
      Effect.gen(function* () {
        const builds = yield* BuildOrchestrator;
        return [
          yield* builds.build(app),
          yield* withAppServices(builds.build(selected(sidecar)), app.services),
        ] as const;
      }).pipe(Effect.provide(layer)),
    );

    expect(requests).toHaveLength(1);
    expect(Object.keys(alone.plan.services)).toEqual([sidecar.name]);
    expect(alone.plan.services[sidecar.name]?.artifact).toEqual(whole.plan.services[web.name]?.artifact);
  }));
