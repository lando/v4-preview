import { expect, test } from "bun:test";
import {
  AppId,
  type AppPlan,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Deferred, Effect, Fiber, Stream } from "effect";
import {
  dockerLifecycleDialect,
  dockerPullDialect,
  libpodLifecycleDialect,
  libpodPullDialect,
} from "../src/dialect.ts";
import { makeDockerApiClient } from "../src/docker/api-client.ts";
import { serviceContainerName } from "../src/plan.ts";
import { makePodmanApiClient } from "../src/podman/api-client.ts";
import { bringUp } from "../src/podman/bring-up.ts";
import { containerHelperTestOptions } from "./support/exec-supervision.ts";
import { withLiveDataRoot } from "./support/live-data-root.ts";
import { acquirePlanImages } from "./support/live-images.ts";

const socket = process.env.LANDO_TEST_PODMAN_SOCKET;
const docker = process.env.LANDO_TEST_DOCKER_SOCKET ?? process.env.DOCKER_HOST;

for (const target of [
  { socket, kind: "lando" },
  { socket: docker, kind: "docker" },
] as const) {
  test.skipIf(target.socket === undefined)(
    `${target.kind}: prepare gates start, skips keep, stops on cancellation, and watches a crash loop through backoff`,
    async () => {
      const provider = ProviderId.make(target.kind);
      if (target.socket === undefined) throw new TypeError("Missing explicit test socket");
      const ctx = { providerId: provider, remediation: "Check the live test runtime.", env: {} };
      const api =
        target.kind === "lando"
          ? makePodmanApiClient(target.socket, ctx)
          : makeDockerApiClient({ host: target.socket, transport: { kind: "socket" } }, ctx);
      const { request, stream } = api;
      if (request === undefined || stream === undefined) throw new TypeError("Missing engine API");
      const dialect = target.kind === "lando" ? libpodLifecycleDialect : dockerLifecycleDialect;
      await withLiveDataRoot({ api, prefix: "lando-depenv-", providerId: provider }, async (root) => {
        const slug = `depenv-${crypto.randomUUID().slice(0, 12)}`;
        const image = "docker.io/library/alpine:3.22";
        const jobName = ServiceName.make("test-env");
        const consumerName = ServiceName.make("consumer");
        const common = {
          provider,
          type: "compose",
          init: true,
          artifact: { kind: "ref", ref: image },
        } satisfies Partial<ServicePlan>;
        const consumer: ServicePlan = makeServicePlanFixture({
          ...common,
          name: consumerName,
          command: ["tail", "-f", "/dev/null"],
          dependsOn: [{ service: jobName, condition: "service_completed_successfully", required: true }],
        });
        const job: ServicePlan = makeServicePlanFixture({
          ...common,
          name: jobName,
          command: ["true"],
          dependsOn: [],
          extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "test", consumers: [consumerName] } },
        });
        const plan: AppPlan = makeExecutableAppPlanFixture({
          id: AppId.make(slug),
          slug,
          name: slug,
          root: root.appRoot,
          identity: root.identityFor(),
          networking: root.networkingFor(slug, [jobName, consumerName], false),
          provider,
          services: { [jobName]: job, [consumerName]: consumer },
        });
        const nativeJob = serviceContainerName(plan, jobName);
        const nativeConsumer = serviceContainerName(plan, consumerName);
        const observe = (name: string) => request({ method: "GET", path: `/containers/${name}/json` });
        const changedCommand = (command: NonNullable<ServicePlan["command"]>): AppPlan =>
          makeAppPlanFixture({
            ...plan,
            services: { ...plan.services, [jobName]: makeServicePlanFixture({ ...job, command }) },
            primaryService: plan.primaryService,
          });
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const helper = yield* containerHelperTestOptions(api);
              const local = yield* request({
                method: "GET",
                path: `/images/${encodeURIComponent(image)}/json`,
              });
              if (local.status === 404)
                yield* Stream.runDrain(
                  stream({ method: "POST", path: `/images/create?fromImage=${encodeURIComponent(image)}` }),
                );
              const watchSlug = `depwatch-${crypto.randomUUID().slice(0, 12)}`;
              const watchDbName = ServiceName.make("db");
              const watchConsumerName = ServiceName.make("consumer");
              const watchPlan: AppPlan = makeExecutableAppPlanFixture({
                id: AppId.make(watchSlug),
                slug: watchSlug,
                name: watchSlug,
                root: root.appRoot,
                identity: root.identityFor(),
                networking: root.networkingFor(watchSlug, [watchDbName, watchConsumerName], false),
                provider,
                services: {
                  [watchDbName]: makeServicePlanFixture({
                    ...common,
                    name: watchDbName,
                    command: [
                      "sh",
                      "-c",
                      "n=$(cat /tmp/depwatch-n 2>/dev/null || echo 0); n=$((n+1)); echo $n > /tmp/depwatch-n; [ $n -ge 8 ] && exit 0; exit 3",
                    ],
                    readiness: {
                      kind: "command",
                      command: ["sh", "-c", "exit 1"],
                      intervalSeconds: 1,
                      timeoutSeconds: 5,
                      retries: 60,
                    },
                    extensions: { compose: { restart: "on-failure" } },
                    dependsOn: [],
                  }),
                  [watchConsumerName]: makeServicePlanFixture({
                    ...common,
                    name: watchConsumerName,
                    command: ["tail", "-f", "/dev/null"],
                    dependsOn: [{ service: watchDbName, condition: "service_healthy", required: true }],
                  }),
                },
              });
              const nativeWatchConsumer = serviceContainerName(watchPlan, watchConsumerName);
              const fresh = changedCommand(["sh", "-c", "echo prepare-failed; exit 23"]);
              yield* acquirePlanImages(fresh, api, {
                ctx,
                dialect: target.kind === "lando" ? libpodPullDialect : dockerPullDialect,
              });
              const failed = yield* Effect.result(bringUp(fresh, { api, ctx, dialect, ...helper }));
              expect(failed).toMatchObject({
                _tag: "Failure",
                failure: {
                  _tag: "ServiceStartError",
                  service: consumerName,
                  logTail: { exitCode: 23, lines: ["prepare-failed"] },
                },
              });
              expect((yield* observe(nativeConsumer)).status).toBe(404);
              yield* bringUp(plan, { api, ctx, dialect, ...helper });
              const stamp = (body: string) => JSON.parse(body).State.StartedAt;
              const first = stamp((yield* observe(nativeJob)).body);
              yield* bringUp(plan, { api, ctx, dialect, ...helper });
              expect(stamp((yield* observe(nativeJob)).body)).toBe(first);
              yield* request({ method: "POST", path: `/containers/${nativeConsumer}/stop` });
              yield* bringUp(plan, { api, ctx, dialect, ...helper });
              expect(stamp((yield* observe(nativeJob)).body)).not.toBe(first);
              yield* request({ method: "POST", path: `/containers/${nativeConsumer}/stop` });
              const waiting = yield* Deferred.make<void>();
              const watched = {
                ...api,
                request: (input: Parameters<typeof request>[0]) =>
                  input.path.includes("/wait")
                    ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(request(input)))
                    : request(input),
              };
              const fiber = yield* Effect.forkScoped(
                bringUp(changedCommand(["tail", "-f", "/dev/null"]), {
                  api: watched,
                  ctx,
                  dialect,
                  ...helper,
                }),
              );
              yield* Deferred.await(waiting);
              yield* Fiber.interrupt(fiber);
              expect(JSON.parse((yield* observe(nativeJob)).body).State.Running).toBe(false);
              expect(JSON.parse((yield* observe(nativeConsumer)).body).State.Running).toBe(false);

              const restarted = yield* Effect.result(bringUp(watchPlan, { api, ctx, dialect, ...helper }));
              expect(restarted).toMatchObject({
                _tag: "Failure",
                failure: {
                  _tag: "ServiceStartError",
                  service: watchConsumerName,
                  message: expect.stringContaining("Dependency db exited with code 0 after 7 restarts."),
                  details: {
                    dependencyExit: {
                      service: watchDbName,
                      gate: "db:healthy",
                      status: "exited",
                      exitCode: 0,
                      restartCount: 7,
                    },
                  },
                },
              });
              expect((yield* observe(nativeWatchConsumer)).status).toBe(404);
            }),
          ),
        );
      });
    },
    90_000,
  );
}
