import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { AbsolutePath, type BuildSecretPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  type ArtifactBuildRequest,
  BuildOrchestrator,
  PathsService,
  RuntimeProviderRegistry,
  SecretStore,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Redacted } from "effect";
import { FOLDER_NAMED_PLAN_EXTENSION_KEY } from "../../src/planner/naming.ts";
import * as BuildOrchestratorLayer from "../../src/services/build-orchestrator.ts";
import * as EnvironmentValueResolverLayer from "../../src/services/environment-value-resolver.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const providerId = ProviderId.make("test");
const web = ServiceName.make("web");
const worker = ServiceName.make("worker");
const secret = (reference: string, fields: Partial<BuildSecretPlan> = {}): BuildSecretPlan => ({
  name: "npm",
  id: "npm",
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "value", value: { _tag: "SecretRef", reference } },
  ...fields,
});
const planWith = (buildSecret: BuildSecretPlan, services = [web]) =>
  makeAppPlanFixture({
    provider: providerId,
    services: Object.fromEntries(
      services.map((name) => [
        name,
        makeServicePlanFixture({
          name,
          provider: providerId,
          artifact: { kind: "ref", ref: `alpine:${name}`, digest: `sha256:${"a".repeat(64)}` },
          buildSecrets: [buildSecret],
          extensions: {
            "@lando/core/service-features": {
              buildSteps: [{ id: "authored-artifact:1", phase: "build", command: "npm ci" }],
            },
          },
        }),
      ]),
    ),
  });

test.each<
  [
    label: string,
    first: string,
    second: string,
    source: "app" | "absolute" | "environment",
    shared: boolean,
    folderNamed: boolean,
  ]
>([
  ["copies of one app share a project file", "shop", "shop", "app", true, false],
  ["two apps never share a project file at the same path", "shop", "blog", "app", false, false],
  ["two apps named by like-named folders never share a project file", "web", "web", "app", false, true],
  ["an absolute path names one host's file", "shop", "shop", "absolute", false, false],
  ["two apps share a host variable", "shop", "blog", "environment", true, false],
])("an image built with a secret: %s", async (_label, first, second, kind, shared, folderNamed) => {
  const { run, builds } = setup();
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-build-secret-roots-")));
  try {
    for (const [directory, name] of [
      ["one", first],
      ["two", second],
    ] as const) {
      const path = AbsolutePath.make(join(root, directory, "token"));
      await Bun.write(path, `token of ${directory}`);
      const source: BuildSecretPlan["source"] =
        kind === "environment"
          ? { kind, variable: "PATH" }
          : { kind: "file", path, ...(kind === "app" ? { relativeTo: "app" } : {}) };
      const plan = planWith(secret("UNUSED", { source }));
      await run(
        build({
          ...plan,
          name,
          root: AbsolutePath.make(join(root, directory)),
          ...(folderNamed ? { extensions: { [FOLDER_NAMED_PLAN_EXTENSION_KEY]: true } } : {}),
        }),
      );
    }
    expect(builds).toHaveLength(shared ? 1 : 2);
    expect(new Set(builds.map(({ buildKey }) => buildKey)).size).toBe(builds.length);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const setup = (options: { readonly resolver?: boolean } = {}) => {
  const values = new Map([
    ["NPM_TOKEN", "first-build-secret"],
    ["OTHER_TOKEN", "other-build-secret"],
  ]);
  const lookups: string[] = [];
  const builds: ArtifactBuildRequest[] = [];
  const provider = {
    ...TestRuntimeProvider,
    buildArtifact: (request: ArtifactBuildRequest) =>
      Effect.gen(function* () {
        builds.push(request);
        for (const { content } of request.secrets ?? [])
          yield* request.onOutput?.(`token is ${new TextDecoder().decode(Redacted.value(content))}\n`) ??
            Effect.void;
        return { providerId, ref: request.ref };
      }),
  };
  const base = Layer.mergeAll(
    LandoEventService.layer,
    RedactionService.layer,
    Layer.succeed(PathsService, makeLandoPaths()),
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(SecretStore, {
      id: "test",
      get: (name) =>
        Effect.sync(() => {
          lookups.push(name);
          return values.get(name) ?? "";
        }),
      has: () => Effect.succeed(true),
      list: Effect.die("Never lists the store"),
    }),
  );
  const services =
    options.resolver === false ? base : EnvironmentValueResolverLayer.layer.pipe(Layer.provideMerge(base));
  const run = <A, E>(effect: Effect.Effect<A, E, BuildOrchestrator>) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(BuildOrchestratorLayer.layer.pipe(Layer.provideMerge(services)))),
    );
  return { run, values, lookups, builds };
};
const build = (plan: ReturnType<typeof planWith>) =>
  Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(plan));

test("build secrets are read only for an image that is built, and a rotated value builds nothing", async () => {
  const { run, values, lookups, builds } = setup();
  await run(
    Effect.gen(function* () {
      yield* build(planWith(secret("NPM_TOKEN")));
      values.set("NPM_TOKEN", "rotated-build-secret");
      yield* build(planWith(secret("NPM_TOKEN")));
    }),
  );
  expect(lookups).toEqual(["NPM_TOKEN"]);
  expect(builds).toHaveLength(1);
  expect(builds[0]?.secrets).toMatchObject([{ id: "npm", uid: 0, gid: 0, mode: 0o444 }]);
  // Neither the request's plain fields nor the receipt-bound key carry the value.
  expect(JSON.stringify(builds)).not.toContain("first-build-secret");
});

test.each([
  ["reference", secret("OTHER_TOKEN")],
  ["id", secret("NPM_TOKEN", { id: "other" })],
  ["mode", secret("NPM_TOKEN", { mode: 0o400 })],
  ["host variable", secret("NPM_TOKEN", { source: { kind: "environment", variable: "PATH" } })],
])("a changed secret %s builds the image again", async (_label, changed) => {
  const { run, builds } = setup();
  await run(Effect.andThen(build(planWith(secret("NPM_TOKEN"))), build(planWith(changed))));
  expect(builds).toHaveLength(2);
  expect(builds[0]?.buildKey).not.toBe(builds[1]?.buildKey);
});

test("services built together share one read of a secret", async () => {
  const { run, lookups, builds } = setup();
  await run(build(planWith(secret("NPM_TOKEN"), [web, worker])));
  expect(builds).toHaveLength(2);
  expect(lookups).toEqual(["NPM_TOKEN"]);
});

test("build output that prints a secret is masked in the transcript", async () => {
  const { run } = setup();
  await run(build(planWith(secret("NPM_TOKEN"))));
  const root = makeLandoPaths().roots.userDataRoot;
  const texts = await Promise.all(
    [...new Bun.Glob("**/*").scanSync({ cwd: root, absolute: true, dot: true })].map((path) =>
      readFile(path, "utf8"),
    ),
  );
  expect(texts.some((text) => text.includes("token is [redacted]"))).toBe(true);
  expect(texts.join()).not.toContain("first-build-secret");
});

test("a runtime without a value resolver fails before the build", async () => {
  const { run, builds } = setup({ resolver: false });
  const error = await run(Effect.flip(build(planWith(secret("NPM_TOKEN")))));
  expect(error).toMatchObject({ _tag: "ProviderInternalError", operation: "buildArtifact" });
  expect(builds).toEqual([]);
});
