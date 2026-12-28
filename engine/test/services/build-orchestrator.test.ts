import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { makeGitTransport } from "@lando/git/transport";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import {
  ArtifactBuildError,
  ProviderInternalError,
  ProviderUnavailableError,
  StateStoreError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import {
  type ArtifactBuildRequest,
  type ArtifactPullPolicy,
  type ArtifactPullSpec,
  type BuildOptions,
  BuildOrchestrator,
  EventService,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { SourceAcquisitionError } from "@lando/source-acquisition";
import {
  disposeTestSourceStore,
  makeTestProcessRunner,
  makeTestSourceStore,
} from "@lando/source-acquisition/testing";
import {
  Cause,
  type Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Predicate,
  Queue,
  Stream,
} from "effect";

// Each layer build gets its own in-memory store, so one test never observes another test's build results.
const stateStoreLayer = Layer.suspend(() => Layer.succeed(StateStore, makeTestStateStore().service));

import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { withArtifactOutcomes } from "../../src/services/build-artifact-outcomes.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { buildKeyForService } from "../../src/services/build-key.ts";
import * as BuildOrchestratorLayer from "../../src/services/build-orchestrator.ts";
import { BuildOwner } from "../../src/services/build-owner.ts";
import { BuildSourceStore } from "../../src/services/build-source-store.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { withOperationImages, withRefreshedImages } from "../../src/services/operation-images.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const providerId = ProviderId.make("test");
const appId = AppId.make("myapp");
const appRoot = AbsolutePath.make("/srv/apps/myapp");

const servicePlan = (name: "web" | "db"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: name === "web" ? "node" : "postgres",
    provider: providerId,
  });

const web = servicePlan("web");
const db = servicePlan("db");

const plan: AppPlan = makeAppPlanFixture({
  id: appId,
  root: appRoot,
  provider: providerId,
  services: { [web.name]: web, [db.name]: db },
  primaryService: undefined,
});

/** A companion that runs as another user, so it can't share its parent's image. */
const companionOf = (parent: ServicePlan): ServicePlan =>
  makeServicePlanFixture({
    ...parent,
    user: "companion",
    name: ServiceName.make(`${String(parent.name)}-schedule`),
    dependsOn: [{ service: parent.name, condition: "service_started", required: true }],
    provenance: { clonedBy: { feature: "test.clone", from: String(parent.name) } },
  });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => Predicate.isObject(value);

const buildLifecycleEntry = (event: unknown): readonly [unknown, unknown] | undefined => {
  if (!isRecord(event)) return undefined;
  if (event._tag !== "pre-build" && event._tag !== "post-build") return undefined;
  return [event._tag, event.serviceName];
};

const buildLifecycleDetails = (event: unknown) => {
  if (!isRecord(event)) return undefined;
  if (event._tag !== "pre-build" && event._tag !== "post-build") return undefined;
  const appRef = isRecord(event.appRef) ? event.appRef : undefined;
  return {
    appId: appRef?.id,
    appRoot: appRef?.root,
    serviceName: event.serviceName,
    providerId: event.providerId,
    timestamp: event.timestamp,
  };
};

const registryLayer = (provider = TestRuntimeProvider) =>
  Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
    }),
  );

const layer = (
  provider = TestRuntimeProvider,
  injectedStateStoreLayer = stateStoreLayer,
  sources?: Layer.Layer<BuildSourceStore>,
) => {
  const pathsLayer = Layer.succeed(PathsService, makeLandoPaths());
  const dependencies = Layer.mergeAll(
    LandoEventService.layer,
    pathsLayer,
    registryLayer(provider),
    injectedStateStoreLayer,
    ...(sources === undefined ? [] : [sources]),
  );
  return Layer.mergeAll(dependencies, BuildOrchestratorLayer.layer.pipe(Layer.provide(dependencies)));
};

const layerWithRedaction = (provider: RuntimeProviderShape, redaction: Layer.Layer<RedactionService>) => {
  const pathsLayer = Layer.succeed(PathsService, makeLandoPaths());
  const dependencies = Layer.mergeAll(
    LandoEventService.layer,
    pathsLayer,
    registryLayer(provider),
    stateStoreLayer,
    redaction,
  );
  return Layer.mergeAll(dependencies, BuildOrchestratorLayer.layer.pipe(Layer.provide(dependencies)));
};

const redactionLayer = Layer.succeed(
  RedactionService,
  RedactionService.of({
    ...makeRedactionService(),
    payloadValues: () => Effect.succeed(() => ({ substring: ["topsecret"], wholeToken: [] })),
    forProfile: () => Effect.succeed(createRedactor("secrets", { values: ["topsecret"] })),
  }),
);

const withTempUserRoots = async <T>(run: () => Promise<T>): Promise<T> => {
  const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-build-orchestrator-cache-")));
  const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
  const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
  try {
    process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
    process.env.LANDO_USER_DATA_ROOT = cacheRoot;
    return await run();
  } finally {
    if (previousCacheRoot === undefined) {
      delete process.env.LANDO_USER_CACHE_ROOT;
    } else {
      process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
    }
    if (previousDataRoot === undefined) {
      delete process.env.LANDO_USER_DATA_ROOT;
    } else {
      process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
    }
    await rm(cacheRoot, { recursive: true, force: true });
  }
};

const serviceFeatureExtension = (service: ServicePlan) =>
  service.extensions["@lando/core/service-features"] as
    | {
        readonly buildSteps?: ReadonlyArray<{
          readonly id: string;
          readonly phase: string;
          readonly command: ReadonlyArray<string>;
        }>;
      }
    | undefined;

