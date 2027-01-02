import { describe, expect, test } from "bun:test";
import { FailureRoleAnnotation, annotateFailureRole } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type DependencyPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, Context, Effect, Exit, Schema } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { networkOwnershipLabels } from "../src/native-ownership.ts";
import { bringDown, stopAppContainers } from "../src/podman/bring-down.ts";
import { podmanVolumeCreationLabels } from "../src/podman/bring-up.ts";

const provider = ProviderId.make("lando");
const ctx = { providerId: "lando", remediation: "Retry bring-down.", env: {} };

const service = (name: string, dependsOn: readonly DependencyPlan[] = []): ServicePlan =>
  makeServicePlanFixture({ name: ServiceName.make(name), type: "test", provider, dependsOn });

const planOf = (services: readonly ServicePlan[], stores: AppPlan["stores"] = []): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("failure"),
    name: "Failure",
    slug: "failure",
    root: AbsolutePath.make("/failure"),
    provider,
    services: Object.fromEntries(services.map((entry) => [String(entry.name), entry])),
    stores,
  });

const dependsOn = (name: string): DependencyPlan => ({
  service: ServiceName.make(name),
  condition: "service_started",
  required: true,
});

interface FakeOptions {
  readonly stopStatus?: Readonly<Record<string, number>>;
  readonly deleteStatus?: Readonly<Record<string, number>>;
  readonly inspect?: Readonly<Record<string, "exited" | "running">>;
  readonly stopBody?: (serviceName: string) => string;
  readonly deleteBody?: (serviceName: string) => string;
  readonly stopDefect?: string;
  readonly volumes?: ReadonlyArray<{ readonly Name: string; readonly Labels: Record<string, string> }>;
  readonly networkId?: string;
}

const makeFake = (plan: AppPlan, options: FakeOptions = {}) => {
  const requests: EngineHttpRequest[] = [];
  const labelsFor = (serviceName: string) => ({
    "dev.lando.app": plan.id,
    "dev.lando.app-root": plan.root,
    "dev.lando.service": serviceName,
  });
  const serviceOf = (path: string): string | undefined => {
    const match = /^\/containers\/lando-([^/]+)--([^/]+)\/json$/u.exec(path);
    return match?.[2];
  };
  const idService = new Map(
    Object.values(plan.services).map((entry) => [`id-${String(entry.name)}`, String(entry.name)]),
  );
  const api: EngineHttpApi = {
    request: (input) =>
      Effect.gen(function* () {
        requests.push(input);
        if (input.method === "GET" && input.path.startsWith("/containers/json?"))
          return { status: 200, body: "[]" };
        const name = serviceOf(input.path);
        if (input.method === "GET" && name !== undefined)
          return {
            status: 200,
            body: JSON.stringify({ Id: `id-${name}`, Config: { Labels: labelsFor(name) } }),
          };
        const stopMatch = /^\/containers\/([^/?]+)\/stop$/u.exec(input.path);
        if (input.method === "POST" && stopMatch !== null) {
          const id = stopMatch[1] ?? "";
          const serviceName = idService.get(id) ?? "";
          if (options.stopDefect === serviceName) yield* Effect.die(new Error("stop defect"));
          const status = options.stopStatus?.[serviceName] ?? 204;
          return { status, body: options.stopBody?.(serviceName) ?? "" };
        }
        const inspectMatch = /^\/containers\/([^/?]+)\/json$/u.exec(input.path);
        if (input.method === "GET" && inspectMatch !== null) {
          const id = inspectMatch[1] ?? "";
          const state = options.inspect?.[idService.get(id) ?? ""] ?? "exited";
          return {
            status: 200,
            body: JSON.stringify({
              State:
                state === "running"
                  ? { Status: "running", Running: true, ExitCode: 0 }
                  : { Status: "exited", Running: false, ExitCode: 0 },
            }),
          };
        }
        const deleteMatch = /^\/containers\/([^/?]+)\?/u.exec(input.path);
        if (input.method === "DELETE" && deleteMatch !== null) {
          const serviceName = idService.get(deleteMatch[1] ?? "") ?? "";
          return {
            status: options.deleteStatus?.[serviceName] ?? 204,
            body: options.deleteBody?.(serviceName) ?? "",
          };
        }
        if (input.method === "GET" && input.path === "/volumes")
          return { status: 200, body: JSON.stringify({ Volumes: options.volumes ?? [] }) };
        if (input.method === "GET" && input.path.startsWith("/volumes/")) {
          const name = decodeURIComponent(input.path.slice("/volumes/".length));
          const volume = options.volumes?.find((entry) => entry.Name === name);
          return volume === undefined
            ? { status: 404, body: "{}" }
            : { status: 200, body: JSON.stringify({ Name: volume.Name, Labels: volume.Labels }) };
        }
        if (input.method === "GET" && input.path.startsWith("/networks/"))
          return options.networkId === undefined
            ? { status: 404, body: "" }
            : {
                status: 200,
                body: JSON.stringify({ Id: options.networkId, Labels: networkOwnershipLabels(plan) }),
              };
        return { status: 204, body: "" };
      }),
  };
  return { api, requests };
};

