import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeDockerApiClient } from "@lando/provider-docker";
import { AbsolutePath, AppId, type AppPlan, PortablePath, type ServicePlan } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { providerId, serviceName } from "./support/contract-plan.ts";
import { makeProviderLayer } from "./support/contract-provider-layer.ts";
import { liveDockerEndpoint } from "./support/live-endpoint.ts";

const dockerHost = process.env.LANDO_TEST_DOCKER_SOCKET || undefined;
const run = crypto.randomUUID();
const label = { "dev.lando.test": run };
const contexts: string[] = [];
const idle = ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"];

const dockerfile = [
  "FROM alpine:3.20",
  // Like MinIO's images, this one declares a directory it does not contain.
  "VOLUME /data",
  "ENV DATA_DIR=/data",
  "USER 1000:1000",
  "",
].join("\n");

const live = async () => {
  const api = makeDockerApiClient(liveDockerEndpoint(dockerHost ?? ""));
  const { request } = api;
  if (request === undefined) throw new TypeError("Expected a Docker request client");
  const provider = await Effect.runPromise(
    RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: api }))),
  );
  const images = async () => {
    const filters = encodeURIComponent(JSON.stringify({ label: [`dev.lando.test=${run}`] }));
    const response = await Effect.runPromise(
      request({ method: "GET", path: `/images/json?filters=${filters}` }),
    );
    return JSON.parse(response.body) as ReadonlyArray<{
      readonly Id: string;
      readonly RepoTags: readonly string[];
    }>;
  };
  return { provider, request, images };
};

const planFor = (slug: string, service: ServicePlan): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make(slug),
    name: "Build Volume Ownership",
    slug,
    root: AbsolutePath.make(join(tmpdir(), slug)),
    provider: providerId,
    services: { [serviceName]: service },
    stores: [{ name: `${slug}-data`, scope: "app", kind: "data" }],
    primaryService: undefined,
  });

const volumeService = (artifact: ServicePlan["artifact"], command: string): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "compose",
    provider: providerId,
    user: "1000:1000",
    ...(artifact === undefined ? {} : { artifact }),
    command: idle,
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [{ id: "prepare", phase: "build", user: "root", command }],
      },
    },
  });

const authoredBase = async (): Promise<ServicePlan["artifact"]> => {
  const context = await mkdtemp(join(tmpdir(), "lando-build-volume-"));
  contexts.push(context);
  await writeFile(join(context, "Dockerfile"), dockerfile);
  return { kind: "build", context: AbsolutePath.make(context), spec: PortablePath.make("Dockerfile") };
};

const buildArtifact = (
  provider: Awaited<ReturnType<typeof live>>["provider"],
  plan: AppPlan,
  ref: string,
  onOutput: (text: string) => void = () => undefined,
) => {
  const service = plan.services[serviceName];
  if (service === undefined) throw new Error("fixture service missing");
  return Effect.scoped(
    provider.buildArtifact({
      labels: label,
      app: plan.id,
      service: service.name,
      plan,
      buildKey: ref,
      ref,
      onOutput: (text) => Effect.sync(() => onOutput(text)),
    }),
  );
};

/** Starts the built image on a fresh named volume and reports the tree its planned user finds there. */
const inspectFreshVolume = async (
  provider: Awaited<ReturnType<typeof live>>["provider"],
  slug: string,
  ref: string,
) => {
  const plan = planFor(
    slug,
    makeServicePlanFixture({
      name: serviceName,
      type: "compose",
      provider: providerId,
      user: "1000:1000",
      artifact: { kind: "ref", ref, origin: "build" },
      command: idle,
      mounts: [
        {
          type: "volume",
          store: `${slug}-data`,
          target: PortablePath.make("/data"),
          readOnly: false,
          origin: "authored",
        },
      ],
    }),
  );
  try {
    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    return await Effect.runPromise(
      provider.exec(
        { app: plan.id, service: serviceName, plan },
        {
          command: [
            "sh",
            "-c",
            "stat -c '%u:%g %n' /data /data/bucket /data/bucket/seed && echo written > /data/bucket/new && cat /data/bucket/new",
          ],
        },
      ),
    );
  } finally {
    await Effect.runPromise(
      provider
        .bringDown({ app: plan.id, plan }, { containers: "remove", volumes: true })
        .pipe(Effect.provide(makeTestStateStore().layer)),
    );
  }
};

const ownedTree = {
  exitCode: 0,
  stdout: "1000:1000 /data\n1000:1000 /data/bucket\n1000:1000 /data/bucket/seed\nwritten\n",
  stderr: "",
};

describe("docker derived builds over an inherited VOLUME", () => {
  afterAll(async () => {
    for (const context of contexts) await rm(context, { recursive: true, force: true });
    if (dockerHost === undefined) return;
    const { request, images } = await live();
    for (const image of await images()) {
      await Effect.runPromise(
        request({ method: "DELETE", path: `/images/${encodeURIComponent(image.Id)}?force=true` }),
      );
    }
  });

  test.skipIf(dockerHost === undefined)(
    "the planned user owns the prepared tree on a fresh volume",
    async () => {
      const { provider, images } = await live();
      const slug = `build-volume-${run}`;
      const baseRef = `lando-build-test-${run}-base`;
      const derivedRef = `lando-build-test-${run}-derived`;
      // The step reaches the volume only through the shell, so nothing in its text names /data.
      const prepare = 'cd "$DATA_DIR" && mkdir bucket && echo seed > bucket/seed && chown -R 1000:1000 .';

      // Given an authored Dockerfile base, whose unnamed image the derived build starts from.
      const authored = planFor(slug, volumeService(await authoredBase(), prepare));
      const output: string[] = [];
      await Effect.runPromise(buildArtifact(provider, authored, baseRef, (text) => output.push(text)));
      expect(output.join("")).toContain(prepare);
      expect(await inspectFreshVolume(provider, `${slug}-build`, baseRef)).toEqual(ownedTree);

      // And a referenced base, which already has a name and must keep it.
      const referenced = planFor(
        slug,
        volumeService(
          { kind: "ref", ref: baseRef },
          'cd "$DATA_DIR" && chown -R 1000:1000 . && test -f bucket/seed',
        ),
      );
      await Effect.runPromise(buildArtifact(provider, referenced, derivedRef));
      expect(await inspectFreshVolume(provider, `${slug}-ref`, derivedRef)).toEqual(ownedTree);

      const names = (await images()).flatMap((image) => image.RepoTags ?? []);
      expect(names.toSorted()).toEqual([`${baseRef}:latest`, `${derivedRef}:latest`]);
    },
    240_000,
  );

  test.skipIf(dockerHost === undefined)(
    "a failing step reports its output and exit code and leaves no name behind",
    async () => {
      const { provider, images } = await live();
      const ref = `lando-build-test-${run}-failed`;
      const plan = planFor(
        `build-volume-failed-${run}`,
        volumeService(await authoredBase(), "printf 'st%s\\n' ep-output >&2; exit 7"),
      );
      const output: string[] = [];

      const failure = await Effect.runPromise(
        Effect.flip(buildArtifact(provider, plan, ref, (text) => output.push(text))),
      );

      expect(failure._tag).toBe("ArtifactBuildError");
      expect(failure.message).toMatch(/code: 7\b/u);
      expect(output.join("")).toContain("step-output\n");
      const names = (await images()).flatMap((image) => image.RepoTags ?? []);
      expect(names.filter((name) => name.startsWith(ref))).toEqual([]);
    },
    120_000,
  );
});