describe("BuildOrchestratorLayer.layer", () => {
  test("opens a source lease only on an image miss and records no dispatch on acquisition failure", async () => {
    await withTempUserRoots(async () => {
      let opens = 0;
      let dispatches = 0;
      let imagePresent = false;
      const source = await makeTestSourceStore();
      try {
        const store = Layer.succeed(BuildSourceStore, {
          session: Effect.gen(function* () {
            opens++;
            const session = yield* source.store.session;
            return {
              ...session,
              acquireExactNpm: () =>
                opens === 1
                  ? Effect.succeed({
                      root: source.root,
                      key: { kind: "archive" as const, sha256: "a".repeat(64) },
                      treeDigest: "b".repeat(64),
                      pin: {
                        kind: "npm" as const,
                        name: "pnpm",
                        version: "9.15.0",
                        registry: "https://registry.test",
                        dist: { tarball: "" },
                      },
                    })
                  : Effect.fail(
                      new SourceAcquisitionError({
                        kind: "offline-miss",
                        source: "pnpm@9.15.0",
                        message: "cold cache",
                        remediation: "Acquire this package once online.",
                      }),
                    ),
            };
          }),
        });
        const provider = {
          ...TestRuntimeProvider,
          inspectLocalArtifact: (input: { readonly ref: string }) =>
            Effect.succeed(imagePresent ? { providerId, ref: input.ref } : undefined),
          buildArtifact: (request: ArtifactBuildRequest) =>
            Effect.sync(() => {
              expect(request.contextTrees).toMatchObject([
                { contextName: "pm", root: source.root, digest: "b".repeat(64) },
              ]);
              dispatches++;
              imagePresent = true;
              return { providerId, ref: request.ref };
            }),
        };
        const service: ServicePlan = makeServicePlanFixture({
          ...web,
          artifact: { kind: "build", context: AbsolutePath.make(source.root) },
          extensions: {
            "@lando/core/service-features": {
              buildSteps: [
                {
                  phase: "build",
                  command: "true",
                  acquisitions: [
                    {
                      kind: "npm",
                      name: "pnpm",
                      version: "9.15.0",
                      contextName: "pm",
                      destination: "/opt/pm",
                    },
                  ],
                },
              ],
            },
          },
        });
        const desired = { ...plan, services: { [web.name]: service } };
        await Effect.runPromise(
          Effect.gen(function* () {
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(desired);
            yield* orchestrator.build(desired);
            expect({ opens, dispatches }).toEqual({ opens: 1, dispatches: 1 });
            const failed = yield* Effect.result(orchestrator.build(desired, { refresh: true }));
            expect(failed).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "ArtifactBuildError", service: "web" },
            });
            expect({ opens, dispatches }).toEqual({ opens: 2, dispatches: 1 });
          }).pipe(Effect.provide(layer(provider, undefined, store))),
        );
      } finally {
        await disposeTestSourceStore(source);
      }
    });
  });
  test("acquires a pinned file only on an image miss and hands its verified bytes to the provider", async () => {
    await withTempUserRoots(async () => {
      // Given a build step that declares a pinned file acquisition,
      const bytes = new TextEncoder().encode("pinned tool\n");
      const sha256 = sha256Hex(bytes);
      const fetched: string[] = [];
      const source = await makeTestSourceStore({
        archive: {
          fetch: async (url) => {
            fetched.push(url);
            return bytes;
          },
        },
      });
      const context = await mkdtemp(join(tmpdir(), "lando-build-file-context-"));
      try {
        let opens = 0;
        const requests: ArtifactBuildRequest[] = [];
        const store = Layer.succeed(BuildSourceStore, {
          session: Effect.suspend(() => {
            opens++;
            return source.store.session;
          }),
        });
        const provider = {
          ...TestRuntimeProvider,
          buildArtifact: (request: ArtifactBuildRequest) =>
            Effect.sync(() => {
              requests.push(request);
              return { providerId, ref: request.ref };
            }),
        };
        const service: ServicePlan = makeServicePlanFixture({
          ...web,
          artifact: { kind: "build", context: AbsolutePath.make(context) },
          extensions: {
            "@lando/core/service-features": {
              buildSteps: [
                {
                  phase: "build",
                  command: "tool --version",
                  acquisitions: [
                    {
                      kind: "file",
                      url: "https://downloads.test/tool",
                      sha256,
                      contextName: "tool-1.0.0",
                      path: "/usr/local/bin/tool",
                      executable: true,
                    },
                  ],
                },
              ],
            },
          },
        });
        const desired = { ...plan, services: { [web.name]: service } };

        // When the app builds twice,
        const staged = await Effect.runPromise(
          Effect.gen(function* () {
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(desired);
            yield* orchestrator.build(desired);
            const file = requests[0]?.contextFiles?.[0];
            return file === undefined
              ? undefined
              : yield* Effect.promise(() => readFile(file.source, "utf8"));
          }).pipe(Effect.provide(layer(provider, undefined, store))),
        );

        // Then only the miss opened the source store, and the provider received the pinned bytes.
        expect({ opens, dispatches: requests.length, fetched }).toEqual({
          opens: 1,
          dispatches: 1,
          fetched: ["https://downloads.test/tool"],
        });
        expect(requests[0]?.contextFiles).toMatchObject([
          { contextName: "tool-1.0.0", path: "/usr/local/bin/tool", sha256 },
        ]);
        expect(staged).toBe("pinned tool\n");
      } finally {
        await rm(context, { recursive: true, force: true });
        await disposeTestSourceStore(source);
      }
    });
  });
  test("fetches a git source on the host on an image miss and resolves its branch again on rebuild", async () => {
    await withTempUserRoots(async () => {
      // Given a local repository whose main branch a build step copies into the image,
      const work = await realpath(await mkdtemp(join(tmpdir(), "lando-build-git-")));
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], {
          cwd: join(work, "src"),
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@t",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@t",
          },
        });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      };
      const commit = async (text: string) => {
        await writeFile(join(work, "src", "VERSION"), text);
        git("add", "VERSION");
        git("commit", "-q", "-m", text);
        git("push", "-q", join(work, "tool.git"), "main");
      };
      await mkdir(join(work, "src"));
      git("init", "-q", "-b", "main");
      Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", join(work, "tool.git")]);
      await commit("1\n");
      const source = await makeTestSourceStore({ git: makeGitTransport(makeTestProcessRunner()) });
      try {
        const requests: ArtifactBuildRequest[] = [];
        const versions: string[] = [];
        const store = Layer.succeed(BuildSourceStore, { session: source.store.session });
        const provider = {
          ...TestRuntimeProvider,
          buildArtifact: (request: ArtifactBuildRequest) =>
            Effect.promise(async () => {
              requests.push(request);
              const tree = request.contextTrees?.[0];
              if (tree !== undefined) {
                versions.push(await readFile(join(tree.root, "VERSION"), "utf8"));
                expect(await readdir(tree.root)).not.toContain(".git");
              }
              return { providerId, ref: request.ref };
            }),
        };
        const service: ServicePlan = makeServicePlanFixture({
          ...web,
          artifact: { kind: "ref", ref: "debian:12", digest: `sha256:${"a".repeat(64)}` },
          extensions: {
            "@lando/core/service-features": {
              buildSteps: [
                {
                  phase: "build",
                  command: ["sh", "-c", "cat /opt/tool/VERSION"],
                  acquisitions: [
                    {
                      kind: "git",
                      url: join(work, "tool.git"),
                      ref: "main",
                      contextName: "authored-git-1-1",
                      destination: "/opt/tool",
                    },
                  ],
                },
              ],
            },
          },
        });
        const desired = { ...plan, services: { [web.name]: service } };

        // When it builds, the branch moves, it starts again, and then it rebuilds,
        await Effect.runPromise(
          Effect.gen(function* () {
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(desired);
            yield* Effect.promise(() => commit("2\n"));
            yield* orchestrator.build(desired);
            yield* orchestrator.build(desired, { refresh: true });
          }).pipe(Effect.provide(layer(provider, undefined, store))),
        );

        // Then the moved branch reaches the image only through the rebuild.
        expect(versions).toEqual(["1\n", "2\n"]);
        expect(requests[0]?.contextTrees).toMatchObject([
          { contextName: "authored-git-1-1", destination: "/opt/tool" },
        ]);
      } finally {
        await disposeTestSourceStore(source);
        await rm(work, { recursive: true, force: true });
      }
    });
  });
  test("refuses a git source that carries a password before any fetch, and never repeats it", async () => {
    await withTempUserRoots(async () => {
      // Given a plugin-declared git acquisition whose URL embeds a password,
      const canary = "s3cr3t-canary";
      let opens = 0;
      const requests: ArtifactBuildRequest[] = [];
      const store = Layer.succeed(BuildSourceStore, {
        session: Effect.suspend(() => {
          opens++;
          return Effect.die("a credentialed source must not open the source store");
        }),
      });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (request: ArtifactBuildRequest) =>
          Effect.sync(() => {
            requests.push(request);
            return { providerId, ref: request.ref };
          }),
      };
      const service: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "debian:12", digest: `sha256:${"a".repeat(64)}` },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [
              {
                phase: "build",
                command: ["sh", "-c", "true"],
                acquisitions: [
                  {
                    kind: "git",
                    url: `https://deploy:${canary}@git.example.test/tool.git`,
                    ref: "main",
                    contextName: "plugin-tool",
                    destination: "/opt/tool",
                  },
                ],
              },
            ],
          },
        },
      });

      // When it builds,
      const { failed, events } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* (yield* EventService).subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            const failed = yield* Effect.flip(
              orchestrator.build({ ...plan, services: { [web.name]: service } }),
            );
            return { failed, events: [...(yield* Queue.clear(queue))] };
          }),
        ).pipe(Effect.provide(layer(provider, undefined, store))),
      );

      // Then nothing is fetched or dispatched, and no error, event, or transcript repeats the password.
      const start = events.find((event) => event._tag === "task.start");
      const transcript =
        start?._tag === "task.start" ? await readFile(String(start.transcriptPath), "utf8") : "";
      expect({ tag: failed._tag, opens, dispatches: requests.length }).toEqual({
        tag: "ArtifactBuildError",
        opens: 0,
        dispatches: 0,
      });
      expect(JSON.stringify({ failed, events, transcript })).not.toContain(canary);
    });
  });
  test("notes an acquisition failure in the advertised transcript and dispatches no build", async () => {
    await withTempUserRoots(async () => {
      // Given a pinned file whose download does not match its SHA-256,
      const source = await makeTestSourceStore({
        archive: { fetch: async () => new TextEncoder().encode("tampered\n") },
      });
      const context = await mkdtemp(join(tmpdir(), "lando-build-file-failure-"));
      try {
        const requests: ArtifactBuildRequest[] = [];
        const store = Layer.succeed(BuildSourceStore, { session: source.store.session });
        const provider = {
          ...TestRuntimeProvider,
          buildArtifact: (request: ArtifactBuildRequest) =>
            Effect.sync(() => {
              requests.push(request);
              return { providerId, ref: request.ref };
            }),
        };
        const service: ServicePlan = makeServicePlanFixture({
          ...web,
          artifact: { kind: "build", context: AbsolutePath.make(context) },
          extensions: {
            "@lando/core/service-features": {
              buildSteps: [
                {
                  phase: "build",
                  command: "tool --version",
                  acquisitions: [
                    {
                      kind: "file",
                      url: "https://downloads.test/tool",
                      sha256: "a".repeat(64),
                      contextName: "tool-1.0.0",
                      path: "/usr/local/bin/tool",
                      executable: true,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When the app builds,
        const { failed, events } = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const queue = yield* (yield* EventService).subscribeQueue;
              const orchestrator = yield* BuildOrchestrator;
              const failed = yield* Effect.flip(
                orchestrator.build({ ...plan, services: { [web.name]: service } }),
              );
              return { failed, events: [...(yield* Queue.clear(queue))] };
            }),
          ).pipe(Effect.provide(layer(provider, undefined, store))),
        );

        // Then the build fails before dispatch and its transcript ends with the reason.
        const start = events.find((event) => event._tag === "task.start");
        if (start?._tag !== "task.start") throw new TypeError("task start event is missing");
        const transcript = await readFile(String(start.transcriptPath), "utf8");
        expect({ tag: failed._tag, dispatches: requests.length }).toEqual({
          tag: "ArtifactBuildError",
          dispatches: 0,
        });
        expect(transcript.trimEnd().endsWith(`Error: ${failed.message}`)).toBe(true);
      } finally {
        await rm(context, { recursive: true, force: true });
        await disposeTestSourceStore(source);
      }
    });
  });
  test("keeps the CA mounts and environment after successful and cached trust-store builds", async () => {
    await withTempUserRoots(async () => {
      // Given
      const digest = "a".repeat(64);
      const caEnvironment = {
        LANDO_CA_BUNDLE: "/etc/lando/certs/ca-bundle.pem",
        LANDO_CA_DIR: "/etc/lando/certs",
      };
      const buildSteps = [
        {
          id: "lando.security:trust-store",
          phase: "build",
          command: "install-trust",
          buildKeyInputs: { caDigests: [digest] },
          caFiles: [{ path: "/host/corp.pem", digest, archiveName: `lando-${digest}.crt` }],
        },
      ];
      const trustService: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "debian:12" },
        environment: caEnvironment,
        mounts: [
          {
            type: "bind",
            source: "/host/corp.pem",
            target: PortablePath.make(`/usr/local/share/ca-certificates/lando-${digest}.crt`),
            readOnly: true,
            realization: "passthrough",
          },
        ],
        extensions: {
          "@lando/core/service-features": {
            buildSteps,
          },
        },
      });
      const firstPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-ca-first"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-ca-first" } },
        slug: "scratch-ca-first",
        services: { [web.name]: trustService },
        primaryService: plan.primaryService,
      });
      const repeatPlan: AppPlan = makeAppPlanFixture({
        ...firstPlan,
        id: AppId.make("scratch-ca-second"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-ca-second" } },
        slug: "scratch-ca-second",
        primaryService: firstPlan.primaryService,
      });
      let builds = 0;
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: () => Effect.succeed({ providerId, ref: "debian:12", digest: "sha256:base" }),
        buildArtifact: () =>
          Effect.sync(() => {
            builds += 1;
            return { providerId, ref: "debian:12-lando-ca" };
          }),
      };

      // When
      const [built, cached] = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            const first = yield* orchestrator.build(firstPlan);
            const repeat = yield* orchestrator.build(repeatPlan);
            return [first, repeat] as const;
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      const builtService = built.plan.services[web.name];
      const cachedService = cached.plan.services[web.name];
      expect(builds).toBe(1);
      expect(builtService?.mounts.map((mount) => String(mount.target))).toEqual([
        `/usr/local/share/ca-certificates/lando-${digest}.crt`,
      ]);
      expect(cachedService?.mounts).toEqual(builtService?.mounts);
      expect(builtService?.environment.LANDO_CA_BUNDLE).toBe(caEnvironment.LANDO_CA_BUNDLE);
      expect(builtService?.environment.LANDO_CA_DIR).toBe(caEnvironment.LANDO_CA_DIR);
      expect(cachedService?.environment).toEqual(builtService?.environment);
      const expectedExtensions = {
        ...trustService.extensions,
        "@lando/container-runtime/create-artifact": {
          source: sha256Hex(canonicalJson({ artifact: trustService.artifact, buildSteps })),
          realized: sha256Hex(
            canonicalJson({ artifact: { kind: "ref", ref: "debian:12-lando-ca" }, buildSteps }),
          ),
        },
      };
      expect(builtService?.extensions).toEqual(expectedExtensions);
      expect(cachedService?.extensions).toEqual(expectedExtensions);
    });
  });

  test("builds three artifact services with the default bounded concurrency", async () => {
    // Given
    const cache = makeServicePlanFixture({ ...db, name: ServiceName.make("cache") });
    const concurrentPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: web, [db.name]: db, [cache.name]: cache },
      primaryService: plan.primaryService,
    });
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: Effect.fnUntraced(function* (spec: ArtifactBuildRequest) {
        expect(spec.app).toBe(concurrentPlan.id);
        expect(spec.plan).toBe(concurrentPlan);
        expect(spec.buildKey).toBeString();
        active += 1;
        maxActive = Math.max(maxActive, active);
        calls.push(String(spec.service));
        yield* Effect.sleep("30 millis");
        active -= 1;
        return { providerId, ref: `${spec.service}:test` };
      }),
    };

    // When
    const events = await Effect.runPromise(
      Effect.flatMap(EventService, (eventService) =>
        Effect.gen(function* () {
          const subscriber = yield* eventService
            .subscribe("*")
            .pipe(Stream.filter((event) => buildLifecycleEntry(event) !== undefined))
            .pipe(Stream.take(6), Stream.runCollect, Effect.forkChild);
          yield* Effect.sleep("10 millis");
          yield* Effect.flatMap(BuildOrchestrator, (orchestrator) =>
            Effect.map(orchestrator.build(concurrentPlan), (builtPlan) => {
              expect(builtPlan.plan.services[web.name]?.artifact).toEqual({
                kind: "ref",
                ref: "web:test",
                origin: "build",
              });
              expect(builtPlan.plan.services[db.name]?.artifact).toEqual({
                kind: "ref",
                ref: "db:test",
                origin: "build",
              });
              expect(builtPlan.plan.services[cache.name]?.artifact).toEqual({
                kind: "ref",
                ref: "cache:test",
                origin: "build",
              });
            }),
          );
          return yield* Fiber.join(subscriber);
        }),
      ).pipe(Effect.provide(layer(provider))),
    );

    // Then: dispatch order within the bounded pool is not part of the contract.
    expect(calls.sort()).toEqual(["cache", "db", "web"]);
    expect(maxActive).toBe(2);
    expect(
      Array.from(events)
        .map(buildLifecycleEntry)
        .filter((entry) => entry !== undefined),
    ).toEqual(
      expect.arrayContaining([
        ["pre-build", ServiceName.make("web")],
        ["post-build", ServiceName.make("web")],
        ["pre-build", ServiceName.make("db")],
        ["post-build", ServiceName.make("db")],
        ["pre-build", ServiceName.make("cache")],
        ["post-build", ServiceName.make("cache")],
      ]),
    );
  });

  test("runs a build.prepare job on its service's built image without building one for it", async () => {
    // Given a service with an artifact step and its generated prepare job carrying the same steps
    const steps = {
      "@lando/core/service-features": {
        buildSteps: [{ id: "authored-artifact:1", phase: "build", command: ["sh", "-c", "apk add jq"] }],
      },
    };
    const built = { ...web, artifact: { kind: "ref" as const, ref: "node:22" }, extensions: steps };
    const job: ServicePlan = makeServicePlanFixture({
      ...built,
      name: ServiceName.make("web-prepare"),
      user: "1000:1000",
      provenance: { clonedBy: { feature: BUILD_PREPARE_JOB_EXTENSION_KEY, from: "web" } },
      extensions: { ...steps, [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: "web", digest: "abc" } },
    });
    const prepared: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [built.name]: built, [job.name]: job },
      primaryService: plan.primaryService,
    });
    const dispatched: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: (spec: ArtifactBuildRequest) =>
        Effect.sync(() => {
          dispatched.push(String(spec.service));
          return { providerId, ref: `${spec.service}:${spec.buildKey.slice(0, 8)}` };
        }),
    };

    // When
    const builtPlan = await withTempUserRoots(() =>
      Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(prepared)).pipe(
          Effect.provide(layer(provider)),
        ),
      ),
    );

    // Then
    expect(dispatched).toEqual(["web"]);
    expect(builtPlan.plan.services[job.name]?.artifact).toEqual(
      builtPlan.plan.services[built.name]?.artifact,
    );
    expect(builtPlan.plan.services[job.name]?.artifact).toMatchObject({ kind: "ref", origin: "build" });
    expect(builtPlan.plan.services[job.name]?.user).toBe("1000:1000");
    expect(builtPlan.artifacts.get(String(job.name))).toEqual(builtPlan.artifacts.get(String(built.name)));
    expect(builtPlan.artifacts.get(String(job.name))?.outcome).toBe("built");
  });

  test("publishes transcript-bearing task lifecycle events for real service builds", async () => {
    await withTempUserRoots(async () => {
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.succeed({ providerId, ref: `${spec.service}:test` }),
      };

      const events = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(plan);
            return [...(yield* Queue.clear(queue))];
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      const treeStart = events.find((event) => event._tag === "task.tree.start");
      expect(treeStart).toMatchObject({
        parentId: `build-artifact-${String(plan.id)}`,
        children: [web, db].map((service) => ({
          id: String(service.name),
          label: `Build ${String(service.name)}`,
        })),
      });
      const starts = events.filter((event) => event._tag === "task.start");
      expect(starts).toHaveLength(2);
      expect(starts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            taskId: String(web.name),
            transcriptPath: expect.stringContaining(
              `${sep}${join("builds", "owners", BuildOwner.fromPlan(plan).key, "artifact", String(web.name))}${sep}`,
            ),
          }),
          expect.objectContaining({
            taskId: String(db.name),
            transcriptPath: expect.stringContaining(
              `${sep}${join("builds", "owners", BuildOwner.fromPlan(plan).key, "artifact", String(db.name))}${sep}`,
            ),
          }),
        ]),
      );
      expect(events.filter((event) => event._tag === "task.complete")).toHaveLength(2);
      expect(events.filter((event) => event._tag === "task.tree.complete")).toHaveLength(1);
    });
  });

  test("settles every artifact task when scratch cache access fails", async () => {
    // Given
    const cacheFailure = new StateStoreError({
      reason: "io",
      operation: "open",
      remediation: "Injected state-store open failure for build orchestrator fixture.",
    });
    const scratchPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: AppId.make("scratch-cache-failure"),
      extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-cache-failure" } },
      slug: "scratch-cache-failure",
      services: { [web.name]: web, [db.name]: db },
      primaryService: plan.primaryService,
    });
    let cacheOpenCount = 0;
    const failingStateStore = Layer.succeed(
      StateStore,
      StateStore.of({
        withLock: (_key, body) => body,
        open: () => {
          cacheOpenCount += 1;
          return cacheOpenCount === 1 ? Effect.fail(cacheFailure) : Effect.never;
        },
      }),
    );

    // When
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventService = yield* EventService;
          const queue = yield* eventService.subscribeQueue;
          const orchestrator = yield* BuildOrchestrator;
          const error = yield* Effect.flip(orchestrator.build(scratchPlan));
          return { error, events: [...(yield* Queue.clear(queue))] };
        }),
      ).pipe(Effect.provide(layer(TestRuntimeProvider, failingStateStore))),
    );

    // Then
    expect(result.error).toMatchObject({
      _tag: "ProviderInternalError",
      operation: "buildResults",
      cause: cacheFailure,
    });
    expect(result.events.find((event) => event._tag === "task.tree.start")).toMatchObject({
      children: [
        { id: "web", label: "Build web" },
        { id: "db", label: "Build db" },
      ],
    });
    expect(
      result.events
        .filter((event) => event._tag === "task.fail")
        .map((event) => [event.taskId, event.summary])
        .sort(),
    ).toEqual([
      ["db", "Build db aborted"],
      ["web", "Build web aborted"],
    ]);
    expect(
      result.events
        .filter((event) => event._tag === "build-step-skip")
        .map((event) => [event.serviceName, event.reason]),
    ).toEqual([
      ["web", "phase-aborted"],
      ["db", "phase-aborted"],
    ]);
    expect(result.events.find((event) => event._tag === "task.tree.complete")).toMatchObject({
      succeeded: 0,
      failed: 2,
    });
    // A step aborted before dispatch advertises no transcript.
    const abortedStart = result.events.find((event) => event._tag === "task.start" && event.taskId === "db");
    expect(abortedStart?._tag).toBe("task.start");
    if (abortedStart?._tag === "task.start") expect(abortedStart.transcriptPath).toBeUndefined();
  });

  test("preserves the provider failure when recording the scratch failure also fails", async () => {
    // Given
    const providerFailure = new ProviderInternalError({
      providerId: "test",
      operation: "buildArtifact",
      message: "build failed",
      remediation:
        "Re-run the command after checking `test` logs for the `buildArtifact` failure; if it persists, report the error with that operation name.",
    });
    const cacheFailure = new StateStoreError({
      reason: "io",
      operation: "update",
      remediation: "Injected state-store update failure for build orchestrator fixture.",
    });
    const scratchPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: AppId.make("scratch-cache-write-failure"),
      extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-cache-write-failure" } },
      slug: "scratch-cache-write-failure",
      services: { [web.name]: web },
      primaryService: plan.primaryService,
    });
    const testStore = makeTestStateStore();
    const failingStateStore = Layer.succeed(
      StateStore,
      StateStore.of({
        withLock: testStore.service.withLock,
        open: (spec) =>
          testStore.service.open(spec).pipe(
            Effect.map((bucket) => ({
              ...bucket,
              update: () => Effect.fail(cacheFailure),
            })),
          ),
      }),
    );
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: () => Effect.fail(providerFailure),
    };

    // When
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventService = yield* EventService;
          const queue = yield* eventService.subscribeQueue;
          const orchestrator = yield* BuildOrchestrator;
          const error = yield* Effect.flip(orchestrator.build(scratchPlan));
          return { error, events: [...(yield* Queue.clear(queue))] };
        }),
      ).pipe(Effect.provide(layer(provider, failingStateStore))),
    );

    // Then the provider's own failure stays the outcome; redaction reconstructs its value.
    expect(result.error).toMatchObject({
      _tag: "ProviderInternalError",
      operation: "buildArtifact",
      message: "build failed",
      remediation: providerFailure.remediation,
    });
    expect(result.events.find((event) => event._tag === "task.fail")).toMatchObject({
      taskId: "web",
      summary: "Build web failed",
    });
  });

  test("short-circuits on the original provider failure", async () => {
    const failure = new ProviderInternalError({
      providerId: "test",
      operation: "buildArtifact",
      message: "build failed",
      remediation:
        "Re-run the command after checking `test` logs for the `buildArtifact` failure; if it persists, report the error with that operation name.",
    });
    const calls: string[] = [];
    const siblingStarted = Deferred.makeUnsafe<void>();
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: (spec: ArtifactBuildRequest) => {
        calls.push(String(spec.service));
        return spec.service === ServiceName.make("web")
          ? Deferred.await(siblingStarted).pipe(Effect.andThen(Effect.fail(failure)))
          : Deferred.succeed(siblingStarted, undefined).pipe(
              Effect.as({ providerId, ref: `${spec.service}:test` }),
            );
      },
    };

    const error = await Effect.runPromise(
      Effect.flip(Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(plan))).pipe(
        Effect.provide(layer(provider)),
      ),
    );

    // The two services begin concurrently; only the failure's value is part of the contract.
    expect(calls.sort()).toEqual(["db", "web"]);
    expect(error).toMatchObject({
      _tag: "ProviderInternalError",
      operation: "buildArtifact",
      message: "build failed",
      remediation: failure.remediation,
    });
  });

  test.each([
    ["parent", true],
    ["companion", false],
  ] as const)(
    "starts a companion build only after its parent build finishes when the %s is listed first",
    async (_first, parentFirst) => {
      // Given a companion cloned from web and a parent build the test holds open.
      const parentStarted = Deferred.makeUnsafe<void>();
      const parentFinished = Deferred.makeUnsafe<void>();
      const releaseParent = Deferred.makeUnsafe<void>();
      const started: string[] = [];
      const companion = companionOf(web);
      const companionPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: parentFirst
          ? { [web.name]: web, [companion.name]: companion }
          : { [companion.name]: companion, [web.name]: web },
        primaryService: plan.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.gen(function* () {
            if (spec.service === web.name) {
              started.push(String(spec.service));
              yield* Deferred.succeed(parentStarted, undefined);
              yield* Deferred.await(releaseParent);
              yield* Deferred.succeed(parentFinished, undefined);
              return { providerId, ref: `${spec.service}:test` };
            }
            // Then the companion's build only ever starts once the parent's build has finished.
            expect(yield* Deferred.isDone(parentFinished)).toBe(true);
            started.push(String(spec.service));
            return { providerId, ref: `${spec.service}:test` };
          }),
      };

      // When the parent build is held open.
      const builtPlan = await Effect.runPromise(
        Effect.gen(function* () {
          const orchestrator = yield* BuildOrchestrator;
          const fiber = yield* Effect.forkChild(orchestrator.build(companionPlan));
          yield* Deferred.await(parentStarted);
          expect(started).toEqual([String(web.name)]);
          yield* Deferred.succeed(releaseParent, undefined);
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(layer(provider))),
      );

      // Then both build, the companion after the parent, and the plan keeps its service order.
      expect(started).toEqual([String(web.name), String(companion.name)]);
      expect(Object.keys(builtPlan.plan.services)).toEqual(Object.keys(companionPlan.services));
    },
  );

  test("reports a companion as aborted when its parent build fails", async () => {
    // Given a companion cloned from web and a parent build the test fails.
    const parentStarted = Deferred.makeUnsafe<void>();
    const releaseFailure = Deferred.makeUnsafe<void>();
    const started: string[] = [];
    const failure = new ProviderInternalError({
      providerId: "test",
      operation: "buildArtifact",
      message: "build failed",
      remediation:
        "Re-run the command after checking `test` logs for the `buildArtifact` failure; if it persists, report the error with that operation name.",
    });
    const companion = companionOf(web);
    const companionPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: web, [companion.name]: companion },
      primaryService: plan.primaryService,
    });
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: (spec: ArtifactBuildRequest) =>
        spec.service === web.name
          ? Deferred.succeed(parentStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFailure)),
              Effect.andThen(Effect.fail(failure)),
            )
          : Effect.sync(() => {
              started.push(String(spec.service));
              return { providerId, ref: `${spec.service}:test` };
            }),
    };

    // When the parent build fails.
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventService = yield* EventService;
          const queue = yield* eventService.subscribeQueue;
          const orchestrator = yield* BuildOrchestrator;
          const fiber = yield* Effect.forkChild(Effect.flip(orchestrator.build(companionPlan)));
          yield* Deferred.await(parentStarted);
          const companionAttempts = [...started];
          yield* Deferred.succeed(releaseFailure, undefined);
          const error = yield* Fiber.join(fiber);
          return { error, companionAttempts, events: [...(yield* Queue.clear(queue))] };
        }),
      ).pipe(Effect.provide(layer(provider))),
    );

    // Then the companion never builds and is settled the way an undispatched task is.
    expect(result.companionAttempts).toEqual([]);
    expect(result.error).toMatchObject({
      _tag: "ProviderInternalError",
      operation: "buildArtifact",
      message: "build failed",
    });
    expect(
      result.events
        .filter((event) => event._tag === "task.fail")
        .map((event) => [event.taskId, event.summary])
        .sort(),
    ).toEqual([
      [String(web.name), `Build ${String(web.name)} failed`],
      [String(companion.name), `Build ${String(companion.name)} aborted`],
    ]);
  });

  test.each([
    [undefined, "missing"],
    [{ refresh: true }, "always"],
  ] satisfies ReadonlyArray<readonly [BuildOptions | undefined, ArtifactPullPolicy]>)(
    "acquires ref-only artifacts with options %j and policy %s",
    async (options, policy) => {
      // Given
      const artifactPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: {
          [web.name]: makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref: "debian:12.11-slim" } }),
        },
        primaryService: plan.primaryService,
      });
      const pulls: ArtifactPullSpec[] = [];
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: (spec: ArtifactPullSpec) =>
          Effect.sync(() => {
            pulls.push(spec);
            return { providerId, ref: spec.ref };
          }),
      };

      // When
      const builtPlan = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(artifactPlan, options)).pipe(
          Effect.provide(layer(provider)),
        ),
      );

      // Then
      expect(pulls).toEqual([{ ref: "debian:12.11-slim", policy }]);
      expect(builtPlan.plan.services[web.name]?.artifact).toEqual({ kind: "ref", ref: "debian:12.11-slim" });
    },
  );

  test("rebuild invalidates the derived image key when the base digest moves", async () => {
    const derived: ServicePlan = makeServicePlanFixture({
      ...web,
      artifact: { kind: "ref", ref: "php:8.2-apache-bookworm" },
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [
            {
              id: "service-lando.php:prerequisites",
              phase: "build",
              command: "true",
              buildKeyInputs: { aptPackages: { unzip: "1" }, extensions: ["gd"] },
            },
          ],
        },
      },
    });
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: derived },
      primaryService: plan.primaryService,
    });
    let baseDigest = "sha256:first";
    const keys: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true, artifactBuild: true },
      pullArtifact: () => Effect.succeed({ providerId, ref: "php:8.2-apache-bookworm", digest: baseDigest }),
      buildArtifact: (spec: ArtifactBuildRequest) =>
        Effect.sync(() => {
          keys.push(spec.buildKey);
          return { providerId, ref: `php-derived:${keys.length}` };
        }),
    };

    await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (orchestrator) =>
        Effect.gen(function* () {
          yield* orchestrator.build(artifactPlan);
          baseDigest = "sha256:moved-base";
          yield* orchestrator.build(artifactPlan, { refresh: true });
        }),
      ).pipe(Effect.provide(layer(provider))),
    );

    const firstKey = await Effect.runPromise(
      buildKeyForService(provider, {
        ...derived,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm", digest: "sha256:first" },
      }),
    );
    const movedKey = await Effect.runPromise(
      buildKeyForService(provider, {
        ...derived,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm", digest: "sha256:moved-base" },
      }),
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(firstKey);
    expect(keys[1]).toBe(movedKey);
    expect(keys[1]).not.toBe(keys[0]);
  });

  test("start after rebuild reuses the derived image", async () => {
    await withTempUserRoots(async () => {
      const derived: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [
              {
                id: "service-lando.php:prerequisites",
                phase: "build",
                command: "true",
                buildKeyInputs: { aptPackages: { unzip: "1" }, extensions: ["gd"] },
              },
            ],
          },
        },
      });
      const scratchPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-rebuild-then-start"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-rebuild-then-start" } },
        slug: "scratch-rebuild-then-start",
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      let baseDigest = "sha256:first";
      const builds: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true, artifactBuild: true },
        pullArtifact: () =>
          Effect.succeed({ providerId, ref: "php:8.2-apache-bookworm", digest: baseDigest }),
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.sync(() => {
            builds.push(spec.buildKey);
            return {
              providerId,
              ref: `php-derived:${builds.length}`,
              digest: `sha256:derived-${builds.length}`,
            };
          }),
      };

      const result = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            const first = yield* orchestrator.build(scratchPlan);
            baseDigest = "sha256:second";
            const rebuilt = yield* orchestrator.build(scratchPlan, { refresh: true });
            const started = yield* orchestrator.build(scratchPlan);
            return { first, rebuilt, started };
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      expect(builds).toHaveLength(2);
      expect(result.started.plan.services[web.name]?.artifact).toEqual(
        result.rebuilt.plan.services[web.name]?.artifact,
      );
      expect(result.rebuilt.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-2",
        origin: "build",
      });
      expect(result.first.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:1",
        digest: "sha256:derived-1",
        origin: "build",
      });
    });
  });

  test("a one-service build before start is the start's cache hit, overlays and peers included", async () => {
    await withTempUserRoots(async () => {
      const derived: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [{ id: "test:step", phase: "build", command: "true", buildKeyInputs: {} }],
          },
        },
      });
      const peer: ServicePlan = makeServicePlanFixture({ ...web, name: ServiceName.make("peer") });
      const builds: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true, artifactBuild: true },
        pullArtifact: () =>
          Effect.succeed({ providerId, ref: "php:8.2-apache-bookworm", digest: "sha256:base" }),
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.sync(() => {
            builds.push(String(spec.service));
            return { providerId, ref: `php-derived:${builds.length}`, digest: `sha256:d${builds.length}` };
          }),
      };
      // The start builds the whole plan after its overlays added mounts and environment.
      const started: ServicePlan = makeServicePlanFixture({
        ...derived,
        environment: { ...derived.environment, SSH_AUTH_SOCK: "/run/lando/ssh-agent/agent.sock" },
        mounts: [
          ...derived.mounts,
          {
            type: "bind",
            source: "/relay",
            target: PortablePath.make("/run/lando/ssh-agent"),
            readOnly: true,
            realization: "passthrough",
          },
        ],
      });

      const [early, start] = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.all([
            orchestrator.build({ ...plan, services: { [web.name]: derived } }),
            orchestrator.build({ ...plan, services: { [web.name]: started, [peer.name]: peer } }),
          ]),
        ).pipe(Effect.provide(layer(provider))),
      );

      expect(builds.filter((service) => service === String(web.name))).toHaveLength(1);
      expect(start.plan.services[web.name]?.artifact).toEqual(early.plan.services[web.name]?.artifact);
    });
  });

  test("one operation refreshes a service once, however many of its steps build it", async () => {
    await withTempUserRoots(async () => {
      const built: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm" },
      });
      const derived: ServicePlan = makeServicePlanFixture({
        ...built,
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [{ id: "test:step", phase: "build", command: "true", buildKeyInputs: {} }],
          },
        },
      });
      const operationPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const builds: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true, artifactBuild: true },
        pullArtifact: () =>
          Effect.succeed({ providerId, ref: "php:8.2-apache-bookworm", digest: "sha256:base" }),
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.sync(() => {
            builds.push(spec.buildKey);
            return { providerId, ref: `php-derived:${builds.length}`, digest: `sha256:d${builds.length}` };
          }),
      };

      // An early step build and the operation's own build, both asked to refresh.
      const [early, main] = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          withRefreshedImages(
            Effect.all([
              orchestrator.build(operationPlan, { refresh: true }),
              orchestrator.build(operationPlan, { refresh: true }),
            ]),
          ),
        ).pipe(Effect.provide(layer(provider))),
      );

      expect(builds).toHaveLength(1);
      expect(main.plan.services[web.name]?.artifact).toEqual(early.plan.services[web.name]?.artifact);
    });
  });

  test("a second build in one operation is silent, and gives the plan it gets the same image", async () => {
    await withTempUserRoots(async () => {
      const overlay: ServicePlan["mounts"][number] = {
        type: "bind",
        source: "/relay",
        target: PortablePath.make("/run/lando/ssh-agent"),
        readOnly: true,
        realization: "passthrough",
      };
      const started = makeServicePlanFixture({
        ...web,
        environment: { ...web.environment, SSH_AUTH_SOCK: "/run/lando/ssh-agent/agent.sock" },
        mounts: [...web.mounts, overlay],
      });
      const ref = { providerId, ref: "web:1", digest: "sha256:web" };
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: () => Effect.succeed(ref),
        findArtifact: () => Effect.succeed(ref),
      };

      const { first, second, events } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* (yield* EventService).subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            const early = yield* orchestrator.build({ ...plan, services: { [web.name]: web } });
            expect(yield* Queue.clear(queue)).not.toEqual([]);
            const again = yield* orchestrator.build({ ...plan, services: { [web.name]: started } });
            return { first: early, second: again, events: yield* Queue.clear(queue) };
          }),
        ).pipe(withOperationImages, Effect.provide(layer(provider))),
      );

      expect(events).toEqual([]);
      expect(second.artifacts).toEqual(first.artifacts);
      expect(second.plan.services[web.name]).toMatchObject({
        artifact: first.plan.services[web.name]?.artifact,
        environment: { SSH_AUTH_SOCK: "/run/lando/ssh-agent/agent.sock" },
        mounts: [...web.mounts, overlay],
      });
    });
  });

  test("an operation keeps the images of two apps' services with one name apart", async () => {
    await withTempUserRoots(async () => {
      const source = (app: string): ServicePlan =>
        makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref: `${app}/web:1` } });
      const appOf = (app: string): AppPlan =>
        makeAppPlanFixture({
          ...plan,
          id: AppId.make(app),
          services: { [web.name]: source(app) },
          primaryService: undefined,
        });
      const { images, events } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* (yield* EventService).subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            const image = Effect.fnUntraced(function* (app: string) {
              const { plan: built } = yield* orchestrator.build(appOf(app));
              return built.services[web.name]?.artifact;
            });
            const first = [yield* image("user"), yield* image("global")];
            yield* Queue.clear(queue);
            return { images: [...first, yield* image("user")], events: yield* Queue.clear(queue) };
          }),
        ).pipe(withOperationImages, Effect.provide(layer())),
      );

      expect(images).toMatchObject([{ ref: "user/web:1" }, { ref: "global/web:1" }, { ref: "user/web:1" }]);
      expect(events).toEqual([]);
    });
  });

  test("rebuild builds under the start build key when refresh falls back to the local base", async () => {
    await withTempUserRoots(async () => {
      const derived: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [
              {
                id: "service-lando.php:prerequisites",
                phase: "build",
                command: "true",
                buildKeyInputs: { aptPackages: { unzip: "1" }, extensions: ["gd"] },
              },
            ],
          },
        },
      });
      const scratchPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-refresh-offline"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-refresh-offline" } },
        slug: "scratch-refresh-offline",
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const failure = new ProviderInternalError({
        providerId: "test",
        operation: "pullArtifact",
        message: "registry unavailable",
        remediation: "Retry when the registry is reachable.",
      });
      let refreshing = false;
      const builds: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true, artifactBuild: true },
        pullArtifact: (spec: ArtifactPullSpec) => {
          if (refreshing && spec.policy !== "never") return Effect.fail(failure);
          return Effect.succeed({ providerId, ref: spec.ref, digest: "sha256:local" });
        },
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.sync(() => {
            builds.push(spec.buildKey);
            return { providerId, ref: `php-derived:${builds.length}`, digest: "sha256:derived-1" };
          }),
      };
      const commandWarnings = makeCommandWarnings();

      const result = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            const first = yield* orchestrator.build(scratchPlan);
            refreshing = true;
            const rebuilt = yield* orchestrator.build(scratchPlan, { refresh: true });
            return { first, rebuilt, warnings: yield* commandWarnings.list };
          }),
        ).pipe(Effect.provideService(CommandWarnings, commandWarnings), Effect.provide(layer(provider))),
      );

      // A rebuild always dispatches; the local fallback resolves the same base, so the key is unchanged.
      expect(builds).toHaveLength(2);
      expect(builds[1]).toBe(builds[0]);
      expect(result.first.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:1",
        digest: "sha256:derived-1",
        origin: "build",
      });
      expect(result.rebuilt.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-1",
        origin: "build",
      });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]?.code).toBe("LANDO_ARTIFACT_REFRESH_FAILED");
    });
  });

  test("uses the local artifact and publishes one redacted warning when refresh fails", async () => {
    // Given
    const ref = "debian:12.11-slim";
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref } }) },
      primaryService: plan.primaryService,
    });
    const failure = new ProviderInternalError({
      providerId: "test",
      operation: "pullArtifact",
      message: "registry unavailable topsecret",
      remediation:
        "Re-run the command after checking `test` logs for the `pullArtifact` failure; if it persists, report the error with that operation name.",
    });
    const pulls: ArtifactPullSpec[] = [];
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: ArtifactPullSpec) => {
        pulls.push(spec);
        return spec.policy === "never"
          ? Effect.succeed({ providerId, ref, digest: "sha256:local" })
          : Effect.fail(failure);
      },
    };

    // When
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventService;
          const queue = yield* events.subscribeQueue;
          const builder = yield* BuildOrchestrator;
          const built = yield* builder.build(artifactPlan, { refresh: true });
          return { built, events: [...(yield* Queue.clear(queue))] };
        }),
      ).pipe(Effect.provide(layerWithRedaction(provider, redactionLayer))),
    );

    // Then
    expect(result.built.plan.services[web.name]?.artifact).toEqual({
      kind: "ref",
      ref,
      digest: "sha256:local",
    });
    expect(pulls).toEqual([
      { ref, policy: "always" },
      { ref, policy: "never" },
    ]);
    const warnings = result.events.filter((event) => event._tag === "message.warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.body).toContain(ref);
    expect(warnings[0]?.body).toContain(web.name);
    expect(warnings[0]?.body).not.toContain("topsecret");
    expect(DateTime.isDateTime(warnings[0]?.timestamp)).toBe(true);
  });

  test("records a structured warning and publishes it as one coded event", async () => {
    // Given
    const ref = "debian:12.11-slim";
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref } }) },
      primaryService: plan.primaryService,
    });
    const failure = new ProviderInternalError({
      providerId: "test",
      operation: "pullArtifact",
      message: "registry unavailable topsecret",
      remediation:
        "Re-run the command after checking `test` logs for the `pullArtifact` failure; if it persists, report the error with that operation name.",
    });
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: ArtifactPullSpec) =>
        spec.policy === "never" ? Effect.succeed({ providerId, ref }) : Effect.fail(failure),
    };
    const commandWarnings = makeCommandWarnings();

    // When
    const events = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventService = yield* EventService;
          const queue = yield* eventService.subscribeQueue;
          const builder = yield* BuildOrchestrator;
          yield* builder.build(artifactPlan, { refresh: true });
          return [...(yield* Queue.clear(queue))];
        }),
      ).pipe(
        Effect.provideService(CommandWarnings, commandWarnings),
        Effect.provide(layerWithRedaction(provider, redactionLayer)),
      ),
    );

    // Then
    const warnings = await Effect.runPromise(commandWarnings.list);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_ARTIFACT_REFRESH_FAILED",
      context: { service: web.name, artifact: ref, cause: "ProviderInternalError" },
    });
    expect(warnings[0]?.message).not.toContain("topsecret");
    const warned = events.filter((event) => event._tag === "message.warn");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({
      code: "LANDO_ARTIFACT_REFRESH_FAILED",
      context: { service: web.name, artifact: ref, cause: "ProviderInternalError" },
    });
  });

  test.each([false, true])("preserves the pull failure for refresh=%s", async (refresh) => {
    // Given
    const ref = "debian:12.11-slim";
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref } }) },
      primaryService: plan.primaryService,
    });
    const failure = new ProviderInternalError({
      providerId: "test",
      operation: "pullArtifact",
      message: "registry unavailable",
      remediation:
        "Re-run the command after checking `test` logs for the `pullArtifact` failure; if it persists, report the error with that operation name.",
    });
    const localFailure = new ProviderInternalError({
      providerId: "test",
      operation: "pullArtifact",
      message: "local copy missing",
      remediation:
        "Re-run the command after checking `test` logs for the `pullArtifact` failure; if it persists, report the error with that operation name.",
    });
    const pulls: ArtifactPullSpec[] = [];
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: ArtifactPullSpec) => {
        pulls.push(spec);
        return Effect.fail(spec.policy === "never" ? localFailure : failure);
      },
    };

    // When
    const error = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (builder) =>
        builder.build(artifactPlan, refresh ? { refresh: true } : undefined),
      ).pipe(Effect.flip, Effect.provide(layer(provider))),
    );

    // Then
    expect(error).toBe(failure);
    expect(pulls).toEqual(
      refresh
        ? [
            { ref, policy: "always" },
            { ref, policy: "never" },
          ]
        : [{ ref, policy: "missing" }],
    );
  });

  test.each(["defect", "interrupt"] as const)("propagates refresh %s", async (kind) => {
    // Given
    const ref = "debian:12.11-slim";
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref } }) },
      primaryService: plan.primaryService,
    });
    const pulls: ArtifactPullSpec[] = [];
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: ArtifactPullSpec) => {
        pulls.push(spec);
        return kind === "defect" ? Effect.die("pull defect") : Effect.interrupt;
      },
    };

    // When
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(BuildOrchestrator, (builder) => builder.build(artifactPlan, { refresh: true })).pipe(
        Effect.provide(layer(provider)),
      ),
    );

    // Then
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(kind === "defect" ? Cause.hasDies(exit.cause) : Cause.hasInterrupts(exit.cause)).toBe(true);
    }
    expect(pulls).toEqual([{ ref, policy: "always" }]);
  });

  test("keeps planned artifact digest when artifactPull returns no digest", async () => {
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        [web.name]: makeServicePlanFixture({
          ...web,
          artifact: { kind: "ref", ref: "debian:12.11-slim", digest: "sha256:planned" },
        }),
      },
      primaryService: plan.primaryService,
    });
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: { readonly ref: string }) => Effect.succeed({ providerId, ref: spec.ref }),
    };

    const builtPlan = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(artifactPlan)).pipe(
        Effect.provide(layer(provider)),
      ),
    );

    expect(builtPlan.plan.services[web.name]?.artifact).toEqual({
      kind: "ref",
      ref: "debian:12.11-slim",
      digest: "sha256:planned",
    });
  });

  test("uses provider-returned artifact digest over planned digest", async () => {
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        [web.name]: makeServicePlanFixture({
          ...web,
          artifact: { kind: "ref", ref: "debian:12.11-slim", digest: "sha256:planned" },
        }),
      },
      primaryService: plan.primaryService,
    });
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: { readonly ref: string }) =>
        Effect.succeed({ providerId, ref: spec.ref, digest: "sha256:provider" }),
    };

    const builtPlan = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(artifactPlan)).pipe(
        Effect.provide(layer(provider)),
      ),
    );

    expect(builtPlan.plan.services[web.name]?.artifact).toEqual({
      kind: "ref",
      ref: "debian:12.11-slim",
      digest: "sha256:provider",
    });
  });

  test("keeps ref-only artifacts local when the provider cannot pull artifacts", async () => {
    const artifactPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        [web.name]: makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref: "debian:12.11-slim" } }),
      },
      primaryService: plan.primaryService,
    });
    const pulls: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: false },
      pullArtifact: (spec: { readonly ref: string }) =>
        Effect.sync(() => {
          pulls.push(spec.ref);
          return { providerId, ref: spec.ref };
        }),
    };

    const builtPlan = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(artifactPlan)).pipe(
        Effect.provide(layer(provider)),
      ),
    );

    expect(pulls).toEqual([]);
    expect(builtPlan.plan.services[web.name]?.artifact).toEqual({ kind: "ref", ref: "debian:12.11-slim" });
  });

  test("redacts build event free-text fields while preserving DateTime timestamps", async () => {
    const secretProviderId = ProviderId.make("test-topsecret");
    const secretService = makeServicePlanFixture({
      ...web,
      name: ServiceName.make("web-topsecret"),
      provider: secretProviderId,
    });
    const secretPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: AppId.make("myapp-topsecret"),
      slug: "myapp-topsecret",
      root: AbsolutePath.make("/srv/topsecret/myapp"),
      provider: secretProviderId,
      services: { [secretService.name]: secretService },
      primaryService: plan.primaryService,
    });
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: () => Effect.succeed({ providerId: secretProviderId, ref: "ok" }),
    };

    const events = await Effect.runPromise(
      Effect.flatMap(EventService, (eventService) =>
        Effect.gen(function* () {
          const subscriber = yield* eventService
            .subscribe("*")
            .pipe(Stream.filter((event) => buildLifecycleEntry(event) !== undefined))
            .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
          yield* Effect.sleep("10 millis");
          yield* Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(secretPlan));
          return yield* Fiber.join(subscriber);
        }),
      ).pipe(Effect.provide(layerWithRedaction(provider, redactionLayer))),
    );

    expect(Array.from(events)).toHaveLength(2);
    for (const event of Array.from(events)
      .map(buildLifecycleDetails)
      .filter((entry) => entry !== undefined)) {
      expect(String(event.appId)).not.toContain("topsecret");
      expect(String(event.appId)).toContain("[redacted]");
      expect(String(event.appRoot)).not.toContain("topsecret");
      expect(String(event.appRoot)).toContain("[redacted]");
      expect(String(event.serviceName)).not.toContain("topsecret");
      expect(String(event.serviceName)).toContain("[redacted]");
      expect(String(event.providerId)).not.toContain("topsecret");
      expect(String(event.providerId)).toContain("[redacted]");
      expect(DateTime.isDateTime(event.timestamp)).toBe(true);
    }
  });

  test("includes env-derived tokens in the build-event redactor", async () => {
    const previousToken = process.env.BUN_AUTH_TOKEN;
    process.env.BUN_AUTH_TOKEN = "envbuildsecret";
    const secretProviderId = ProviderId.make("test-envbuildsecret");
    const secretService = makeServicePlanFixture({
      ...web,
      name: ServiceName.make("web-envbuildsecret"),
      provider: secretProviderId,
    });
    const secretPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      slug: "myapp-envbuildsecret",
      root: AbsolutePath.make("/srv/envbuildsecret/myapp"),
      provider: secretProviderId,
      services: { [secretService.name]: secretService },
      primaryService: plan.primaryService,
    });
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: () => Effect.succeed({ providerId: secretProviderId, ref: "ok" }),
    };
    const envRedactionLayer = Layer.succeed(
      RedactionService,
      RedactionService.of({
        ...makeRedactionService(),
        payloadValues: (options) =>
          Effect.succeed(() => ({ substring: [options?.hostEnv?.BUN_AUTH_TOKEN ?? ""], wholeToken: [] })),
        forProfile: (_profile, options) =>
          Effect.succeed(createRedactor("secrets", { values: [options?.hostEnv?.BUN_AUTH_TOKEN ?? ""] })),
      } satisfies Context.Service.Shape<typeof RedactionService>),
    );

    try {
      const events = await Effect.runPromise(
        Effect.flatMap(EventService, (eventService) =>
          Effect.gen(function* () {
            const subscriber = yield* eventService
              .subscribe("*")
              .pipe(Stream.filter((event) => buildLifecycleEntry(event) !== undefined))
              .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
            yield* Effect.sleep("10 millis");
            yield* Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(secretPlan));
            return yield* Fiber.join(subscriber);
          }),
        ).pipe(Effect.provide(layerWithRedaction(provider, envRedactionLayer))),
      );

      expect(JSON.stringify(Array.from(events))).not.toContain("envbuildsecret");
    } finally {
      if (previousToken === undefined) {
        Reflect.deleteProperty(process.env, "BUN_AUTH_TOKEN");
      } else {
        process.env.BUN_AUTH_TOKEN = previousToken;
      }
    }
  });

  test("resolves the build-event redactor at build time, not layer construction", async () => {
    let profileReads = 0;
    const secretService = makeServicePlanFixture({ ...web, name: ServiceName.make("web-latersecret") });
    const secretPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      slug: "myapp-latersecret",
      root: AbsolutePath.make("/srv/latersecret/myapp"),
      services: { [secretService.name]: secretService },
      primaryService: plan.primaryService,
    });
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: () => Effect.succeed({ providerId, ref: "ok" }),
    };
    const lazyRedactionLayer = Layer.succeed(
      RedactionService,
      RedactionService.of({
        ...makeRedactionService(),
        payloadValues: () => Effect.succeed(() => ({ substring: ["latersecret"], wholeToken: [] })),
        forProfile: () =>
          Effect.sync(() => {
            profileReads += 1;
            return createRedactor("secrets", { values: ["latersecret"] });
          }),
      }),
    );

    const events = await Effect.runPromise(
      Effect.flatMap(EventService, (eventService) =>
        Effect.gen(function* () {
          const orchestrator = yield* BuildOrchestrator;
          expect(profileReads).toBe(0);
          const subscriber = yield* eventService
            .subscribe("*")
            .pipe(Stream.filter((event) => buildLifecycleEntry(event) !== undefined))
            .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
          yield* Effect.sleep("10 millis");
          yield* orchestrator.build(secretPlan);
          return yield* Fiber.join(subscriber);
        }),
      ).pipe(Effect.provide(layerWithRedaction(provider, lazyRedactionLayer))),
    );

    expect(profileReads).toBe(1);
    expect(JSON.stringify(Array.from(events))).not.toContain("latersecret");
  });

  test("skips a warm scratch artifact result without re-running provider work", async () => {
    await withTempUserRoots(async () => {
      const artifactPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-toolbox-first"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-toolbox-first" } },
        slug: "scratch-toolbox-first",
        root: AbsolutePath.make("/tmp/topsecret/scratch-toolbox-first/root"),
        services: {
          [web.name]: makeServicePlanFixture({
            ...web,
            artifact: { kind: "ref", ref: "debian:12.11-slim" },
            environment: { PASSWORD: "topsecret" },
          }),
        },
        primaryService: plan.primaryService,
      });
      const repeatPlan: AppPlan = makeAppPlanFixture({
        ...artifactPlan,
        id: AppId.make("scratch-toolbox-second"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-toolbox-second" } },
        slug: "scratch-toolbox-second",
        root: AbsolutePath.make("/tmp/topsecret/scratch-toolbox-second/root"),
        primaryService: artifactPlan.primaryService,
      });
      const pullCalls: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: (spec: { readonly ref: string }) =>
          Effect.sync(() => {
            pullCalls.push(spec.ref);
            return { providerId, ref: spec.ref, digest: "sha256:current" };
          }),
      };

      const events = await Effect.runPromise(
        Effect.flatMap(EventService, (eventService) =>
          Effect.gen(function* () {
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(artifactPlan);
            const builtRepeat = yield* orchestrator.build(repeatPlan);
            expect(builtRepeat.plan.services[web.name]?.artifact).toEqual({
              kind: "ref",
              ref: "debian:12.11-slim",
              digest: "sha256:current",
            });
            return yield* eventService.query("build-step-skip");
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      const skipEvents = Array.from(events);
      expect(skipEvents).toEqual([
        expect.objectContaining({
          _tag: "build-step-skip",
          eventName: "build-step-skip",
          reason: "up-to-date",
          cached: true,
          serviceName: ServiceName.make("web"),
        }),
      ]);
      expect(pullCalls).toEqual(["debian:12.11-slim", "debian:12.11-slim"]);
      expect(JSON.stringify(skipEvents)).not.toContain("/tmp/topsecret");
      expect(JSON.stringify(skipEvents)).not.toContain("PASSWORD");
      expect(JSON.stringify(skipEvents)).not.toContain("topsecret");
    });
  });

  test("keeps artifact digest on warm scratch artifact cache hits", async () => {
    await withTempUserRoots(async () => {
      const artifactPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-digest-first"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-digest-first" } },
        slug: "scratch-digest-first",
        root: AbsolutePath.make("/tmp/scratch-digest-first/root"),
        services: {
          [web.name]: makeServicePlanFixture({
            ...web,
            artifact: { kind: "ref", ref: "debian:12.11-slim", digest: "sha256:planned" },
          }),
        },
        primaryService: plan.primaryService,
      });
      const repeatPlan: AppPlan = makeAppPlanFixture({
        ...artifactPlan,
        id: AppId.make("scratch-digest-second"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-digest-second" } },
        slug: "scratch-digest-second",
        root: AbsolutePath.make("/tmp/scratch-digest-second/root"),
        primaryService: artifactPlan.primaryService,
      });
      const pullCalls: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: (spec: { readonly ref: string }) =>
          Effect.sync(() => {
            pullCalls.push(spec.ref);
            return { providerId, ref: spec.ref };
          }),
      };

      const builtRepeat = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(artifactPlan);
            return yield* orchestrator.build(repeatPlan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      expect(builtRepeat.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "debian:12.11-slim",
        digest: "sha256:planned",
      });
      expect(pullCalls).toEqual(["debian:12.11-slim", "debian:12.11-slim"]);
    });
  });

  test("rebuilds a warm scratch artifact when its mutable base image digest changes", async () => {
    await withTempUserRoots(async () => {
      // Given
      const derivedService: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "php:8.4-apache-bookworm" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [{ id: "php-extension", phase: "build", command: ["echo", "build"] }],
          },
        },
      });
      const firstPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-base-digest-first"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-base-digest-first" } },
        slug: "scratch-base-digest-first",
        services: { [web.name]: derivedService },
        primaryService: plan.primaryService,
      });
      const repeatPlan: AppPlan = makeAppPlanFixture({
        ...firstPlan,
        id: AppId.make("scratch-base-digest-second"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-base-digest-second" } },
        slug: "scratch-base-digest-second",
        primaryService: firstPlan.primaryService,
      });
      let baseDigest = "sha256:first";
      let builds = 0;
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: (spec: { readonly ref: string }) =>
          Effect.succeed({ providerId, ref: spec.ref, digest: baseDigest }),
        buildArtifact: () =>
          Effect.sync(() => {
            builds += 1;
            return { providerId, ref: `php-derived:${builds}`, digest: `sha256:derived-${builds}` };
          }),
      };

      // When
      const builtRepeat = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(firstPlan);
            baseDigest = "sha256:second";
            return yield* orchestrator.build(repeatPlan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      expect(builds).toBe(2);
      expect(builtRepeat.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-2",
        origin: "build",
      });
    });
  });

  test("marks only an artifact the provider built as produced", async () => {
    // Given a derived service the provider builds and a source-only service it merely acquires.
    const derived: ServicePlan = makeServicePlanFixture({
      ...web,
      artifact: { kind: "ref", ref: "php:8.4-apache-bookworm" },
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [{ id: "php-extension", phase: "build", command: ["echo", "build"] }],
        },
      },
    });
    const sourceOnly: ServicePlan = makeServicePlanFixture({
      ...db,
      artifact: { kind: "ref", ref: "postgres:17" },
    });
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: ArtifactPullSpec) =>
        Effect.succeed({ providerId, ref: spec.ref, digest: `sha256:${spec.ref.length}` }),
      buildArtifact: () => Effect.succeed({ providerId, ref: "lando-build-test-web-key" }),
    };

    // When
    const built = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (orchestrator) =>
        orchestrator.build({ ...plan, services: { [web.name]: derived, [db.name]: sourceOnly } }),
      ).pipe(Effect.provide(layer(provider))),
    );

    // Then
    expect(built.plan.services[web.name]?.artifact).toEqual({
      kind: "ref",
      ref: "lando-build-test-web-key",
      origin: "build",
    });
    expect(built.plan.services[db.name]?.artifact).toEqual({
      kind: "ref",
      ref: "postgres:17",
      digest: "sha256:11",
    });
  });

  const outcomeBuiltService: ServicePlan = makeServicePlanFixture({
    ...web,
    artifact: { kind: "ref", ref: "node:22" },
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [{ id: "artifact:1", phase: "build", command: ["sh", "-c", "true"] }],
      },
    },
  });
  const outcomeProvider = {
    ...TestRuntimeProvider,
    capabilities: { ...TestRuntimeProvider.capabilities, artifactBuild: true, artifactPull: true },
    pullArtifact: (spec: ArtifactPullSpec) =>
      Effect.succeed({ providerId, ref: spec.ref, digest: "sha256:referenced" }),
    buildArtifact: () =>
      Effect.succeed({ providerId, ref: "example.local/built-web:1", digest: "sha256:built" }),
  };
  const referencedWebService: ServicePlan = makeServicePlanFixture({
    ...outcomeBuiltService,
    artifact: { kind: "ref", ref: "redis:7" },
    extensions: {},
  });
  const outcomePlan = (
    id: string,
    name: string,
    services: Readonly<Record<string, ServicePlan>>,
    primaryService: ServicePlan,
  ): AppPlan =>
    makeAppPlanFixture({
      ...plan,
      id: AppId.make(id),
      name,
      slug: name,
      services,
      primaryService: primaryService.name,
    });

  test("scopes artifact outcomes by app when plans share a service name", async () => {
    await withTempUserRoots(async () => {
      const desired = outcomePlan(
        "artifact-user-app",
        "artifact-user",
        { [outcomeBuiltService.name]: outcomeBuiltService },
        outcomeBuiltService,
      );
      const globalPlan = outcomePlan(
        "global",
        "global",
        { [outcomeBuiltService.name]: referencedWebService },
        referencedWebService,
      );
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* BuildOrchestrator;
            return yield* withArtifactOutcomes(
              Effect.gen(function* () {
                const user = yield* orchestrator.build(desired);
                const global = yield* orchestrator.build(globalPlan);
                return { user, global };
              }),
            );
          }),
        ).pipe(Effect.provide(layer(outcomeProvider))),
      );

      expect(result.user.artifacts.get(String(outcomeBuiltService.name))).toEqual({
        ref: "example.local/built-web:1",
        digest: "sha256:built",
        outcome: "built",
      });
      expect(result.global.artifacts.get(String(outcomeBuiltService.name))).toEqual({
        ref: "redis:7",
        digest: "sha256:referenced",
        outcome: "referenced",
      });
      expect(result.user.artifacts).not.toBe(result.global.artifacts);
    });
  });

  test("returns an artifact map snapshot that later builds do not mutate", async () => {
    await withTempUserRoots(async () => {
      const firstPlan = outcomePlan(
        "artifact-snapshot-app",
        "artifact-snapshot",
        { [outcomeBuiltService.name]: outcomeBuiltService },
        outcomeBuiltService,
      );
      const cache: ServicePlan = makeServicePlanFixture({
        ...db,
        name: ServiceName.make("cache"),
        artifact: { kind: "ref", ref: "redis:7" },
      });
      const secondPlan = outcomePlan(firstPlan.id, firstPlan.name, { [cache.name]: cache }, cache);
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* BuildOrchestrator;
            return yield* withArtifactOutcomes(
              Effect.gen(function* () {
                const first = yield* orchestrator.build(firstPlan);
                const snapshotKeys = [...first.artifacts.keys()];
                const snapshotOutcome = first.artifacts.get(String(outcomeBuiltService.name));
                const second = yield* orchestrator.build(secondPlan);
                return { first, second, snapshotKeys, snapshotOutcome };
              }),
            );
          }),
        ).pipe(Effect.provide(layer(outcomeProvider))),
      );

      expect([...result.first.artifacts.keys()]).toEqual([String(outcomeBuiltService.name)]);
      expect(result.snapshotKeys).toEqual([String(outcomeBuiltService.name)]);
      expect(result.first.artifacts.get(String(outcomeBuiltService.name))).toEqual(result.snapshotOutcome);
      expect(result.first.artifacts).not.toBe(result.second.artifacts);
      expect(result.first.artifacts.get(String(cache.name))).toBeUndefined();
    });
  });

  test("reports built, reused, and referenced artifact outcomes with progress from the same outcome", async () => {
    await withTempUserRoots(async () => {
      const builtService = outcomeBuiltService;
      const referencedService: ServicePlan = makeServicePlanFixture({
        ...db,
        artifact: { kind: "ref", ref: "redis:7" },
      });
      const desired: AppPlan = makeAppPlanFixture({
        ...plan,
        services: {
          [builtService.name]: builtService,
          [referencedService.name]: referencedService,
        },
        primaryService: plan.primaryService,
      });
      const observed = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            const first = yield* orchestrator.build(desired);
            const firstEvents = [...(yield* Queue.clear(queue))];
            const second = yield* orchestrator.build(desired);
            const secondEvents = [...(yield* Queue.clear(queue))];
            return { first, second, firstEvents, secondEvents };
          }),
        ).pipe(Effect.provide(layer(outcomeProvider))),
      );
      const summary = (
        events: ReadonlyArray<{ readonly _tag: string; readonly [key: string]: unknown }>,
        service: ServicePlan,
      ) =>
        events.find((event) => event._tag === "task.complete" && event.taskId === String(service.name))
          ?.summary;

      expect(observed.first.artifacts.get(String(builtService.name))).toEqual({
        ref: "example.local/built-web:1",
        digest: "sha256:built",
        outcome: "built",
      });
      expect(observed.first.artifacts.get(String(referencedService.name))).toEqual({
        ref: "redis:7",
        digest: "sha256:referenced",
        outcome: "referenced",
      });
      expect(observed.second.artifacts.get(String(builtService.name))).toEqual({
        ref: "example.local/built-web:1",
        digest: "sha256:built",
        outcome: "reused",
      });
      expect(observed.second.artifacts.get(String(referencedService.name))).toEqual({
        ref: "redis:7",
        digest: "sha256:referenced",
        outcome: "referenced",
      });
      expect(summary(observed.firstEvents, builtService)).toBe("Built web");
      expect(summary(observed.firstEvents, referencedService)).toBe("db image ready");
      expect(
        observed.secondEvents
          .filter((event) => event._tag === "task.complete" && event.disposition === "cached")
          .map((event) => event.taskId),
      ).toEqual([String(builtService.name)]);
      expect(summary(observed.secondEvents, builtService)).toBe("web cached");
      expect(summary(observed.secondEvents, referencedService)).toBe("db image ready");
    });
  });

  test("keeps built when an earlier step of the same invocation built the image activation reuses", async () => {
    await withTempUserRoots(async () => {
      const builtService = outcomeBuiltService;
      const desired = outcomePlan(
        "artifact-preserve-app",
        "artifact-preserve",
        { [builtService.name]: builtService },
        builtService,
      );
      const globalPlan = outcomePlan(
        "global",
        "global",
        { [builtService.name]: referencedWebService },
        referencedWebService,
      );
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            return yield* withArtifactOutcomes(
              Effect.gen(function* () {
                const early = yield* orchestrator.build(desired);
                const global = yield* orchestrator.build(globalPlan);
                const main = yield* orchestrator.build(desired);
                return { early, global, main, events: [...(yield* Queue.clear(queue))] };
              }),
            );
          }),
        ).pipe(Effect.provide(layer(outcomeProvider))),
      );

      expect(result.early.artifacts.get(String(builtService.name))?.outcome).toBe("built");
      expect(result.global.artifacts.get(String(builtService.name))?.outcome).toBe("referenced");
      expect(result.main.artifacts.get(String(builtService.name))?.outcome).toBe("built");
      expect(
        result.events.filter((event) => event._tag === "task.complete").map((event) => event.summary),
      ).toEqual(["Built web", "web image ready", "Built web"]);
    });
  });

  test.each([
    ["reuses a scratch build whose produced image is still present", true, 1],
    ["rebuilds a scratch build whose produced image is gone", false, 2],
  ] as const)("%s", async (_label, imageRetained, expectedBuilds) => {
    await withTempUserRoots(async () => {
      // Given a recorded scratch build of a derived image.
      const derived: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "php:8.4-apache-bookworm" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [{ id: "php-extension", phase: "build", command: ["echo", "build"] }],
          },
        },
      });
      const firstPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-produced-first"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-produced-first" } },
        slug: "scratch-produced-first",
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const repeatPlan: AppPlan = makeAppPlanFixture({
        ...firstPlan,
        id: AppId.make("scratch-produced-second"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-produced-second" } },
        slug: "scratch-produced-second",
        primaryService: firstPlan.primaryService,
      });
      const localImages = new Set<string>();
      const localLookups: string[] = [];
      let builds = 0;
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: (spec: ArtifactPullSpec) => {
          if (spec.policy !== "never")
            return Effect.succeed({ providerId, ref: spec.ref, digest: "sha256:base" });
          localLookups.push(spec.ref);
          return localImages.has(spec.ref)
            ? Effect.succeed({ providerId, ref: spec.ref })
            : Effect.fail(
                new ProviderUnavailableError({
                  providerId: "test",
                  operation: "pullArtifact",
                  message: `Container image ${spec.ref} is not present locally.`,
                  remediation: "Rebuild it.",
                }),
              );
        },
        buildArtifact: () =>
          Effect.sync(() => {
            builds += 1;
            const ref = `php-derived:${builds}`;
            localImages.add(ref);
            return { providerId, ref };
          }),
      };

      // When the produced image is kept or removed before the same build runs again.
      const builtRepeat = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(firstPlan);
            if (!imageRetained) localImages.clear();
            return yield* orchestrator.build(repeatPlan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then the cache hit is honored only for an image that still exists, and stays marked produced.
      expect(builds).toBe(expectedBuilds);
      expect(localLookups).toEqual(["php-derived:1"]);
      expect(builtRepeat.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: `php-derived:${expectedBuilds}`,
        origin: "build",
      });
    });
  });

  test("falls back to planned digest for legacy warm scratch cache hits with the same artifact ref", async () => {
    await withTempUserRoots(async () => {
      const artifactPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-legacy-digest"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-legacy-digest" } },
        slug: "scratch-legacy-digest",
        root: AbsolutePath.make("/tmp/scratch-legacy-digest/root"),
        services: {
          [web.name]: makeServicePlanFixture({
            ...web,
            artifact: { kind: "ref", ref: "debian:12.11-slim", digest: "sha256:planned" },
          }),
        },
        primaryService: plan.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        pullArtifact: () => Effect.die("legacy cache hit should not pull artifacts"),
      };

      const builtPlan = await Effect.runPromise(
        Effect.gen(function* () {
          const stateStore = yield* StateStore;
          const buildKey = yield* buildKeyForService(provider, artifactPlan.services[web.name] ?? web);
          const bucket = yield* openArtifactBuildResults(stateStore);
          yield* recordArtifactBuildResult(bucket, {
            owner: BuildOwner.fromPlan(artifactPlan).key,
            providerId: String(providerId),
            buildKey,
            service: web.name,
            phase: "artifact",
            outcome: "complete",
            durationMs: 1,
            artifactRef: "debian:12.11-slim",
            transcriptPath: AbsolutePath.make("/tmp/legacy-scratch-build.log"),
          });
          const orchestrator = yield* BuildOrchestrator;
          return yield* orchestrator.build(artifactPlan);
        }).pipe(Effect.provide(layer(provider))),
      );

      expect(builtPlan.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "debian:12.11-slim",
        digest: "sha256:planned",
      });
    });
  });

  test("replaces a legacy warm scratch cache entry whose artifact identity is incomplete", async () => {
    await withTempUserRoots(async () => {
      const artifactPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-legacy-different-ref"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-legacy-different-ref" } },
        slug: "scratch-legacy-different-ref",
        root: AbsolutePath.make("/tmp/scratch-legacy-different-ref/root"),
        services: {
          [web.name]: makeServicePlanFixture({
            ...web,
            artifact: { kind: "ref", ref: "debian:12.11-slim", digest: "sha256:planned" },
          }),
        },
        primaryService: plan.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        pullArtifact: () => Effect.die("legacy cache hit should not pull artifacts"),
      };

      const builtPlan = await Effect.runPromise(
        Effect.gen(function* () {
          const stateStore = yield* StateStore;
          const buildKey = yield* buildKeyForService(provider, artifactPlan.services[web.name] ?? web);
          const bucket = yield* openArtifactBuildResults(stateStore);
          yield* recordArtifactBuildResult(bucket, {
            owner: BuildOwner.fromPlan(artifactPlan).key,
            providerId: String(providerId),
            buildKey,
            service: web.name,
            phase: "artifact",
            outcome: "complete",
            durationMs: 1,
            artifactRef: "ubuntu:24.04",
            transcriptPath: AbsolutePath.make("/tmp/legacy-scratch-different-ref-build.log"),
          });
          const orchestrator = yield* BuildOrchestrator;
          return yield* orchestrator.build(artifactPlan);
        }).pipe(Effect.provide(layer(provider))),
      );

      expect(builtPlan.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "debian:12.11-slim",
        digest: "sha256:planned",
      });
    });
  });

  test("skips an identical warm scratch redirect artifact build", async () => {
    await withTempUserRoots(async () => {
      const calls: string[] = [];
      const context = makeProcessTestDir("lando-build-orchestrator-context-");
      await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
      const planWithRedirect: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("scratch-toolbox-redirect-first"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-toolbox-redirect-first" } },
        slug: "scratch-toolbox-redirect-first",
        root: AbsolutePath.make("/tmp/scratch-toolbox-redirect-first/root"),
        services: {
          [web.name]: makeServicePlanFixture({
            ...web,
            artifact: {
              kind: "build",
              context: AbsolutePath.make(context),
              contentHash: "sha256:context-a",
            },
            extensions: {
              "@lando/core/service-features": {
                buildSteps: [
                  {
                    id: "lando-log-redirect:access",
                    phase: "build",
                    command: ["ln", "-sf", "/dev/stdout", "/logs/access.log"],
                  },
                ],
              },
            },
          }),
        },
        primaryService: plan.primaryService,
      });
      const repeatPlan: AppPlan = makeAppPlanFixture({
        ...planWithRedirect,
        id: AppId.make("scratch-toolbox-redirect-second"),
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: "scratch-toolbox-redirect-second" } },
        slug: "scratch-toolbox-redirect-second",
        root: AbsolutePath.make("/tmp/scratch-toolbox-redirect-second/root"),
        primaryService: planWithRedirect.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.sync(() => {
            calls.push(String(spec.service));
            return { providerId, ref: `${spec.service}:test` };
          }),
      };

      await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(planWithRedirect);
            yield* orchestrator.build(repeatPlan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      expect(calls).toEqual(["web"]);
      expect(
        serviceFeatureExtension(Object.values(planWithRedirect.services)[0] ?? web)?.buildSteps,
      ).toHaveLength(1);
    });
  });

  test("rebuilds when redirect build inputs change and retries cached failures", async () => {
    await withTempUserRoots(async () => {
      const calls: string[] = [];
      const context = makeProcessTestDir("lando-build-orchestrator-context-");
      await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
      const planWithRedirect = (commandPath: string): AppPlan =>
        makeAppPlanFixture({
          ...plan,
          id: AppId.make(`scratch-toolbox-${commandPath.replace(/[^a-z0-9]/gi, "-")}`),
          slug: `scratch-toolbox-${commandPath.replace(/[^a-z0-9]/gi, "-")}`,
          root: AbsolutePath.make(`/tmp/scratch-toolbox-${commandPath.replace(/[^a-z0-9]/gi, "-")}/root`),
          services: {
            [web.name]: makeServicePlanFixture({
              ...web,
              artifact: {
                kind: "build",
                context: AbsolutePath.make(context),
                contentHash: "sha256:redirect-context",
              },
              extensions: {
                "@lando/core/service-features": {
                  buildSteps: [
                    {
                      id: "lando-log-redirect:access",
                      phase: "build",
                      command: ["ln", "-sf", "/dev/stdout", commandPath],
                    },
                  ],
                },
              },
            }),
          },
          primaryService: plan.primaryService,
        });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.sync(() => {
            calls.push(String(spec.service));
            return { providerId, ref: `${spec.service}:test` };
          }),
      };

      await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(planWithRedirect("/logs/access.log"));
            yield* orchestrator.build(planWithRedirect("/logs/other.log"));
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      expect(calls).toEqual(["web", "web"]);

      const failure = new ProviderInternalError({
        providerId: "test",
        operation: "pullArtifact",
        message: "pull failed",
        remediation:
          "Re-run the command after checking `test` logs for the `pullArtifact` failure; if it persists, report the error with that operation name.",
      });
      const retryCalls: string[] = [];
      const failingProvider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) => {
          retryCalls.push(String(spec.service));
          return retryCalls.length === 1
            ? Effect.fail(failure)
            : Effect.succeed({ providerId, ref: `${spec.service}:test` });
        },
      };
      await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* Effect.result(orchestrator.build(planWithRedirect("/logs/failure.log")));
            yield* orchestrator.build(planWithRedirect("/logs/failure.log"));
          }),
        ).pipe(Effect.provide(layer(failingProvider))),
      );

      expect(retryCalls).toEqual(["web", "web"]);
      expect(
        serviceFeatureExtension(Object.values(planWithRedirect("/logs/failure.log").services)[0] ?? web)
          ?.buildSteps,
      ).toHaveLength(1);
    });
  });

  const derivedService = (
    overrides: Partial<Pick<ServicePlan, "environment" | "pullPolicy">> = {},
  ): ServicePlan =>
    makeServicePlanFixture({
      ...web,
      artifact: { kind: "ref", ref: "php:8.4-apache-bookworm" },
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [{ id: "php-extension", phase: "build", command: ["echo", "build"] }],
        },
      },
      ...overrides,
    });

  const derivedProvider = () => {
    const calls = { builds: 0 };
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec: ArtifactPullSpec) =>
        spec.policy === "never"
          ? Effect.succeed({ providerId, ref: spec.ref })
          : Effect.succeed({ providerId, ref: spec.ref, digest: "sha256:base" }),
      buildArtifact: () =>
        Effect.sync(() => {
          calls.builds += 1;
          return {
            providerId,
            ref: `php-derived:${calls.builds}`,
            digest: `sha256:derived-${calls.builds}`,
          };
        }),
    };
    return { provider, calls };
  };

  const buildTwice = (provider: RuntimeProviderShape, buildPlan: AppPlan, options?: BuildOptions) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventService = yield* EventService;
          const queue = yield* eventService.subscribeQueue;
          const orchestrator = yield* BuildOrchestrator;
          const first = yield* orchestrator.build(buildPlan);
          const firstEvents = [...(yield* Queue.clear(queue))];
          const second = yield* orchestrator.build(buildPlan, options);
          return { first, second, firstEvents, secondEvents: [...(yield* Queue.clear(queue))] };
        }),
      ).pipe(Effect.provide(layer(provider))),
    );

  test("writes redacted build output to the transcript and publishes task detail", async () => {
    await withTempUserRoots(async () => {
      // Given a build step whose output prints a plan secret.
      const context = await mkdtemp(join(makeLandoPaths().roots.userDataRoot, "build-output-context-"));
      await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
      const built: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: {
          kind: "build",
          context: AbsolutePath.make(context),
          contentHash: "sha256:context",
        },
        environment: { DB_PASSWORD: "build-output-secret" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [{ id: "image", phase: "build", command: ["echo", "build"] }],
          },
        },
      });
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [built.name]: built },
        primaryService: plan.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          (spec.onOutput === undefined
            ? Effect.die("onOutput was not supplied")
            : spec.onOutput("Step 1: build-output-secret\n")
          ).pipe(Effect.as({ providerId, ref: "built:web" })),
      };

      // When
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(buildPlan);
            return [...(yield* Queue.clear(queue))];
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      const start = result.find((event) => event._tag === "task.start");
      if (start?._tag !== "task.start") throw new TypeError("task start event is missing");
      const transcript = await readFile(String(start.transcriptPath), "utf8");
      expect(transcript).toContain("Step 1: [redacted]");
      expect(transcript).not.toContain("build-output-secret");
      const details = result.filter((event) => event._tag === "task.detail");
      expect(details).toHaveLength(1);
      expect(details[0]?.line).toBe("Step 1: [redacted]");
    });
  });

  test("rebuilds an artifact build failure with service, transcript path, and output tail", async () => {
    await withTempUserRoots(async () => {
      // Given a build that prints two lines and then fails.
      const context = await mkdtemp(join(makeLandoPaths().roots.userDataRoot, "build-failure-context-"));
      await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
      const built: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: {
          kind: "build",
          context: AbsolutePath.make(context),
          contentHash: "sha256:context",
        },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [{ id: "image", phase: "build", command: ["echo", "build"] }],
          },
        },
      });
      const providerFailure = new ArtifactBuildError({
        providerId: "test",
        operation: "buildArtifact",
        message: "step failed",
        remediation: "Fix the failing build step.",
      });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          (spec.onOutput === undefined
            ? Effect.die("onOutput was not supplied")
            : spec.onOutput("first line\nsecond line\n")
          ).pipe(Effect.andThen(Effect.fail(providerFailure))),
      };

      // When
      const error = await Effect.runPromise(
        Effect.flip(
          Effect.flatMap(BuildOrchestrator, (orchestrator) =>
            orchestrator.build({ ...plan, services: { [built.name]: built } }),
          ),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      expect(error._tag).toBe("ArtifactBuildError");
      if (error._tag !== "ArtifactBuildError") throw error;
      expect(error).not.toBe(providerFailure);
      expect(error.message).toBe("step failed");
      expect(error.service).toBe("web");
      expect(error.outputTail).toContain("first line");
      expect(error.outputTail).toContain("second line");
      expect(error.transcriptPath).toBeDefined();
      expect(error.remediation).toContain("Fix the failing build step.");
      expect(error.remediation).toContain(String(error.transcriptPath));
      expect(error.remediation).toEndWith('Run "lando logs --build --service web" to print it.');
      const transcript = await readFile(String(error.transcriptPath), "utf8");
      expect(transcript).toContain("first line\nsecond line\n");
      expect(transcript).toContain("Error: step failed");
    });
  });

  test("writes the acquired image reference for an acquisition-only step", async () => {
    await withTempUserRoots(async () => {
      // Given a ref-only service the provider merely acquires.
      const artifactPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: {
          [web.name]: makeServicePlanFixture({ ...web, artifact: { kind: "ref", ref: "debian:12.11-slim" } }),
        },
        primaryService: plan.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: () =>
          Effect.succeed({ providerId, ref: "debian:12.11-slim", digest: "sha256:acquired" }),
      };

      // When
      const events = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(artifactPlan);
            return [...(yield* Queue.clear(queue))];
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      const start = events.find((event) => event._tag === "task.start");
      if (start?._tag !== "task.start") throw new TypeError("task start event is missing");
      expect(await readFile(String(start.transcriptPath), "utf8")).toBe(
        "Using image debian:12.11-slim@sha256:acquired\n",
      );
    });
  });

  const expectCachedStepTranscript = async (appId: string, transcriptExists: boolean) => {
    await withTempUserRoots(async () => {
      // Given a warm scratch result whose recorded transcript may or may not still exist.
      const scratchPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make(appId),
        slug: appId,
        extensions: { [SCRATCH_EXTENSION_KEY]: { id: appId } },
        services: {
          [web.name]: makeServicePlanFixture({
            ...web,
            artifact: { kind: "ref", ref: "debian:12.11-slim", digest: "sha256:planned" },
          }),
        },
        primaryService: plan.primaryService,
      });
      const buildsDir = join(makeLandoPaths().roots.userDataRoot, "builds", appId);
      const recorded = AbsolutePath.make(join(buildsDir, "image.log"));
      if (transcriptExists) {
        await mkdir(buildsDir, { recursive: true });
        await writeFile(recorded, "recorded output\n");
      }
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: () => Effect.die("a cached step must not build"),
      };

      // When
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const stateStore = yield* StateStore;
            const buildKey = yield* buildKeyForService(provider, scratchPlan.services[web.name] ?? web);
            const bucket = yield* openArtifactBuildResults(stateStore);
            yield* recordArtifactBuildResult(bucket, {
              owner: BuildOwner.fromPlan(scratchPlan).key,
              providerId: String(providerId),
              buildKey,
              service: web.name,
              phase: "artifact",
              outcome: "complete",
              durationMs: 1,
              artifactRef: "debian:12.11-slim",
              sourceArtifactRef: "debian:12.11-slim",
              sourceArtifactDigest: "sha256:planned",
              transcriptPath: recorded,
            });
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build(scratchPlan);
            return [...(yield* Queue.clear(queue))];
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      const start = result.find((event) => event._tag === "task.start");
      if (start?._tag !== "task.start") throw new TypeError("task start event is missing");
      expect(result.find((event) => event._tag === "task.complete")).not.toHaveProperty("disposition");
      expect(start.transcriptPath).toBe(transcriptExists ? recorded : undefined);
      expect(result.find((event) => event._tag === "build-step-skip")).toMatchObject({ cached: true });
    });
  };

  test("a cached step advertises its recorded transcript and dispatches nothing", async () => {
    await expectCachedStepTranscript("scratch-recorded-transcript", true);
  });

  test("a cached step whose transcript is gone advertises none and still reuses the result", async () => {
    await expectCachedStepTranscript("scratch-missing-transcript", false);
  });

  test("sweeps unreferenced artifact transcripts after a successful phase", async () => {
    await withTempUserRoots(async () => {
      // Given a phase directory left with a stale file and an orphaned service directory.
      const phase = join(
        makeLandoPaths().roots.userDataRoot,
        "builds",
        "owners",
        BuildOwner.fromPlan(plan).key,
        "artifact",
      );
      await mkdir(join(phase, "web"), { recursive: true });
      await mkdir(join(phase, "ghost"), { recursive: true });
      await writeFile(join(phase, "web", "stale.log"), "stale\n");
      await writeFile(join(phase, "ghost", "stale.log"), "stale\n");
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.succeed({ providerId, ref: `${spec.service}:test` }),
      };

      // When
      await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(plan)).pipe(
          Effect.provide(layer(provider)),
        ),
      );

      // Then the transcript the build just recorded stays and everything else goes.
      expect(await Bun.file(join(phase, "web", "stale.log")).exists()).toBe(false);
      const webFiles = await readdir(join(phase, "web"));
      expect(webFiles).toHaveLength(1);
      expect(webFiles[0]).toEndWith(".log");
      await expect(access(join(phase, "ghost"))).rejects.toThrow();
    });
  });

  test("keeps unreferenced artifact transcripts when the phase fails", async () => {
    await withTempUserRoots(async () => {
      // Given a stale transcript and a build that fails.
      const phase = join(
        makeLandoPaths().roots.userDataRoot,
        "builds",
        "owners",
        BuildOwner.fromPlan(plan).key,
        "artifact",
      );
      await mkdir(join(phase, "web"), { recursive: true });
      const stale = join(phase, "web", "stale.log");
      await writeFile(stale, "stale\n");
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: () =>
          Effect.fail(
            new ArtifactBuildError({
              providerId: "test",
              operation: "buildArtifact",
              message: "step failed",
              remediation: "Fix the failing build step.",
            }),
          ),
      };

      // When
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(plan)).pipe(
          Effect.provide(layer(provider)),
        ),
      );

      // Then
      expect(Exit.isFailure(exit)).toBe(true);
      expect(await Bun.file(stale).exists()).toBe(true);
    });
  });

  test("keeps unreferenced artifact transcripts when every step is reused", async () => {
    await withTempUserRoots(async () => {
      // Given a phase that first succeeds and then runs fully from its recorded results.
      const phase = join(
        makeLandoPaths().roots.userDataRoot,
        "builds",
        "owners",
        BuildOwner.fromPlan(plan).key,
        "artifact",
      );
      const stale = join(phase, "web", "stale.log");
      let builds = 0;
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.sync(() => {
            builds += 1;
            return { providerId, ref: `${spec.service}:test` };
          }),
      };

      // When
      await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(plan);
            yield* Effect.promise(() => mkdir(join(phase, "web"), { recursive: true }));
            yield* Effect.promise(() => writeFile(stale, "stale\n"));
            yield* orchestrator.build(plan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      expect(builds).toBe(2);
      expect(await Bun.file(stale).exists()).toBe(true);
    });
  });

  test("keeps the path-only build failure remediation for the global app", async () => {
    await withTempUserRoots(async () => {
      // Given a failing build of the global app.
      const context = await mkdtemp(join(makeLandoPaths().roots.userDataRoot, "global-failure-context-"));
      await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
      const globalPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("global"),
        slug: "global",
        services: {
          [web.name]: makeServicePlanFixture({
            ...web,
            artifact: {
              kind: "build",
              context: AbsolutePath.make(context),
              contentHash: "sha256:context",
            },
          }),
        },
        primaryService: plan.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: () =>
          Effect.fail(
            new ArtifactBuildError({
              providerId: "test",
              operation: "buildArtifact",
              message: "step failed",
              remediation: "Fix the failing build step.",
            }),
          ),
      };

      // When
      const error = await Effect.runPromise(
        Effect.flip(Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(globalPlan))).pipe(
          Effect.provide(layer(provider)),
        ),
      );

      // Then
      expect(error._tag).toBe("ArtifactBuildError");
      if (error._tag !== "ArtifactBuildError") throw error;
      expect(error.remediation).toEndWith(
        `The full build output for service web is in ${String(error.transcriptPath)}.`,
      );
      expect(error.remediation).not.toContain("lando logs --build");
      expect(error.remediation).toBe(error.remediation.trimEnd());
    });
  });

  test("reuses a recorded user artifact build without dispatching provider work", async () => {
    await withTempUserRoots(async () => {
      // Given a user app whose derived artifact build succeeded once.
      const derived = derivedService();
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const { provider, calls } = derivedProvider();

      // When the same plan builds against one state store twice.
      const run = await buildTwice(provider, buildPlan);

      // Then the second build returns the recorded result and advertises its transcript.
      expect(calls.builds).toBe(1);
      expect(run.second.plan).toEqual(run.first.plan);
      expect(run.second.artifacts.get(String(web.name))?.outcome).toBe("reused");
      expect(run.second.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:1",
        digest: "sha256:derived-1",
        origin: "build",
      });
      expect(run.secondEvents.filter((event) => event._tag === "task.detail")).toEqual([]);
      expect(run.secondEvents.find((event) => event._tag === "build-step-skip")).toMatchObject({
        cached: true,
        reason: "up-to-date",
        phase: "artifact",
        serviceName: ServiceName.make("web"),
      });
      expect(
        run.secondEvents.filter((event) => event._tag === "pre-build" || event._tag === "post-build"),
      ).toEqual([]);
      const firstStart = run.firstEvents.find((event) => event._tag === "task.start");
      const secondStart = run.secondEvents.find((event) => event._tag === "task.start");
      if (firstStart?._tag !== "task.start" || secondStart?._tag !== "task.start")
        throw new TypeError("task start event is missing");
      expect(secondStart.transcriptPath).toBe(firstStart.transcriptPath);
    });
  });

  test("dispatches a recorded user artifact build again when refresh is requested", async () => {
    await withTempUserRoots(async () => {
      // Given a user app whose derived artifact build succeeded once.
      const derived = derivedService();
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const { provider, calls } = derivedProvider();

      // When the second build requests a refresh.
      const { second } = await buildTwice(provider, buildPlan, { refresh: true });

      // Then the provider builds again.
      expect(calls.builds).toBe(2);
      expect(second.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-2",
        origin: "build",
      });
    });
  });

  test("dispatches a recorded user artifact build again for pull policy build", async () => {
    await withTempUserRoots(async () => {
      // Given a user app whose derived artifact declares pull_policy: build.
      const derived = derivedService({ pullPolicy: "build" });
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const { provider, calls } = derivedProvider();

      // When the same plan builds twice.
      const { second } = await buildTwice(provider, buildPlan);

      // Then pull_policy: build dispatches the build again.
      expect(calls.builds).toBe(2);
      expect(second.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-2",
        origin: "build",
      });
    });
  });

  test("dispatches a recorded user artifact build again when its produced image is gone", async () => {
    await withTempUserRoots(async () => {
      // Given a user app whose produced image is removed after the first build.
      const derived = derivedService();
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const { provider: availableProvider, calls } = derivedProvider();
      let producedPresent = true;
      const provider = {
        ...availableProvider,
        pullArtifact: (spec: ArtifactPullSpec) => {
          if (spec.policy === "never" && spec.ref.startsWith("php-derived:") && !producedPresent) {
            return Effect.fail(
              new ProviderUnavailableError({
                providerId: "test",
                operation: "pullArtifact",
                message: `Container image ${spec.ref} is not present locally.`,
                remediation: "Rebuild it.",
              }),
            );
          }
          return availableProvider.pullArtifact(spec);
        },
      };

      // When the produced image is gone before the second build.
      const second = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(buildPlan);
            producedPresent = false;
            return yield* orchestrator.build(buildPlan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then the missing image turns the recorded result into a miss.
      expect(calls.builds).toBe(2);
      expect(second.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-2",
        origin: "build",
      });
    });
  });

  test("a failed user artifact build does not suppress the next build", async () => {
    await withTempUserRoots(async () => {
      // Given a user app whose first build fails.
      const derived = derivedService();
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const failure = new ProviderInternalError({
        providerId: "test",
        operation: "buildArtifact",
        message: "first build failed",
        remediation: "Fix the failing build step.",
      });
      let builds = 0;
      const provider = {
        ...derivedProvider().provider,
        buildArtifact: () => {
          builds += 1;
          const attempt = builds;
          return attempt === 1
            ? Effect.fail(failure)
            : Effect.succeed({
                providerId,
                ref: `php-derived:${attempt}`,
                digest: `sha256:derived-${attempt}`,
              });
        },
      };

      // When the same plan builds again after the failure.
      const run = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            const first = yield* Effect.result(orchestrator.build(buildPlan));
            const second = yield* orchestrator.build(buildPlan);
            return { first, second };
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then the failed attempt is not reused.
      expect(run.first._tag).toBe("Failure");
      expect(builds).toBe(2);
      expect(run.second.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-2",
        origin: "build",
      });
    });
  });

  test("reuses a recorded user acquisition-only result without re-running the provider build", async () => {
    await withTempUserRoots(async () => {
      // Given a user app whose acquisition-only step resolved an image digest.
      const acquired: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: { kind: "ref", ref: "debian:12.11-slim" },
      });
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: acquired },
        primaryService: plan.primaryService,
      });
      const provider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: (spec: ArtifactPullSpec) =>
          Effect.succeed({ providerId, ref: spec.ref, digest: "sha256:acquired" }),
        buildArtifact: () => Effect.die("an acquisition-only step must not build"),
      };

      // When the same plan builds twice against one state store.
      const run = await buildTwice(provider, buildPlan);

      // Then the recorded digest is reused.
      expect(run.second).toEqual(run.first);
      expect(run.second.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "debian:12.11-slim",
        digest: "sha256:acquired",
      });
      expect(run.secondEvents.find((event) => event._tag === "build-step-skip")).toMatchObject({
        cached: true,
        reason: "up-to-date",
        phase: "artifact",
      });
      expect(
        run.secondEvents.filter((event) => event._tag === "pre-build" || event._tag === "post-build"),
      ).toEqual([]);
    });
  });

  test("reuses a user artifact when only container settings change", async () => {
    await withTempUserRoots(async () => {
      // Given the same user app with a changed environment, command, and working directory.
      const firstPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derivedService({ environment: { RUNTIME_SETTING: "one" } }) },
        primaryService: plan.primaryService,
      });
      const changed: ServicePlan = makeServicePlanFixture({
        ...derivedService({ environment: { RUNTIME_SETTING: "two" } }),
        command: ["apache2-foreground", "-X"],
        workingDirectory: PortablePath.make("/srv"),
      });
      const secondPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: changed },
        primaryService: plan.primaryService,
      });
      const { provider, calls } = derivedProvider();

      // When the changed plan builds against the same state store.
      const second = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(firstPlan);
            return yield* orchestrator.build(secondPlan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then the image is reused and the service keeps its new container settings.
      expect(calls.builds).toBe(1);
      expect(second.plan.services[web.name]).toMatchObject({
        environment: { RUNTIME_SETTING: "two" },
        command: ["apache2-foreground", "-X"],
        workingDirectory: "/srv",
        artifact: { kind: "ref", ref: "php-derived:1", digest: "sha256:derived-1", origin: "build" },
      });
    });
  });

  test("dispatches a user artifact build again when its build key changes", async () => {
    await withTempUserRoots(async () => {
      // Given the same user app described with a different image build step.
      const withStep = (command: ReadonlyArray<string>): ServicePlan =>
        makeServicePlanFixture({
          ...derivedService(),
          extensions: {
            "@lando/core/service-features": {
              buildSteps: [{ id: "php-extension", phase: "build", command }],
            },
          },
        });
      const firstPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: withStep(["echo", "one"]) },
        primaryService: plan.primaryService,
      });
      const secondPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: withStep(["echo", "two"]) },
        primaryService: plan.primaryService,
      });
      const { provider, calls } = derivedProvider();

      // When the changed plan builds against the same state store.
      const second = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(firstPlan);
            return yield* orchestrator.build(secondPlan);
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then the changed build key is a miss.
      expect(calls.builds).toBe(2);
      expect(second.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:2",
        digest: "sha256:derived-2",
        origin: "build",
      });
    });
  });

  test("redacts proxy credentials carried in artifact build args", async () => {
    await withTempUserRoots(async () => {
      // Given a build arg pair that carries proxy userinfo, not a secret-named value.
      const context = await mkdtemp(join(makeLandoPaths().roots.userDataRoot, "build-args-context-"));
      await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
      const built: ServicePlan = makeServicePlanFixture({
        ...web,
        artifact: {
          kind: "build",
          context: AbsolutePath.make(context),
          contentHash: "sha256:context",
          args: { HTTP_PROXY: "http://arguser:argpass-hunter2@127.0.0.1:3128" },
        },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [{ id: "image", phase: "build", command: ["echo", "build"] }],
          },
        },
      });
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          (spec.onOutput === undefined
            ? Effect.die("onOutput was not supplied")
            : spec.onOutput("argpass-hunter2 http://arguser:argpass-hunter2@127.0.0.1:3128\n")
          ).pipe(Effect.as({ providerId, ref: "built:web" })),
      };

      // When
      const events = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const orchestrator = yield* BuildOrchestrator;
            yield* orchestrator.build({ ...plan, services: { [built.name]: built } });
            return [...(yield* Queue.clear(queue))];
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then
      const start = events.find((event) => event._tag === "task.start");
      if (start?._tag !== "task.start") throw new TypeError("task start event is missing");
      const transcript = await readFile(String(start.transcriptPath), "utf8");
      expect(transcript).toContain("[redacted]");
      expect(transcript).not.toContain("argpass-hunter2");
      expect(transcript).not.toContain("arguser");
    });
  });
  test("redacts a host proxy credential from a provider build failure", async () => {
    await withTempUserRoots(async () => {
      // Given the host proxy carries credentials the provider echoes.
      const password = "host-proxy-hunter2";
      const username = "hostproxyuser";
      const previousProxy = process.env.HTTPS_PROXY;
      process.env.HTTPS_PROXY = `http://${username}:${password}@127.0.0.1:3128`;
      try {
        const failure = new ProviderUnavailableError({
          providerId: "test",
          operation: "buildArtifact",
          message: `proxy rejected ${password} for ${username}`,
          remediation: "Check the proxy configuration and retry.",
        });
        const provider = {
          ...TestRuntimeProvider,
          buildArtifact: () => Effect.fail(failure),
        };

        // When
        const error = await Effect.runPromise(
          Effect.flip(
            Effect.flatMap(BuildOrchestrator, (orchestrator) =>
              orchestrator.build({ ...plan, services: { [web.name]: web } }),
            ),
          ).pipe(Effect.provide(layer(provider))),
        );

        // Then
        expect(error._tag).toBe("ProviderUnavailableError");
        if (error._tag !== "ProviderUnavailableError") throw error;
        expect(error.message).not.toContain(password);
        expect(error.message).not.toContain(username);
        expect(error.message).toBe("proxy rejected [redacted] for [redacted]");
        expect(error.operation).toBe("buildArtifact");
        expect(error.remediation).toBe(failure.remediation);
      } finally {
        if (previousProxy === undefined) Reflect.deleteProperty(process.env, "HTTPS_PROXY");
        else process.env.HTTPS_PROXY = previousProxy;
      }
    });
  });

  test("a newer failed refresh hides an earlier recorded success", async () => {
    await withTempUserRoots(async () => {
      // Given a user app whose derived artifact build succeeded once.
      const derived = derivedService();
      const buildPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { [web.name]: derived },
        primaryService: plan.primaryService,
      });
      const failure = new ProviderInternalError({
        providerId: "test",
        operation: "buildArtifact",
        message: "refresh build failed",
        remediation: "Fix the failing build step.",
      });
      let builds = 0;
      const provider = {
        ...derivedProvider().provider,
        buildArtifact: () => {
          builds += 1;
          if (builds === 2) return Effect.fail(failure);
          return Effect.succeed({
            providerId,
            ref: `php-derived:${builds}`,
            digest: `sha256:derived-${builds}`,
          });
        },
      };

      // When the plan succeeds, rebuilds with refresh and fails, then builds plainly again.
      const { refresh, third } = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (orchestrator) =>
          Effect.gen(function* () {
            yield* orchestrator.build(buildPlan);
            const refresh = yield* Effect.result(orchestrator.build(buildPlan, { refresh: true }));
            const third = yield* orchestrator.build(buildPlan);
            return { refresh, third };
          }),
        ).pipe(Effect.provide(layer(provider))),
      );

      // Then the newer failure hides the older success and the provider builds again.
      expect(refresh).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "ProviderInternalError",
          operation: "buildArtifact",
          message: "refresh build failed",
        },
      });
      expect(builds).toBe(3);
      expect(third.plan.services[web.name]?.artifact).toEqual({
        kind: "ref",
        ref: "php-derived:3",
        digest: "sha256:derived-3",
        origin: "build",
      });
    });
  });

  test("reusing an older artifact key moves it to the newest position", async () => {
    await withTempUserRoots(async () => {
      // Given a recorded key for this plan that precedes a newer recorded key of the same identity.
      const store = makeTestStateStore();
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          spec.service === web.name
            ? Effect.die("a reused step must not build")
            : Effect.succeed({ providerId, ref: `${spec.service}:test` }),
      };
      const buildKey = await Effect.runPromise(buildKeyForService(provider, web));
      const root = makeLandoPaths().roots.userDataRoot;
      const directory = join(root, "builds", "owners", BuildOwner.fromPlan(plan).key, "artifact", "web");
      const olderPath = join(directory, `${buildKey}.log`);
      const newerPath = join(directory, "newer.log");
      await mkdir(directory, { recursive: true });
      await writeFile(olderPath, "version 6\n");
      await writeFile(newerPath, "version 7\n");
      const injected = Layer.succeed(StateStore, store.service);

      // When the plan reuses the older key.
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const stateStore = yield* StateStore;
          const bucket = yield* openArtifactBuildResults(stateStore);
          yield* recordArtifactBuildResult(bucket, {
            owner: BuildOwner.fromPlan(plan).key,
            providerId: String(providerId),
            buildKey,
            service: web.name,
            phase: "artifact",
            outcome: "complete",
            durationMs: 1,
            artifactRef: "web:test",
            transcriptPath: AbsolutePath.make(olderPath),
          });
          yield* recordArtifactBuildResult(bucket, {
            owner: BuildOwner.fromPlan(plan).key,
            providerId: String(providerId),
            buildKey: "newer-key",
            service: web.name,
            phase: "artifact",
            outcome: "complete",
            durationMs: 1,
            artifactRef: "web:newer",
            transcriptPath: AbsolutePath.make(newerPath),
          });
          const built = yield* (yield* BuildOrchestrator).build(plan);
          const entries = (yield* bucket.get)?.results ?? [];
          return { artifact: built.plan.services[web.name]?.artifact, entries };
        }).pipe(Effect.provide(layer(provider, injected))),
      );

      // Then the reused key is last, so the next rotation and `logs --build` see it as current.
      expect(result.artifact).toMatchObject({ ref: "web:test" });
      expect(
        result.entries.filter((entry) => entry.service === web.name).map((entry) => entry.buildKey),
      ).toEqual(["newer-key", buildKey]);
    });
  });

  test("a warm artifact start updates last use without replacing the produced artifact", async () => {
    await withTempUserRoots(async () => {
      // Given a plan whose artifact results are already recorded.
      const store = makeTestStateStore();
      const injected = Layer.succeed(StateStore, store.service);
      const provider = {
        ...TestRuntimeProvider,
        buildArtifact: (spec: ArtifactBuildRequest) =>
          Effect.succeed({ providerId, ref: `${spec.service}:test` }),
      };

      // When a second, fully reused build runs.
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const stateStore = yield* StateStore;
          const bucket = yield* openArtifactBuildResults(stateStore);
          const orchestrator = yield* BuildOrchestrator;
          yield* orchestrator.build(plan);
          yield* bucket.update((index) => ({
            results: (index?.results ?? []).map((entry) => ({
              ...entry,
              completedAt: DateTime.makeUnsafe("2000-01-01T00:00:00Z"),
            })),
            claims: index?.claims ?? [],
          }));
          const before = yield* bucket.get;
          yield* orchestrator.build(plan);
          const after = yield* bucket.get;
          return { before, after };
        }).pipe(Effect.provide(layer(provider, injected))),
      );

      // Services reuse their results concurrently and a reused entry moves last, so only each
      // service's produced ref is stable, not the order across services.
      const refs = (index: typeof result.before) =>
        (index?.results ?? []).map((entry) => entry.artifactRef).sort();
      expect(result.before).not.toBeNull();
      expect(refs(result.after)).toEqual(refs(result.before));
      expect(result.after?.results.map((entry) => DateTime.toEpochMillis(entry.completedAt))).not.toEqual(
        result.before?.results.map((entry) => DateTime.toEpochMillis(entry.completedAt)),
      );
    });
  });
});