const failureOf = async (
  effect: Effect.Effect<unknown, ProviderError>,
): Promise<ProviderUnavailableError> => {
  const result = await Effect.runPromise(Effect.flip(effect));
  if (!(result instanceof ProviderUnavailableError))
    throw new Error(`expected a ProviderUnavailableError, received ${result._tag}`);
  return result;
};

const FailureDetails = Schema.Struct({
  service: Schema.optionalKey(Schema.String),
  failedServices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        service: Schema.String,
        operation: Schema.String,
        message: Schema.String,
      }),
    ),
  ),
  failedServicesOmitted: Schema.optionalKey(Schema.Number),
  notAttemptedServices: Schema.optionalKey(Schema.Array(Schema.String)),
  notAttemptedServicesOmitted: Schema.optionalKey(Schema.Number),
  shutdownObservations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        service: Schema.optionalKey(Schema.String),
        containerId: Schema.optionalKey(Schema.String),
        status: Schema.optionalKey(Schema.String),
        exitCode: Schema.optionalKey(Schema.Number),
      }),
    ),
  ),
});

const detailsOf = (error: ProviderUnavailableError) => {
  const details = error.details;
  if (!Schema.is(FailureDetails)(details)) throw new Error("unexpected failure details");
  return details;
};

describe("bring-down failure contract", () => {
  test("a partial stop failure names the service and leaves its dependency running", async () => {
    const plan = planOf([service("db"), service("web", [dependsOn("db")]), service("cache")]);
    const fake = makeFake(plan, {
      stopStatus: { web: 500 },
      inspect: { web: "running" },
    });
    const failure = await failureOf(stopAppContainers(plan, { api: fake.api, ctx }));
    const details = detailsOf(failure);

    expect(failure._tag).toBe("ProviderUnavailableError");
    expect(failure.operation).toBe("bringDown.stop");
    expect(failure.remediation).toBe(
      "Run `lando doctor` to inspect the runtime, then run the same command again.",
    );
    expect(details.service).toBe("web");
    expect(details.notAttemptedServices).toEqual(["db"]);
    // The earlier success and the failed service's own post-stop observation are both retained.
    expect(details.shutdownObservations?.map((entry) => entry.service)).toEqual(["cache", "web"]);
    expect(details.shutdownObservations?.[0]?.status).toBe("exited");
    expect(details.shutdownObservations?.[0]?.exitCode).toBe(0);
    expect(details.shutdownObservations?.[1]?.status).toBe("unknown");
    if (!(failure.cause instanceof ProviderUnavailableError)) throw new Error("Expected the stop failure");
    // The report skips a cause only when its sentences appear unchanged in the outer message.
    expect(failure.message).toBe(
      `Service "web" failed to shut down (1 not attempted). ${failure.cause.message}`,
    );
    expect(fake.requests.some((request) => request.path.endsWith("/id-cache/stop"))).toBe(true);
    expect(fake.requests.some((request) => request.path.endsWith("/id-db/stop"))).toBe(false);
    expect(fake.requests.some((request) => request.path.includes("--db/json"))).toBe(false);
  });

  test("two failed deletes report the first in reverse plan order and keep both observations once", async () => {
    const plan = planOf([service("alpha"), service("beta")]);
    const fake = makeFake(plan, { deleteStatus: { alpha: 500, beta: 500 } });
    const failure = await failureOf(bringDown(plan, { api: fake.api, ctx, volumes: false }));
    const details = detailsOf(failure);

    expect(failure._tag).toBe("ProviderUnavailableError");
    expect(failure.operation).toBe("bringDown.remove");
    expect(details.service).toBe("beta");
    expect(failure.message.startsWith('Service "beta" failed to shut down (1 more failed). ')).toBe(true);
    expect(details.failedServices?.map((peer) => peer.service)).toEqual(["alpha"]);
    expect(details.shutdownObservations?.map((entry) => entry.containerId)).toEqual(["id-beta", "id-alpha"]);
  });

  test("failure details report at most 32 services and count the rest", async () => {
    const names = Array.from({ length: 40 }, (_, index) => `s${index}`);
    const plan = planOf(names.map((name) => service(name)));
    const fake = makeFake(plan, {
      stopStatus: Object.fromEntries(names.map((name) => [name, 500])),
      inspect: Object.fromEntries(names.map((name) => [name, "running"] as const)),
    });
    const failure = await failureOf(stopAppContainers(plan, { api: fake.api, ctx }));

    const details = detailsOf(failure);
    expect(details.failedServices).toHaveLength(32);
    expect(details.failedServicesOmitted).toBe(7);
    expect(details.notAttemptedServices).toEqual([]);
  });

  test("an over-long peer reason is cut at 512 characters and never leaks an environment secret", async () => {
    const secret = "stop-failure-secret-7781";
    const plan = planOf([service("alpha"), service("beta")]);
    const fake = makeFake(plan, {
      stopStatus: { alpha: 500, beta: 500 },
      inspect: { alpha: "running", beta: "running" },
      stopBody: (serviceName) =>
        JSON.stringify({ message: `cannot stop ${serviceName}: ${secret} ${"x".repeat(5000)}` }),
    });
    const localCtx = { ...ctx, env: { STOP_SECRET: secret } };
    const failure = await failureOf(stopAppContainers(plan, { api: fake.api, ctx: localCtx }));

    const details = detailsOf(failure);
    expect(details.failedServices).toHaveLength(1);
    expect(details.failedServices?.[0]?.message.length).toBeLessThanOrEqual(512);
    expect(JSON.stringify(failure)).not.toContain(secret);
  });

  test("maximal failure details survive redaction and keep the primary, bounded peers, and omitted counts", async () => {
    // Given 40 services whose containers refuse deletion and 40 dependents of the first failure,
    // the largest shape the bounded details contract builds in one report.
    const failing = Array.from({ length: 40 }, (_, index) => `s${index}`);
    const blocked = Array.from({ length: 40 }, (_, index) => `d${index}`);
    // s0 depends on every blocked service: its failure leaves all of them unattempted.
    const plan = planOf([
      ...failing.map((name) => service(name, name === "s0" ? blocked.map(dependsOn) : [])),
      ...blocked.map((name) => service(name)),
    ]);
    const fake = makeFake(plan, {
      deleteStatus: Object.fromEntries(failing.map((name) => [name, 500])),
      deleteBody: () => JSON.stringify({ message: `cannot remove: ${"x".repeat(2000)}` }),
    });

    // When
    const failure = await failureOf(bringDown(plan, { api: fake.api, ctx, volumes: false }));

    // Then the message counts every failure and every unattempted service, not the bounded slices.
    expect(
      failure.message.startsWith('Service "s39" failed to shut down (39 more failed, 40 not attempted). '),
    ).toBe(true);

    // And the redactor kept the structured details instead of collapsing them to "[redacted]".
    expect(failure.details).not.toBe("[redacted]");
    const details = detailsOf(failure);
    expect(details.service).toBe("s39");
    expect(details.failedServices).toHaveLength(32);
    expect(details.failedServicesOmitted).toBe(7);
    expect(details.failedServices?.every((peer) => peer.message.length <= 512)).toBe(true);
    expect(details.failedServices?.some((peer) => peer.message.length > 400)).toBe(true);
    expect(details.notAttemptedServices).toHaveLength(32);
    expect(details.notAttemptedServicesOmitted).toBe(8);
    expect(details.shutdownObservations).toHaveLength(40);
    expect(new Set(details.shutdownObservations?.map((entry) => entry.containerId)).size).toBe(40);
  });

  test("a missing managed Podman veth fails removal with recovery guidance before network or volume deletion", async () => {
    const plan = planOf([service("web")], [{ name: "app-data", kind: "data", scope: "app" }]);
    const volume = {
      Name: "app-data",
      Labels: {
        ...podmanVolumeCreationLabels(plan, { name: "app-data", kind: "data", scope: "app" }),
        [VOLUME_INSTANCE_LABEL]: "data-generation",
      },
    };
    const message = "netavark: failed to delete container veth eth0: Netlink error: No such device";
    const fake = makeFake(plan, {
      deleteStatus: { web: 500 },
      deleteBody: () => JSON.stringify({ message, cause: message, response: 500 }),
      volumes: [volume],
      networkId: "owned-network",
    });
    const failure = await failureOf(
      bringDown(plan, { api: fake.api, ctx, volumes: true, endpointNamespace: "test-daemon" }).pipe(
        Effect.provide(makeTestStateStore().layer),
      ),
    );

    expect(failure._tag).toBe("ProviderUnavailableError");
    expect(failure.operation).toBe("bringDown.remove");
    expect(failure.message).toContain(message);
    expect(failure.remediation).toContain(
      "Check its Podman network namespace and whether the container still exists",
    );
    expect(detailsOf(failure).service).toBe("web");
    // The pre-stop volume snapshot is a read and stays allowed.
    expect(fake.requests.some((request) => request.method === "GET" && request.path === "/volumes")).toBe(
      true,
    );
    expect(fake.requests.filter((request) => request.method === "DELETE").map(({ path }) => path)).toEqual([
      "/containers/id-web?force=true&v=true",
    ]);
    expect(fake.requests.some((request) => request.path.startsWith("/libpod/volumes/prune"))).toBe(false);
  });

  test("a defect fails the bring-down as a defect without a typed summary", async () => {
    const plan = planOf([service("web")]);
    const fake = makeFake(plan, { stopDefect: "web" });
    const exit = await Effect.runPromise(Effect.exit(stopAppContainers(plan, { api: fake.api, ctx })));

    if (!Exit.isFailure(exit)) throw new Error("expected the bring-down to fail");
    expect(exit.cause.reasons.some(Cause.isDieReason)).toBe(true);
  });

  test("bring-down preserves a role-annotated transport failure intact", async () => {
    const plan = planOf([service("web")]);
    const fake = makeFake(plan);
    const error = new ProviderUnavailableError({
      providerId: ctx.providerId,
      operation: "transport.close",
      message: "Stop transport cleanup failed.",
      remediation: ctx.remediation,
    });
    const cause = annotateFailureRole(Cause.fail(error), "cleanup");
    const request = fake.api.request;
    if (request === undefined) throw new Error("expected a fake transport");
    const api: EngineHttpApi = {
      request: (input) => (input.method === "POST" ? Effect.failCause(cause) : request(input)),
    };

    const exit = await Effect.runPromise(Effect.exit(stopAppContainers(plan, { api, ctx })));

    if (!Exit.isFailure(exit)) throw new Error("expected the bring-down to fail");
    expect(exit.cause.reasons).toHaveLength(1);
    const [reason] = exit.cause.reasons;
    if (reason === undefined || !Cause.isFailReason(reason)) throw new Error("expected a failure reason");
    expect(reason.error).toBe(error);
    expect(Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation)).toBe("cleanup");
  });

  test("a cyclic plan walks serially in reverse plan order and lists the rest as not attempted", async () => {
    const plan = planOf([service("alpha", [dependsOn("beta")]), service("beta", [dependsOn("alpha")])]);
    const fake = makeFake(plan, {
      stopStatus: { beta: 500 },
      inspect: { beta: "running" },
    });
    const failure = await failureOf(stopAppContainers(plan, { api: fake.api, ctx }));

    expect(failure._tag).toBe("ProviderUnavailableError");
    expect(detailsOf(failure).service).toBe("beta");
    expect(detailsOf(failure).notAttemptedServices).toEqual(["alpha"]);
    const stopped = fake.requests
      .filter((request) => request.method !== "GET")
      .map((request) => request.path);
    expect(stopped).toEqual(["/containers/id-beta/stop"]);
  });
});
