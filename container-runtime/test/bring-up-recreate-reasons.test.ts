import { describe, expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  landoNetworkingPlan,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Result } from "effect";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import { HOST_PROXY_CONTRACT_LABEL, HOST_PROXY_TRANSPORT_EXTENSION_KEY } from "../src/labels.ts";
import { commonContainerLabels } from "../src/plan.ts";
import { bringUpRecreateReasons } from "../src/podman/bring-up-recreate.ts";
import { loweringFailure } from "./support/lowering.ts";

const providerId = ProviderId.make("lando");
const serviceName = ServiceName.make("web");

const service: ServicePlan = makeServicePlanFixture({
  name: serviceName,
  type: "web",
  provider: providerId,
  artifact: { kind: "ref", ref: "nginx:1.27-alpine" },
  endpoints: [
    {
      kind: "published",
      port: 8080,
      protocol: "http",
      name: "http",
      publication: { bindAddress: "127.0.0.1", hostPort: 18080 },
    },
  ],
});

const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("recreate-reasons"),
  name: "Recreate Reasons",
  slug: "recreate-reasons",
  root: AbsolutePath.make("/tmp/lando-recreate-reasons"),
  provider: providerId,
  services: { [service.name]: service },
  primaryService: undefined,
});

test.each([
  [undefined, true, ["config"]],
  [true, false, ["config"]],
  [true, true, []],
] as const)("reconciles init %s to %s", (before, after, expected) => {
  // Given
  const previous = { ...service, ...(before === undefined ? {} : { init: before }) };
  const desired = { ...service, init: after };
  // When
  const reasons = Result.getOrThrow(
    bringUpRecreateReasons(plan, desired, {
      labels: Result.getOrThrow(commonContainerLabels(plan, previous)),
    }),
  );
  // Then
  expect(reasons).toEqual([...expected]);
});

