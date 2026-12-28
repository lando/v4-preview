import { describe, expect, test } from "bun:test";
import type { EngineHttpRequest, PodmanApiClient } from "@lando/container-runtime/engine-api";
import type { ProviderUnavailableError } from "@lando/sdk/errors";
import type { RetryPolicy } from "@lando/sdk/probe";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { ProviderLandoSmokeError, type SmokeOperation, runSmokeReadinessProbe } from "../src/smoke-probe.ts";

const retryPolicy: RetryPolicy = {
  maxAttempts: 3,
  delay: Duration.millis(10),
  timeout: Duration.seconds(1),
};

interface FakeOptions {
  readonly runExitCode?: number;
  readonly resourceExitCode?: number;
  readonly health?: ReadonlyArray<"healthy" | "starting" | "unhealthy">;
  readonly failBuild?: ProviderUnavailableError;
  readonly failBaseImage?: boolean;
  /** The body of a pull that Podman answered with a 200 and then could not finish. */
  readonly brokenPull?: string;
  readonly blockHealthInspect?: Deferred.Deferred<void>;
}

const fakeApi = (requests: EngineHttpRequest[], options: FakeOptions = {}): PodmanApiClient => {
  let healthInspect = 0;
  let imageExists = options.failBaseImage !== true && options.brokenPull === undefined;
  return {
    info: Effect.succeed({}),
    ping: Effect.void,
    request: Effect.fnUntraced(function* (request) {
      requests.push(request);
      const path = request.path;
      if (path.startsWith("/images/") && path.endsWith("/json")) {
        return { status: imageExists ? 204 : 404, body: "" };
      }
      if (path.startsWith("/libpod/images/pull")) {
        if (options.failBaseImage === true) return { status: 500, body: "registry token=s3cr3t" };
        if (options.brokenPull !== undefined) return { status: 200, body: options.brokenPull };
        imageExists = true;
        return { status: 200, body: "{}" };
      }
      if (path.startsWith("/build?")) {
        if (options.failBuild !== undefined) return yield* Effect.fail(options.failBuild);
        return { status: 200, body: "{}" };
      }
      if (path.includes("/wait") && path.includes("smoke-resources")) {
        return { status: 200, body: JSON.stringify({ StatusCode: options.resourceExitCode ?? 0 }) };
      }
      if (path.includes("/wait")) {
        return { status: 200, body: JSON.stringify({ StatusCode: options.runExitCode ?? 0 }) };
      }
      if (path.endsWith("/json")) {
        if (options.blockHealthInspect !== undefined) yield* Deferred.await(options.blockHealthInspect);
        const states = options.health ?? ["healthy"];
        const health = states[Math.min(healthInspect, states.length - 1)] ?? "healthy";
        healthInspect += 1;
        return { status: 200, body: JSON.stringify({ State: { Health: { Status: health } } }) };
      }
      return { status: request.method === "POST" ? 201 : 204, body: JSON.stringify({ Id: "created" }) };
    }),
  };
};

const run = (requests: EngineHttpRequest[], options: FakeOptions = {}) =>
  Effect.scoped(
    runSmokeReadinessProbe({
      podmanApi: fakeApi(requests, options),
      retryPolicy,
    }),
  );

const deletionPaths = (requests: ReadonlyArray<EngineHttpRequest>): ReadonlyArray<string> =>
  requests.filter((request) => request.method === "DELETE").map((request) => request.path);

describe("resource-limit smoke probe", () => {
  const runWithLimits = (requests: EngineHttpRequest[], options: FakeOptions = {}) =>
    Effect.scoped(
      runSmokeReadinessProbe({ podmanApi: fakeApi(requests, options), retryPolicy, resourceLimits: true }),
    );
  const resourceCreate = (requests: ReadonlyArray<EngineHttpRequest>) =>
    requests.find((request) =>
      request.path.startsWith("/containers/create?name=provider-lando-smoke-resources"),
    );

  test("creates a limited container that reads back all four cgroup files", async () => {
    const requests: EngineHttpRequest[] = [];

    await Effect.runPromise(runWithLimits(requests));

    const create = resourceCreate(requests);
    expect(create?.body).toMatchObject({
      HostConfig: {
        LogConfig: { Type: "k8s-file", Config: { "max-size": "30m" } },
        Memory: 134_217_728,
        MemoryReservation: 67_108_864,
        PidsLimit: 100,
        NanoCpus: 500_000_000,
      },
    });
    const script = JSON.stringify(create?.body);
    for (const file of ["memory.max", "pids.max", "cpu.max", "memory.low"]) {
      expect(script).toContain(`/sys/fs/cgroup/${file}`);
    }
    expect(deletionPaths(requests).some((path) => path.includes("smoke-resources"))).toBe(true);
  });

  test("a limit the container's cgroup does not enforce fails smoke with remediation", async () => {
    const requests: EngineHttpRequest[] = [];

    const error = await Effect.runPromise(Effect.flip(runWithLimits(requests, { resourceExitCode: 13 })));

    expect(error).toBeInstanceOf(ProviderLandoSmokeError);
    expect(error).toMatchObject({ smokeOperation: "resource-limits" });
    expect(error.message).toContain("cpu.max");
    expect(error.remediation).toContain("lando doctor");
  });

  test("is skipped when the provider does not declare deploy.resources", async () => {
    const requests: EngineHttpRequest[] = [];

    await Effect.runPromise(run(requests));

    expect(resourceCreate(requests)).toBeUndefined();
  });
});

