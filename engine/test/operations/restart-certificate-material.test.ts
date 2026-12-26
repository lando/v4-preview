import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { networkOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { bringUp } from "@lando/container-runtime/podman/bring-up";
import { inspect } from "@lando/container-runtime/podman/inspect";
import {
  fixtureContainerLabels as commonContainerLabels,
  fixtureHelperOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { makeLandoPaths } from "@lando/paths";
import type { CertificatePair } from "@lando/sdk/certificates";
import {
  type AppPlan,
  type AppliedAppPlan,
  CertificateName,
  PortablePath,
  type ServicePlan,
  appliedPlanRecord,
  landoAppNetworkName,
  landoSharedNetworkName,
} from "@lando/sdk/schema";
import { CertificateAuthority, PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TEST_CERTIFICATES,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Redacted, Result } from "effect";

import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { CertificateAuthorityResolver } from "../../src/plugins/certificate-authority-resolver.ts";
import { serviceWithArtifact } from "../../src/services/build-artifact-runner.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const restartAfterIssuing = async (rootAfterStart: "kept" | "rotated") => {
  const root = await mkdtemp(join(tmpdir(), "lando-restart-certificates-"));
  try {
    const paths = makeLandoPaths({
      platform: "linux",
      home: root,
      env: {},
      userDataRoot: join(root, "data"),
    });
    const leaf = serviceCertificatePaths(paths.certsDir, routeOwnerFromPlan(plan).ownerKey, "web");
    const authority: { root: string; issue: CertificatePair } = {
      root: TEST_CERTIFICATES.rootA,
      issue: TEST_CERTIFICATES.service,
    };
    const ca = CertificateAuthority.of({
      id: "fake",
      setup: () => Effect.succeed({ trustStores: [] }),
      root: Effect.sync(() => ({ certificate: authority.root, trusted: true })),
      trustStores: Effect.succeed([]),
      issueCert: () =>
        Effect.sync(() => ({
          certificate: authority.issue.certificate,
          privateKey: Redacted.make(authority.issue.privateKey),
          root: { certificate: authority.root, trusted: true },
        })),
    });
    const certificates = Layer.mergeAll(
      Layer.succeed(PathsService, paths),
      Layer.succeed(
        CertificateAuthorityResolver,
        CertificateAuthorityResolver.of({ resolve: Effect.succeed(ca) }),
      ),
    );
    const bind = (source: string, target: string) => ({
      type: "bind" as const,
      source,
      target: PortablePath.make(target),
      readOnly: true,
      createHostPath: false,
      realization: "passthrough" as const,
      origin: "service" as const,
    });
    const declared: ServicePlan = makeServicePlanFixture({
      ...web,
      certs: { cn: CertificateName.make("web.app.internal"), sans: [], caId: "fake" },
      mounts: [
        bind(leaf.certPath, "/etc/lando/certs/leaf/web.crt"),
        bind(leaf.keyPath, "/etc/lando/certs/leaf/web.key"),
      ],
    });
    const desired: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [web.name]: declared },
      primaryService: plan.primaryService,
    });
    const realized = serviceWithArtifact(declared, { providerId: plan.provider, ref: "node:22-alpine" });
    const recordedDesired = appliedPlanRecord(desired);
    const applied: AppliedAppPlan = {
      ...recordedDesired,
      services: { [web.name]: realized },
    };

    // Given: the running container was created from the plan start stamped with the rootA pair
    const started = await Effect.runPromise(
      prepareServiceCertificates({ ...desired, services: applied.services }).pipe(
        Effect.map((prepared) => prepared.plan),
        Effect.provide(certificates),
      ),
    );
    const startedService = started.services[web.name];
    if (startedService === undefined) throw new TypeError("missing started web service");
    const labels = commonContainerLabels(started, startedService);
    if (rootAfterStart === "rotated") {
      authority.root = TEST_CERTIFICATES.rootB;
      authority.issue = TEST_CERTIFICATES.serviceFromRootB;
    }

    const mutations: string[] = [];
    let running = true;
    let containerId = "retained-container";
    const privateNetworkName = landoAppNetworkName(applied);
    const sharedNetworkName = landoSharedNetworkName(applied);
    if (privateNetworkName === undefined || sharedNetworkName === undefined)
      throw new TypeError("Restart fixture requires private and shared network names.");
    const api: EngineHttpApi = {
      request: (request) =>
        Effect.sync(() => {
          if (
            request.method === "GET" &&
            request.path === `/networks/${encodeURIComponent(privateNetworkName)}`
          )
            return {
              status: 200,
              body: JSON.stringify({
                Id: "retained-private-network",
                Name: privateNetworkName,
                Driver: "bridge",
                Labels: networkOwnershipLabels(applied),
              }),
            };
          if (
            request.method === "GET" &&
            request.path === `/networks/${encodeURIComponent(sharedNetworkName)}`
          )
            return { status: 200, body: "{}" };
          if (request.method === "GET" && request.path.startsWith("/containers/json"))
            return { status: 200, body: "[]" };
          if (request.method === "GET" && request.path.endsWith("/json"))
            return {
              status: 200,
              body: JSON.stringify({
                Id: containerId,
                Config: { Labels: labels },
                State: { Running: running },
                Mounts: [],
              }),
            };
          if (request.method === "POST" && request.path.startsWith("/containers/create")) {
            containerId = "recreated-container";
            return { status: 201, body: "{}" };
          }
          if (request.path.endsWith("/start")) running = true;
          return { status: 204, body: "" };
        }),
    };
    const ctx = { providerId: "lando", remediation: "Retry.", env: {} };
    const harness = makeHarness({
      plannedApp: desired,
      exec: () => Effect.die("Selected restart must not seed a GPG home"),
      inspect: (target) => inspect(target.plan ?? desired, target, { api, ctx, ...fixtureHelperOptions }),
      onStop: () => {
        mutations.push("stop");
        running = false;
      },
      apply: (runtimePlan, options) => {
        mutations.push("apply");
        return bringUp(runtimePlan, {
          ...fixtureHelperOptions,
          ...options,
          api,
          ctx,
          ensureImage: () => Effect.succeed(undefined),
          resolveServiceEnvironment: () => Effect.succeed({}),
        });
      },
    });
    // When
    const outcome = await Effect.runPromise(
      Effect.result(
        restartApp(
          { services: [web.name] },
          { plan: desired, root: desired.root, app: { kind: "user", id: desired.id, root: desired.root } },
        ),
      ).pipe(
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: harness.runtimeProviderRegistry,
            resolveAppliedPlan: () => Effect.succeed(applied),
          }),
        ),
        Effect.provide(certificates),
        Effect.provide(harness.layer),
      ),
    );
    return { outcome, mutations, containerId };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("selected restart keeps a container whose certificate material is unchanged", async () => {
  const { outcome, mutations } = await restartAfterIssuing("kept");
  expect(Result.isSuccess(outcome)).toBe(true);
  expect(mutations).toEqual(["stop", "apply"]);
});

test("selected restart replaces a container whose certificate material rotated", async () => {
  const { outcome, mutations, containerId } = await restartAfterIssuing("rotated");
  expect(Result.isSuccess(outcome)).toBe(true);
  expect(mutations).toEqual(["stop", "apply"]);
  expect(containerId).toBe("recreated-container");
});