describe("host-proxy contract reconciliation", () => {
  const contractDigest = (contract: string): string => sha256Hex(contract).slice(0, 16);
  const withContract = (contract: string): ServicePlan =>
    makeServicePlanFixture({
      ...service,
      environment: {
        LANDO_HOST_PROXY_SOCKET: "/run/lando/host-proxy/sock",
        LANDO_HOST_PROXY_TRANSPORT: "unix-socket",
        LANDO_HOST_PROXY_DEPTH: "0",
      },
      mounts: [
        {
          type: "bind",
          source: "/home/user/run/app/container",
          target: PortablePath.make("/run/lando/host-proxy"),
          readOnly: true,
          realization: "passthrough",
        },
      ],
      extensions: { [HOST_PROXY_TRANSPORT_EXTENSION_KEY]: { contractDigest: contractDigest(contract) } },
    });
  const overlay = withContract("current");
  /** Env overlay observed on containers created by builds without the transport extension. */
  const legacyEnvOverlay: ServicePlan = makeServicePlanFixture({
    ...service,
    environment: {
      LANDO_HOST_PROXY_SESSION: "current-session",
      LANDO_HOST_PROXY_TOKEN: "token-1",
      LANDO_HOST_PROXY_APP: "app-1",
      LANDO_HOST_PROXY_SOCKET: "/run/lando/host-proxy.sock",
    },
  });

  test("emits only a trusted extension digest and excludes it from create-config", () => {
    // When labels are projected for two contracts of the same service configuration.
    const labels = Result.getOrThrow(commonContainerLabels(plan, overlay));
    // Then the digest comes from the extension, never from env, and create-config ignores it.
    expect(labels[HOST_PROXY_CONTRACT_LABEL]).toBe(contractDigest("current"));
    expect(labels[CREATE_CONFIG_LABEL]).toBe(
      Result.getOrThrow(commonContainerLabels(plan, withContract("other")))[CREATE_CONFIG_LABEL],
    );
    expect(
      Result.getOrThrow(commonContainerLabels(plan, service))[HOST_PROXY_CONTRACT_LABEL],
    ).toBeUndefined();
    expect(
      Result.getOrThrow(commonContainerLabels(plan, legacyEnvOverlay))[HOST_PROXY_CONTRACT_LABEL],
    ).toBeUndefined();
  });

  test("keeps a container whose contract is unchanged", () => {
    // Given a container created under the same contract, whatever session it served.
    const labels = Result.getOrThrow(commonContainerLabels(plan, overlay));
    // When / Then the container stays, so a replaced worker never recreates it.
    expect(Result.getOrThrow(bringUpRecreateReasons(plan, overlay, { labels }))).toEqual([]);
  });

  test.each([
    ["a changed contract", Result.getOrThrow(commonContainerLabels(plan, withContract("previous"))), overlay],
    ["an enabled overlay", Result.getOrThrow(commonContainerLabels(plan, service)), overlay],
    ["a disabled overlay", Result.getOrThrow(commonContainerLabels(plan, overlay)), service],
  ] as const)("recreates for %s as bind-source drift", (_case, labels, desired) => {
    // When bring-up compares the container's contract label with the desired service.
    const reasons = Result.getOrThrow(bringUpRecreateReasons(plan, desired, { labels }));
    // Then only the host-proxy binds drift; the create configuration does not.
    expect(reasons).toEqual(["bind-source"]);
  });

  test("an authored label cannot keep a container that carries a stale overlay", () => {
    // Given a forged Compose label matching the observed digest but no transport extension.
    const spoofed: ServicePlan = makeServicePlanFixture({
      ...service,
      extensions: { compose: { labels: { [HOST_PROXY_CONTRACT_LABEL]: contractDigest("current") } } },
    });
    const labels = Result.getOrThrow(commonContainerLabels(plan, spoofed));
    // When / Then the marker is stripped, so the overlay container still recreates.
    expect(labels[HOST_PROXY_CONTRACT_LABEL]).toBeUndefined();
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(plan, spoofed, {
          labels: { ...labels, [HOST_PROXY_CONTRACT_LABEL]: contractDigest("current") },
        }),
      ),
    ).toEqual(["bind-source"]);
  });

  test("recreates a container from a build without a contract label", () => {
    // Given an older container that only had the session env and no contract label.
    const legacyLabels = {
      [CREATE_CONFIG_LABEL]:
        Result.getOrThrow(commonContainerLabels(plan, legacyEnvOverlay))[CREATE_CONFIG_LABEL] ?? "v3:legacy",
    };
    // When / Then the missing contract and the stale configuration both require recreation.
    expect(Result.getOrThrow(bringUpRecreateReasons(plan, overlay, { labels: legacyLabels }))).toEqual([
      "bind-source",
      "config",
    ]);
    expect(Result.getOrThrow(bringUpRecreateReasons(plan, overlay, {}))).toEqual(["bind-source", "config"]);
  });
});

