import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveContainerHelper } from "@lando/container-runtime/container-helper/assets";
import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { runTooling } from "@lando/engine/operations/tooling";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as ProviderExecToolingEngine from "@lando/engine/services/tooling-engine";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient, layer as makeProviderLayer } from "@lando/provider-lando";
import {
  type AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  LandofileShape,
  PortablePath,
  ProviderId,
  type ServicePlan,
} from "@lando/sdk/schema";
import { AppPlanner, LandofileService, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Clock, Effect, Layer, Schema } from "effect";
import { emptyConfigServiceLayer } from "./support/agent-env-test-config.ts";
import {
  compileTestLandofile,
  toolingExecutionLayer,
  toolingValueResolverLayer,
} from "./support/compiled-landofile.ts";

const providerId = ProviderId.make("lando");
const GO_PORT = 31082;

const GO_MAIN_SRC = `package main

import (
\t"fmt"
\t"net/http"
)

func main() {
\thttp.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
\t\tfmt.Fprint(w, "lando-go-ok")
\t})
\t_ = http.ListenAndServe(":${GO_PORT}", nil)
}
`;

const GO_MOD_SRC = `module lando.local/gotest

go 1.22
`;

const goServicePlan = (appRoot: AbsolutePath, hostPort: number): ServicePlan =>
  makeServicePlanFixture({
    type: "go:1.22",
    provider: providerId,
    artifact: { kind: "ref", ref: "golang:1.22" },
    command: ["go", "run", "/app/main.go"],
    environment: { GOFLAGS: "-mod=mod" },
    mounts: [
      {
        type: "bind",
        role: "app",
        source: appRoot,
        target: PortablePath.make("/app"),
        readOnly: false,
        excludes: [],
        includes: [],
        realization: "passthrough",
      },
    ],
    endpoints: [
      {
        kind: "published",
        port: GO_PORT,
        protocol: "http",
        name: "http",
        publication: { bindAddress: "127.0.0.1", hostPort },
      },
    ],
  });

const waitForHttp = async (url: string, timeoutMs: number): Promise<Response> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`HTTP endpoint not ready at ${url} within ${timeoutMs}ms: ${String(lastError)}`);
};

describe("go service type — live integration: minimal Go HTTP server + lando go version", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "boots a Go service, serves HTTP from the bind-mounted main.go, and runs `lando go version` through tooling",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-go-int-" }, async (root) => {
        const appRootStr = root.appRoot;
        const slug = root.uniqueName("gointtest");
        const hostPort = await allocateFreePort();
        await writeFile(join(appRootStr, "main.go"), GO_MAIN_SRC);
        await writeFile(join(appRootStr, "go.mod"), GO_MOD_SRC);

        const appRoot = root.appRoot;
        const web = goServicePlan(appRoot, hostPort);
        const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
          id: AppId.make(slug),
          name: "Go Integration App",
          slug,
          root: appRoot,
          identity: root.identityFor(),
          networking: root.networkingFor(slug, [web.name]),
          provider: providerId,
          services: { [web.name]: web },
          primaryService: undefined,
        });

        const provider = await Effect.runPromise(
          RuntimeProvider.pipe(
            Effect.provide(
              makeProviderLayer({
                platform: "linux",
                podmanApi: api,
                resolveContainerHelper: (target) => resolveContainerHelper(target),
                sanitizeAppliedPlan: stripHostProxyRunLando,
              }),
            ),
          ),
        );

        await Effect.runPromise(acquirePlanImages(plan, api));
        const applied = await Effect.runPromise(bringUp(plan, { api }));
        expect(applied.changed).toBe(true);

        // `go run` needs time to compile before it starts serving; allow generous headroom.
        const response = await waitForHttp(`http://127.0.0.1:${hostPort}`, 120_000);
        expect(await response.text()).toBe("lando-go-ok");

        // Verify `lando go version` runs through the tooling path on the live provider.
        const landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: slug,
          services: { web: { type: "go:1.22" } },
          tooling: { go: { service: "web", cmd: "go" } },
        });

        const toolingLayer = Layer.mergeAll(
          toolingExecutionLayer,
          Layer.succeed(
            LandofileService,
            LandofileService.of({ discover: Effect.succeed(compileTestLandofile(landofile)) }),
          ),
          Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(plan) })),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([providerId]),
              select: () => Effect.succeed(provider),
            }),
          ),
          ProviderExecToolingEngine.layer.pipe(Layer.provide(toolingValueResolverLayer)),
          LandoEventService.layer,
          emptyConfigServiceLayer,
        );

        const result = await Effect.runPromise(
          runTooling({ name: "go", input: { _tag: "RawArgv", argv: ["version"] } }).pipe(
            Effect.provide(toolingLayer),
          ),
        );

        expect(result.tool).toBe("go");
        expect(result.service).toBe("web");
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toMatch(/go version go1\.22/u);
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    // Image pull (~850MB), `go run` compile, endpoint polling, exec, and teardown can take a while.
    240_000,
  );
});