describe("runSmokeReadinessProbe", () => {
  test("completes run, build-and-resolve, and healthy-container outcomes", async () => {
    const requests: EngineHttpRequest[] = [];

    await Effect.runPromise(run(requests));

    expect(requests.some((request) => request.path.includes("/wait"))).toBe(true);
    expect(requests.some((request) => request.path.startsWith("/build?"))).toBe(true);
    expect(
      requests.some((request) => request.path.startsWith("/images/") && request.path.endsWith("/json")),
    ).toBe(true);
    expect(requests.some((request) => request.path.endsWith("/json"))).toBe(true);
    expect(deletionPaths(requests)).toHaveLength(3);
  });

  test("uses Docker-compatible lifecycle endpoints with matching create bodies", async () => {
    const requests: EngineHttpRequest[] = [];

    await Effect.runPromise(run(requests));

    const creates = requests.filter(
      (request) => request.method === "POST" && request.path.startsWith("/containers/create?name="),
    );
    expect(creates).toHaveLength(2);
    expect(creates[0]?.body).toEqual({
      HostConfig: {
        Init: true,
        LogConfig: { Type: "k8s-file", Config: { "max-size": "30m" } },
        Sysctls: { "net.ipv4.ip_unprivileged_port_start": "0" },
      },
      Image: "docker.io/library/alpine:3.20.3",
      Cmd: ["sh", "-c", "exit 0"],
    });
    expect(creates[1]?.body).toEqual({
      Image: "docker.io/library/alpine:3.20.3",
      Cmd: ["sh", "-c", "sleep 60"],
      HostConfig: {
        LogConfig: { Type: "k8s-file", Config: { "max-size": "30m" } },
        Sysctls: { "net.ipv4.ip_unprivileged_port_start": "0" },
      },
      Healthcheck: {
        Test: ["CMD-SHELL", "exit 0"],
        Interval: 100_000_000,
        Timeout: 1_000_000_000,
        Retries: 1,
      },
    });
    expect(
      requests.some(
        (request) =>
          request.method === "GET" && /^\/libpod\/containers\/[^/]+\/healthcheck$/u.test(request.path),
      ),
    ).toBe(true);
    expect(requests.some((request) => /^\/containers\/[^/]+\/start$/u.test(request.path))).toBe(true);
    expect(requests.some((request) => /^\/containers\/[^/]+\/wait$/u.test(request.path))).toBe(true);
    expect(requests.some((request) => /^\/containers\/[^/]+\/json$/u.test(request.path))).toBe(true);
    expect(requests.some((request) => /^\/containers\/[^/?]+\?force=true&v=true$/u.test(request.path))).toBe(
      true,
    );
  });

  test("waits for a service that schedules checks instead of triggering one", async () => {
    const triggered = (requests: ReadonlyArray<EngineHttpRequest>) =>
      requests.some((request) => /^\/libpod\/containers\/[^/]+\/healthcheck$/u.test(request.path));
    const scheduled: EngineHttpRequest[] = [];
    await Effect.runPromise(
      Effect.scoped(
        runSmokeReadinessProbe({ podmanApi: fakeApi(scheduled), retryPolicy, scheduledHealth: true }),
      ),
    );
    expect(triggered(scheduled)).toBe(false);
    expect(scheduled.some((request) => /^\/containers\/[^/]+\/json$/u.test(request.path))).toBe(true);

    const manual: EngineHttpRequest[] = [];
    await Effect.runPromise(
      Effect.scoped(
        runSmokeReadinessProbe({ podmanApi: fakeApi(manual), retryPolicy, scheduledHealth: false }),
      ),
    );
    expect(triggered(manual)).toBe(true);
  });

  test("reports a non-zero run exit with a redacted operation discriminator", async () => {
    const requests: EngineHttpRequest[] = [];

    const failure = await Effect.runPromise(run(requests, { runExitCode: 17 }).pipe(Effect.flip));

    expect(failure).toBeInstanceOf(ProviderLandoSmokeError);
    expect(failure.smokeOperation).toBe("run");
    expect(failure.details).toMatchObject({ exitCode: 17 });
    expect(deletionPaths(requests).some((path) => path.includes("containers"))).toBe(true);
  });

  test("confirms the built image resolves after submitting a tar build context", async () => {
    const requests: EngineHttpRequest[] = [];

    await Effect.runPromise(run(requests));

    const build = requests.find((request) => request.path.startsWith("/build?"));
    expect(build?.headers?.["Content-Type"]).toBe("application/x-tar");
    expect(build?.stdin).toBeDefined();
    expect(build?.path).toContain("dockerfile=Dockerfile");
    expect(build?.path).toContain("&forcerm=true");
    if (build?.stdin === undefined) throw new Error("expected smoke build context");
    const chunks: Uint8Array[] = [];
    for await (const chunk of build.stdin) chunks.push(chunk);
    const tar = new Uint8Array(Bun.concatArrayBuffers(chunks));
    const dockerfile = "FROM docker.io/library/alpine:3.20.3\n";
    expect(new TextDecoder().decode(tar.slice(512, 512 + dockerfile.length))).toBe(dockerfile);
    expect(Array.from(tar.slice(-1024)).every((byte) => byte === 0)).toBe(true);
    expect(
      requests.some(
        (request) => request.path.includes("provider-lando-smoke-build") && request.path.endsWith("/json"),
      ),
    ).toBe(true);
  });

  test("retries a starting healthcheck deterministically before healthy", async () => {
    const requests: EngineHttpRequest[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(run(requests, { health: ["starting", "healthy"] }));
        yield* TestClock.adjust(Duration.millis(10));
        yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(
      requests.filter((request) => request.path.startsWith("/containers/") && request.path.endsWith("/json")),
    ).toHaveLength(2);
  });

  test("reports unhealthy as a health operation failure", async () => {
    const requests: EngineHttpRequest[] = [];

    const failure = await Effect.runPromise(run(requests, { health: ["unhealthy"] }).pipe(Effect.flip));

    expect(failure).toBeInstanceOf(ProviderLandoSmokeError);
    expect(failure.smokeOperation).toBe("health");
    expect(deletionPaths(requests).some((path) => path.includes("containers"))).toBe(true);
  });

  test("distinguishes base-image acquisition from host operation incapability and redacts lastError", async () => {
    const requests: EngineHttpRequest[] = [];

    const failure = await Effect.runPromise(run(requests, { failBaseImage: true }).pipe(Effect.flip));

    expect(failure.smokeOperation).toBe("base-image" satisfies SmokeOperation);
    expect(requests.some((request) => request.path.startsWith("/libpod/images/pull?reference="))).toBe(true);
    expect(JSON.stringify(failure.details)).not.toContain("s3cr3t");
    expect(failure.remediation).toContain("registry");
  });

  test("says why a pull that Podman already answered did not finish", async () => {
    const brokenPull = [
      { stream: "Trying to pull docker.io/library/alpine:3.20.3...\n" },
      { error: "copying blob: Get https://me:s3cr3t@cdn.example/blob: connection reset by peer" },
    ];

    const failure = await Effect.runPromise(
      run([], { brokenPull: brokenPull.map((line) => JSON.stringify(line)).join("\n") }).pipe(Effect.flip),
    );

    expect(failure.message).toContain("alpine:3.20.3");
    expect(failure.message).toContain("connection reset by peer");
    expect(failure.message).not.toContain("s3cr3t");
  });

  test("cleans acquired resources when interrupted", async () => {
    const requests: EngineHttpRequest[] = [];
    const blocker = await Effect.runPromise(Deferred.make<void>());
    const api = fakeApi(requests, { blockHealthInspect: blocker });
    const program = Effect.scoped(runSmokeReadinessProbe({ podmanApi: api, retryPolicy }));
    const fiber = Effect.runFork(program);
    while (
      !requests.some((request) => request.path.startsWith("/containers/") && request.path.endsWith("/json"))
    )
      await Bun.sleep(1);

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(deletionPaths(requests).some((path) => path.includes("containers"))).toBe(true);
    expect(deletionPaths(requests).some((path) => path.includes("images"))).toBe(true);
  });
});