describe("bringUpRecreateReasons", () => {
  test("reports a missing authored network only for its member", () => {
    // Given a member and a non-member both connected to their default networks.
    const worker = { ...service, name: ServiceName.make("worker") };
    const app = {
      ...plan,
      networking: landoNetworkingPlan({
        slug: plan.slug,
        serviceNames: [service.name, worker.name],
        sharedCrossAppNetwork: true,
        authoredNetworks: [{ key: "extra", external: false, members: { web: [] } }],
      }),
    };
    const snapshot = { networkNames: ["lando-recreate-reasons", "lando_bridge_network"] };
    // When / Then only the service joining the missing network must recreate.
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(app, service, {
          ...snapshot,
          labels: Result.getOrThrow(commonContainerLabels(app, service)),
        }),
      ),
    ).toEqual(["network"]);
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(app, worker, {
          ...snapshot,
          labels: Result.getOrThrow(commonContainerLabels(app, worker)),
        }),
      ),
    ).toEqual([]);
  });
  test("reports known missing config labels", () => {
    // Given known-empty labels from a real container inspect.
    const snapshot = { labels: {} };
    // When preflight compares the desired config.
    const reasons = Result.getOrThrow(bringUpRecreateReasons(plan, service, snapshot));
    // Then missing labels request the migration recreation.
    expect(reasons).toEqual(["config"]);
  });

  test("returns a typed lowering failure for a service whose create configuration cannot be lowered", () => {
    // Given a desired service whose Compose knob the create request cannot hold.
    const invalid = { ...service, extensions: { compose: { privileged: "sometimes" } } };
    // When the running container is compared with it.
    const reasons = bringUpRecreateReasons(plan, invalid, { labels: {} });
    // Then the comparison fails with the field to correct instead of throwing.
    expect(loweringFailure(reasons)).toMatchObject({
      _tag: "ServiceLoweringError",
      service: "web",
      fragment: "compose",
      field: "privileged",
    });
  });

  test("preserves existing reason priority before config drift", () => {
    // Given drift in all four recreate conditions.
    const snapshot = {
      labels: {},
      publishFingerprint: "different",
      bindSources: { "/run/lando/ssh-agent": "bind:/old" },
      networkNames: ["unrelated"],
    };
    // When the shared recreation policy runs.
    const reasons = Result.getOrThrow(bringUpRecreateReasons(plan, service, snapshot));
    // Then config follows the existing port, mount, and network reasons.
    expect(reasons).toEqual(["publish-port", "bind-source", "network", "config"]);
  });

  test("recreates when publication bindAddress changes on a running container", () => {
    // Given a running container published on loopback.
    const running = service;
    const desired: ServicePlan = makeServicePlanFixture({
      ...service,
      endpoints: [
        {
          kind: "published",
          port: 8080,
          protocol: "http",
          name: "http",
          publication: { bindAddress: "0.0.0.0", hostPort: 18080 },
        },
      ],
    });
    const snapshot = { labels: Result.getOrThrow(commonContainerLabels(plan, running)) };
    // When the desired bind changes.
    const reasons = Result.getOrThrow(
      bringUpRecreateReasons({ ...plan, services: { [desired.name]: desired } }, desired, snapshot),
    );
    // Then create-config mismatch recreates the container.
    expect(reasons).toEqual(["config"]);
  });

  test("keeps a container with matching desired config labels", () => {
    // Given the labels actually emitted for the desired service.
    const snapshot = { labels: Result.getOrThrow(commonContainerLabels(plan, service)) };
    // When only config metadata is available at custom-provider preflight.
    const reasons = Result.getOrThrow(bringUpRecreateReasons(plan, service, snapshot));
    // Then no recreation is needed.
    expect(reasons).toEqual([]);
  });
  test("keeps a container when inspect reports matching evidence for every field", () => {
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(plan, service, {
          publishFingerprint: "8080/tcp@127.0.0.1:18080",
          bindSources: {},
          networkNames: landoServiceNetworkAttachments(plan, service).map(({ name }) => name),
          labels: Result.getOrThrow(commonContainerLabels(plan, service)),
        }),
      ),
    ).toEqual([]);
  });

  test("reports publish-port, bind-source, and network drift when snapshot fields are present", () => {
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(plan, service, {
          publishFingerprint: "8080/tcp@127.0.0.1:18081",
          bindSources: { "/run/lando/ssh-agent": "bind:/tmp/old" },
          networkNames: ["unrelated"],
          labels: Result.getOrThrow(commonContainerLabels(plan, service)),
        }),
      ),
    ).toEqual(["publish-port", "bind-source", "network"]);
  });

  test("does not recreate when only an app-mount bind source spelling changes", () => {
    const withAppMount: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "bind",
          source: "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\embedded-app",
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
    });
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(plan, withAppMount, {
          bindSources: {
            "/app": "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\embedded-app",
          },
          labels: Result.getOrThrow(commonContainerLabels(plan, withAppMount)),
        }),
      ),
    ).toEqual([]);
  });
});

describe("agent socket storage reconciliation", () => {
  test.each(["ssh", "gpg"] as const)("compares %s sidecar storage using the volume name", (kind) => {
    const target = PortablePath.make(`/run/lando/${kind}-agent`);
    const sidecar: ServicePlan = makeServicePlanFixture({
      ...service,
      endpoints: [],
      mounts: [{ type: "volume", store: "agent-volume", target, readOnly: false }],
    });
    const labels = Result.getOrThrow(commonContainerLabels(plan, sidecar));
    expect(Result.getOrThrow(bringUpRecreateReasons(plan, sidecar, { bindSources: {}, labels }))).toEqual([
      "bind-source",
    ]);
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(plan, sidecar, {
          bindSources: { [target]: "volume:agent-volume" },
          labels,
        }),
      ),
    ).toEqual([]);
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(plan, sidecar, {
          bindSources: { [target]: "volume:previous-volume" },
          labels,
        }),
      ),
    ).toEqual(["bind-source"]);
  });

  test("does not turn unrelated data storage into an agent socket recreation condition", () => {
    const dataService: ServicePlan = makeServicePlanFixture({
      ...service,
      endpoints: [],
      mounts: [
        {
          type: "volume",
          store: "database-data",
          target: PortablePath.make("/var/lib/database"),
          readOnly: false,
        },
      ],
    });
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(plan, dataService, {
          bindSources: {},
          labels: Result.getOrThrow(commonContainerLabels(plan, dataService)),
        }),
      ),
    ).toEqual([]);
  });
});

test("an ordinary app bind at the sidecar host endpoint does not grant sidecar drift ownership", () => {
  const ordinary: ServicePlan = makeServicePlanFixture({
    ...service,
    endpoints: [],
    mounts: [
      {
        type: "bind",
        source: "/app/auth",
        target: PortablePath.make("/ssh-auth"),
        readOnly: true,
        realization: "passthrough",
      },
    ],
  });
  expect(
    Result.getOrThrow(
      bringUpRecreateReasons(plan, ordinary, {
        bindSources: { "/ssh-auth": "/previous/auth" },
        labels: Result.getOrThrow(commonContainerLabels(plan, ordinary)),
      }),
    ),
  ).toEqual([]);
});

test("recreates a container whose numeric image-renumber label named the old explicit user", () => {
  // Given a container created under the old numeric image-renumber projection, where the
  // explicit root user lost to the host ids while the label still hashed "root".
  const desired: ServicePlan = makeServicePlanFixture({
    ...service,
    user: "root",
    processUser: { source: "user", user: "root" },
    projectUser: { name: "1000", uid: 1000, gid: 1000 },
    extensions: { ...service.extensions, "@lando/core/project-user-mapping": "image-renumber" },
  });
  const oldLabels = {
    [CREATE_CONFIG_LABEL]: "v4:f8e8e8d54c682e6324fb59330a3f40a3c0d82c3c625377ba5a30e2dce764a4c9",
  };

  // When bring-up compares the desired service with that existing container.
  const reasons = Result.getOrThrow(bringUpRecreateReasons(plan, desired, { labels: oldLabels }));

  // Then the corrected explicit user forces a replacement.
  expect(reasons).toEqual(["config"]);
});

test("keeps an ordinary container whose create fingerprint bytes are unchanged", () => {
  // Given a container created by the previous release for an ordinary explicit user.
  const desired: ServicePlan = makeServicePlanFixture({
    ...service,
    user: "node",
    processUser: { source: "user", user: "node" },
  });
  const labels = {
    [CREATE_CONFIG_LABEL]: "v5:dd5cd07fb2e8c27e40f883d031c4b1b47868b0d2276cd94a5ce83a5ab6e50870",
  };

  // When bring-up compares the desired service with that existing container.
  expect(Result.getOrThrow(bringUpRecreateReasons(plan, desired, { labels }))).toEqual([]);
});

test("recreates a Podman container made before Lando let non-root services bind low ports", () => {
  // Given the same configuration under the digest version that release used.
  const current = Result.getOrThrow(commonContainerLabels(plan, service))[CREATE_CONFIG_LABEL] ?? "";
  const labels = { [CREATE_CONFIG_LABEL]: current.replace("v5:", "v4:") };

  // Then starting the app replaces it once instead of leaving port 80 refused.
  expect(Result.getOrThrow(bringUpRecreateReasons(plan, service, { labels }))).toEqual(["config"]);
});
