import { describe, expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ContainerUser,
  PortablePath,
  ProviderId,
  type ServicePlan,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime, Effect, Result } from "effect";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import {
  AGENT_SESSION_LABEL,
  HOST_PROXY_CONTRACT_LABEL,
  HOST_PROXY_TRANSPORT_EXTENSION_KEY,
} from "../src/labels.ts";
import { commonContainerLabels, containerCreateBodyFragment } from "../src/service-create-request.ts";

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-09-01T00:00:00Z"),
  source: "fingerprint",
  runtime: 4 as const,
};
const service: ServicePlan = makeServicePlanFixture({
  type: "web",
  provider: ProviderId.make("lando"),
  artifact: { kind: "ref", ref: "nginx:1.27-alpine", digest: "sha256:before" },
  environment: { MODE: "before", PASSWORD: "${secret:db/password}" },
  metadata,
});
const plan: AppPlan = makeExecutableAppPlanFixture({
  id: AppId.make("fingerprint"),
  name: "Fingerprint",
  slug: "fingerprint",
  root: AbsolutePath.make("/tmp/fingerprint"),
  provider: service.provider,
  services: { [service.name]: service },
  metadata,
  primaryService: undefined,
});
const fingerprint = (value: ServicePlan, app: AppPlan = plan) =>
  Result.getOrThrow(commonContainerLabels(app, value))[CREATE_CONFIG_LABEL];

test("a Docker service without dotenv keeps its create fingerprint", () => {
  // Given the fixture service from before the optional dotenv field existed.
  // Then the label is byte-identical to that release, so no container is replaced.
  expect(
    Result.getOrThrow(commonContainerLabels(plan, service, undefined, "docker"))[CREATE_CONFIG_LABEL],
  ).toBe("v4:8391d67fcfc606a9c5fbe2b72d44c3695bcdc8c22729e500f24fb6fd057f5404");
});

test("dotenv file and values participate in container identity but the seed does not", () => {
  const withDotenv = (dotenv: NonNullable<ServicePlan["dotenv"]>) => ({ ...service, dotenv });
  const original = fingerprint(withDotenv({ file: ".env", values: { DB_HOST: "database" } }));
  expect(fingerprint(withDotenv({ file: ".env", values: { DB_HOST: "database" } }))).toBe(original);
  expect(fingerprint(withDotenv({ file: ".env", values: { DB_HOST: "db" } }))).not.toBe(original);
  expect(fingerprint(withDotenv({ file: "config/.env", values: { DB_HOST: "database" } }))).not.toBe(
    original,
  );
  expect(
    fingerprint(withDotenv({ file: ".env", seed: ".env.example", values: { DB_HOST: "database" } })),
  ).toBe(original);
  expect(
    fingerprint(withDotenv({ file: ".env", values: { DB_HOST: "database", APP_ENV: "local" } })),
  ).not.toBe(original);
});

test("only a change to the realized router port changes the create fingerprint", () => {
  const fromPort = (port: number) => ({
    ...service,
    environment: { APP_URL: `https://web.test:${port}/app` },
  });
  const first = fingerprint(fromPort(8443));
  expect(fingerprint(fromPort(8443))).toBe(first);
  expect(fingerprint(fromPort(9443))).not.toBe(first);
});

test("HTTP readiness URL and native TCP port participate in container identity", () => {
  const timing = { intervalSeconds: 2, timeoutSeconds: 1, retries: 5 };
  const readiness = { ...timing, kind: "http", url: "http://localhost:8080/ready" } as const;
  const healthcheck = { ...timing, kind: "tcp", port: 8080 } as const;
  const original = fingerprint({ ...service, readiness, healthcheck });
  expect(
    fingerprint({ ...service, readiness: { ...readiness, url: "http://localhost:8080/live" }, healthcheck }),
  ).not.toBe(original);
  expect(fingerprint({ ...service, readiness, healthcheck: { ...healthcheck, port: 8081 } })).not.toBe(
    original,
  );
});

test("direct create emits native HTTP healthcheck argv and timing", () => {
  const healthcheck = {
    kind: "http",
    url: "http://localhost:8080/ready?token=$token",
    intervalSeconds: 2,
    timeoutSeconds: 0.75,
    retries: 3,
    startPeriodSeconds: 5,
  } as const;
  const desired = { ...service, healthcheck };
  const input = { ...plan, services: { [service.name]: desired } };
  const argv = [
    "CMD",
    "/run/lando/helper/engines/lando-container-helper",
    "probe-http",
    "--url",
    healthcheck.url,
    "--timeout",
    "0.75",
  ];
  expect(Result.getOrThrow(containerCreateBodyFragment(input, desired))).toMatchObject({
    Healthcheck: {
      Test: argv,
      Interval: 2_000_000_000,
      Timeout: 750_000_000,
      Retries: 3,
      StartPeriod: 5_000_000_000,
    },
  });
});

test("excludes listenerAuthority from the container create identity", () => {
  // Given two plans differing only in listenerAuthority.
  const advised: ServicePlan = makeServicePlanFixture({
    ...service,
    listenerAuthority: { owner: "launcher", daemon: "mongod", port: 27018, setting: "--port 27018" },
  });
  const advisedPlan = { ...plan, services: { [service.name]: advised } };

  // When each plan's create identity is calculated.
  const original = fingerprint(service, plan);
  const changedAdvice = fingerprint(advised, advisedPlan);

  // Then listener ownership advice cannot force container recreation, unlike launcher changes.
  expect(original).toStartWith("v4:");
  expect(changedAdvice).toBe(original);
  expect(fingerprint({ ...advised, command: ["mongod", "--port", "27018"] }, advisedPlan)).not.toBe(original);
});

const limited = { deploy: { resources: { limits: { memory: 1024, "x-note": "before" } } } };

test.each([
  ["limits", { deploy: { resources: { limits: { memory: 1024, "x-note": "after" } } } }],
  ["resources", { deploy: { resources: { limits: { memory: 1024, "x-note": "before" }, "x-team": "a" } } }],
  [
    "reservations and devices",
    {
      deploy: {
        resources: {
          limits: { memory: 1024, "x-note": "before" },
          reservations: { "x-why": "gpu", devices: [{ capabilities: ["gpu"], "x-card": "a" }] },
        },
      },
    },
  ],
  ["logging", { ...limited, logging: { driver: "json-file", "x-owner": "ops" } }],
  ["gpus", { ...limited, gpus: [{ count: 1, "x-card": "a" }] }],
  ["devices", { ...limited, devices: [{ source: "/dev/fuse", "x-why": "mount" }] }],
])("keeps the create identity when only inert x-* metadata on %s changes", (_, annotated) => {
  // Given knob intent and the same intent with different Compose extension metadata.
  const base = (compose: object) => fingerprint({ ...service, extensions: { compose } });
  const strip = (value: object) =>
    JSON.parse(JSON.stringify(value, (key, field) => (key.startsWith("x-") ? undefined : field)));

  // Then only runtime values participate in the create identity.
  expect(base(annotated)).toBe(base(strip(annotated)));
  expect(base(limited)).toBe(base(strip(limited)));
});

test.each([
  ["logging options", { logging: { options: { "x-tag": "a" } } }, { logging: { options: { "x-tag": "b" } } }],
  ["gpu options", { gpus: [{ options: { "x-mig": "a" } }] }, { gpus: [{ options: { "x-mig": "b" } }] }],
  ["sysctls", { sysctls: { "x-net": "1" } }, { sysctls: { "x-net": "2" } }],
  [
    "limits.memory",
    { deploy: { resources: { limits: { memory: 1024, "x-note": "a" } } } },
    { deploy: { resources: { limits: { memory: 2048, "x-note": "a" } } } },
  ],
])("changes the create identity when runtime %s change", (_, before, after) => {
  const first = fingerprint({ ...service, extensions: { compose: before } });
  const second = fingerprint({ ...service, extensions: { compose: after } });

  expect(first).not.toBe(second);
});

test.each([
  ["gpus", { gpus: "all" }, { gpus: [{ count: 1 }] }],
  [
    "reserved devices",
    { deploy: { resources: { reservations: { devices: [{ capabilities: ["gpu"] }] } } } },
    { deploy: { resources: { reservations: { devices: [{ capabilities: ["gpu"], count: 1 }] } } } },
  ],
  [
    "resource limits",
    { deploy: { resources: { limits: { memory: 1024 } } } },
    { deploy: { resources: { limits: { memory: 2048 } } } },
  ],
])("fingerprints %s from knob intent even where libpod does not realize them", (_, before, after) => {
  // Given knob intent that only some engine dialects realize.
  const plain = fingerprint(service);
  const first = fingerprint({ ...service, extensions: { compose: before } });
  const second = fingerprint({ ...service, extensions: { compose: after } });

  // Then every change in intent changes the create identity, on every provider.
  expect(new Set([plain, first, second]).size).toBe(3);
});

test("fingerprints probe identity, execution locus, argv/shell semantics and host cwd", () => {
  // Given
  const readiness = {
    kind: "command",
    command: ["ready", "a b"],
    intervalSeconds: 0,
    timeoutSeconds: 1,
    retries: 1,
  } as const;
  const baseline = fingerprint({ ...service, readiness });
  // When
  const variants = [
    fingerprint({ ...service, readiness: { ...readiness, user: ContainerUser.make("1001") } }),
    fingerprint({ ...service, readiness: { ...readiness, executionTarget: "host" } }),
    fingerprint({ ...service, readiness: { ...readiness, command: "ready a b" } }),
    fingerprint(
      { ...service, readiness: { ...readiness, executionTarget: "host" } },
      { ...plan, root: AbsolutePath.make("/tmp/other-probe-root") },
    ),
  ];
  // Then
  expect(new Set([baseline, ...variants]).size).toBe(5);
});

const fixtureRedaction = makeRedactionService();

describe("desired immutable create config", () => {
  test("distinguishes unspecified, enabled and disabled native init", () => {
    // Given / When
    const absent = fingerprint(service);
    const enabled = fingerprint({ ...service, init: true });
    const disabled = fingerprint({ ...service, init: false });
    // Then
    expect(new Set([absent, enabled, disabled]).size).toBe(3);
    expect(fingerprint({ ...service, init: true })).toBe(enabled);
  });
  test("includes Podman's runtime defaults in the mount-list-only fingerprint", () => {
    // Given the default plan without authored networks or bridge aliases.
    // When / Then the mount-only create projection stays pinned.
    expect(fingerprint(service)).toBe("v4:d51d0228c719295b88debb3ce94009976793029b6c7e22b3f0d4a3af833391e5");
  });

  test("invalidates numeric image-renumber fingerprints once while ordinary containers keep their bytes", () => {
    const minimal = makeServicePlanFixture({ type: "web", provider: ProviderId.make("lando") });
    const planFor = (value: ServicePlan): AppPlan =>
      makeExecutableAppPlanFixture({
        id: AppId.make("fp"),
        name: "fp",
        slug: "fp",
        root: AbsolutePath.make("/tmp/fp"),
        provider: value.provider,
        services: { [value.name]: value },
        primaryService: undefined,
      });
    const minimalFingerprint = (value: ServicePlan) =>
      Result.getOrThrow(commonContainerLabels(planFor(value), value, undefined, "docker"))[
        CREATE_CONFIG_LABEL
      ];

    // Given an ordinary explicit user, its fingerprint matches the previous release bytes.
    const ordinary = makeServicePlanFixture({
      ...minimal,
      user: "node",
      processUser: { source: "user", user: "node" },
    });
    expect(minimalFingerprint(ordinary)).toBe(
      "v4:162867dc3062b52a23b423335334549bbc0b4e00dcb2f5808679505623fb3d86",
    );
    // The composed build user and the process-user source label do not change it.
    expect(minimalFingerprint({ ...ordinary, user: "builder" })).toBe(minimalFingerprint(ordinary));
    expect(
      minimalFingerprint({
        ...ordinary,
        processUser: { source: "project-user", user: "node" },
        projectUser: { name: "node", uid: 33, gid: 33 },
      }),
    ).toBe(
      minimalFingerprint({
        ...ordinary,
        processUser: { source: "user", user: "node" },
        projectUser: { name: "node", uid: 33, gid: 33 },
      }),
    );

    // Given the old numeric image-renumber label, the corrected explicit user must not reuse it.
    const brokenProjectUser = {
      name: "1000",
      uid: 1000,
      gid: 1000,
    };
    const brokenMapping = { "@lando/core/project-user-mapping": "image-renumber" };
    const broken = makeServicePlanFixture({
      ...minimal,
      user: "root",
      processUser: { source: "user", user: "root" },
      projectUser: brokenProjectUser,
      extensions: brokenMapping,
    });
    expect(minimalFingerprint(broken)).not.toBe(
      "v4:21a60358fe3c2b3d0783107b20080800adc7f7a4146ae833e7e2d29a713a2d08",
    );

    // Given the parent numeric image-renumber service, its hashed user moves from the composed label to the host ids it runs as.
    const parent = makeServicePlanFixture({
      ...minimal,
      user: "2000:2000",
      processUser: { source: "project-user", user: "1000:1000" },
      projectUser: brokenProjectUser,
      extensions: brokenMapping,
    });
    expect(minimalFingerprint(parent)).not.toBe(
      "v4:0d254ebc5eb12b95eaf55eaaa5387d729ae58ef576a9d290fda7f2339e9bfadd",
    );
  });
  test("keeps explicit shared membership attachments and fingerprint byte-identical to the legacy plan", () => {
    // Given
    const explicit = {
      ...plan,
      networking: landoNetworkingPlan({
        slug: plan.slug,
        serviceNames: [service.name],
        sharedCrossAppNetwork: true,
      }),
    };
    // When
    const actual = fingerprint(service, explicit);
    // Then
    expect(actual).toBe(fingerprint(service));
  });

  test.each(["membership", "bridge aliases", "authored aliases"])("fingerprints %s changes", (change) => {
    // Given one member service and an authored network.
    const networking = (changed: boolean) =>
      landoNetworkingPlan({
        slug: plan.slug,
        serviceNames: [service.name],
        sharedCrossAppNetwork: true,
        bridgeAliases: changed && change === "bridge aliases" ? { web: ["frontend"] } : {},
        authoredNetworks:
          changed && change === "membership"
            ? []
            : [
                {
                  key: "extra",
                  external: false,
                  members: { web: changed && change === "authored aliases" ? ["alias"] : [] },
                },
              ],
      });
    // When / Then attachment changes alter the immutable create identity.
    expect(fingerprint(service, { ...plan, networking: networking(true) })).not.toBe(
      fingerprint(service, { ...plan, networking: networking(false) }),
    );
  });
  test("distinguishes literal, reference, raw composite, and encoded composite identities", () => {
    // Given
    const values = [
      "${secret:TOKEN}",
      { _tag: "SecretRef", reference: "TOKEN" },
      { _tag: "BoundText", parts: ["prefix", { reference: "TOKEN", encoding: "raw" }] },
      { _tag: "BoundText", parts: ["prefix", { reference: "TOKEN", encoding: "uri-component" }] },
    ] as const;
    // When
    const fingerprints = values.map((value) => fingerprint({ ...service, environment: { TOKEN: value } }));
    // Then
    expect(new Set(fingerprints).size).toBe(values.length);
  });

  type FingerprintChange = Partial<Omit<ServicePlan, "connection" | "nonSqlCreds" | "sqlite">>;
  const changes: ReadonlyArray<readonly [string, FingerprintChange]> = [
    ["environment", { environment: { MODE: "after" } }],
    ["command", { command: ["sleep", "60"] }],
    ["entrypoint", { entrypoint: ["/entrypoint"] }],
    ["image ref", { artifact: { kind: "ref", ref: "nginx:other", digest: "sha256:before" } }],
    ["image digest", { artifact: { kind: "ref", ref: "nginx:1.27-alpine", digest: "sha256:after" } }],
    ["working directory", { workingDirectory: PortablePath.make("/work") }],
    ["process user", { user: "1000:1000", processUser: { source: "user" as const, user: "1000:1000" } }],
    [
      "app mount",
      {
        mounts: [
          {
            type: "bind",
            role: "app",
            source: plan.root,
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "passthrough",
            excludes: [],
            includes: [],
          },
        ],
      },
    ],
    [
      "bind",
      {
        mounts: [
          {
            type: "bind",
            source: "/config",
            target: PortablePath.make("/config"),
            readOnly: true,
            realization: "passthrough",
            createHostPath: false,
          },
        ],
      },
    ],
    [
      "storage subpath",
      {
        mounts: [
          {
            type: "volume",
            store: "data",
            target: PortablePath.make("/data"),
            readOnly: false,
            subpath: "tenant",
          },
        ],
      },
    ],
    ["healthcheck", { healthcheck: { kind: "none", intervalSeconds: 10, timeoutSeconds: 5, retries: 3 } }],
    ["exposed port", { endpoints: [{ kind: "internal", port: 8080, protocol: "tcp" }] }],
    ["host alias", { hostAliases: [{ hostname: "gateway", ip: "192.0.2.1" }] }],
    ["user labels", { extensions: { compose: { labels: { role: "web" } } } }],
    ["host config knob", { extensions: { compose: { privileged: true } } }],
    ["top-level knob", { extensions: { compose: { stop_signal: "SIGQUIT" } } }],
    ["query knob", { extensions: { compose: { platform: "linux/arm64" } } }],
    [
      "tmpfs options",
      {
        mounts: [
          {
            type: "tmpfs",
            target: PortablePath.make("/scratch"),
            readOnly: true,
            options: "size=64m,mode=1777",
          },
        ],
      },
    ],
  ];
  test.each(changes)("changes the fingerprint for %s drift", (_name, change) => {
    // Given two desired configurations differing in one immutable input.
    const updated = { ...service, ...change };
    // When both label sets are emitted.
    const actual = fingerprint(updated);
    // Then drift is visible without putting configuration bytes in labels.
    expect(actual).not.toBe(fingerprint(service));
    expect(actual).toMatch(/^v4:[a-f0-9]{64}$/u);
  });

  test("normalizes command and entrypoint representations without sorting argv", () => {
    // Given equivalent shell-command and entrypoint representations.
    const authored = { ...service, command: "sleep 60", entrypoint: "/bin/tool" };
    const normalized = { ...service, command: ["sh", "-c", "sleep 60"], entrypoint: ["/bin/tool"] };
    // When fingerprints are emitted.
    const actual = fingerprint(authored);
    // Then equivalent create arguments match and reordered arguments do not.
    expect(actual).toBe(fingerprint(normalized));
    expect(actual).not.toBe(fingerprint({ ...normalized, command: ["sleep 60", "-c", "sh"] }));
  });

  test("ignores bind sync metadata but fingerprints its physical volume identity", () => {
    const mount = {
      type: "bind",
      source: "/host/app",
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "app-mount",
    } as const;
    const before: ServicePlan = makeServicePlanFixture({ ...service, mounts: [mount] });
    const metadataOnly: ServicePlan = makeServicePlanFixture({
      ...before,
      mounts: [{ ...mount, role: "app", excludes: ["vendor"], includes: [".git"] }],
    });
    const changedIdentity: ServicePlan = makeServicePlanFixture({
      ...before,
      mounts: [{ ...mount, mountKey: "mount-deadbeef" }],
    });
    expect(fingerprint(metadataOnly)).toBe(fingerprint(before));
    expect(fingerprint(changedIdentity)).not.toBe(fingerprint(before));
  });

  test("fingerprints tmpfs runtime options independently of its target", () => {
    const mount = {
      type: "tmpfs",
      target: PortablePath.make("/scratch"),
      readOnly: false,
      options: "size=64m",
    } as const;
    const before: ServicePlan = makeServicePlanFixture({ ...service, mounts: [mount] });
    const after: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [{ ...mount, options: "size=128m" }],
    });
    expect(fingerprint(after)).not.toBe(fingerprint(before));
  });

  test("changes the fingerprint when publication bindAddress changes", () => {
    // Given two published endpoints that differ only in host bind.
    const published = (bindAddress: string): ServicePlan =>
      makeServicePlanFixture({
        ...service,
        endpoints: [
          {
            kind: "published",
            port: 80,
            protocol: "http",
            publication: { bindAddress, hostPort: 8080 },
          },
        ],
      });
    // When both label sets are emitted.
    const loopback = fingerprint(published("127.0.0.1"));
    const lan = fingerprint(published("0.0.0.0"));
    // Then a bind change is visible create-config drift.
    expect(lan).not.toBe(loopback);
    expect(lan).toMatch(/^v4:[a-f0-9]{64}$/u);
  });

  test("ignores map order, metadata, runtime host ports, and unrelated extensions", () => {
    // Given identical desired create config with different runtime observations.
    const endpoint = { kind: "published" as const, port: 8080, protocol: "http" as const, publication: {} };
    const observedBefore = { ...endpoint, materialization: { hostPort: 32001, bindAddress: "127.0.0.1" } };
    const observedAfter = { ...endpoint, materialization: { hostPort: 32002, bindAddress: "127.0.0.1" } };
    const before: ServicePlan = makeServicePlanFixture({ ...service, endpoints: [observedBefore] });
    const after: ServicePlan = makeServicePlanFixture({
      ...before,
      environment: { PASSWORD: "${secret:db/password}", MODE: "before" },
      endpoints: [observedAfter],
      metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z") },
      extensions: { unrelated: { probe: "different" } },
    });
    // When the labels are emitted for both plans.
    const actual = fingerprint(after, { ...plan, metadata: after.metadata });
    // Then allocation and observation changes leave the desired digest stable.
    expect(actual).toBe(fingerprint(before));
  });

  test("ignores artifact provenance so marking a built image does not recreate its container", () => {
    // Given the same built image before and after it carries its build provenance.
    const built: ServicePlan = makeServicePlanFixture({
      ...service,
      artifact: { kind: "ref", ref: "lando-build-web", digest: "sha256:b" },
    });
    const marked: ServicePlan = makeServicePlanFixture({
      ...built,
      artifact: { kind: "ref", ref: "lando-build-web", digest: "sha256:b", origin: "build" },
    });
    // When / Then the create identity is unchanged.
    expect(fingerprint(marked)).toBe(fingerprint(built));
  });

  test("hashes desired secret references and literal config without consulting redaction state", () => {
    // Given authored secret references and a literal env-file-equivalent value.
    const desired = {
      ...service,
      environment: { PASSWORD: "${secret:db/password}", LITERAL: "credential-canary" },
    };
    const before = fingerprint(desired);
    Effect.runSync(fixtureRedaction.registerValues(["credential-canary", "${secret:db/password}"]));
    // When registered redaction values change before another label emission.
    const after = fingerprint(desired);
    // Then redaction cannot collapse distinct desired values or expose raw values in the label.
    expect(after).toBe(before);
    expect(after).toMatch(/^v4:[a-f0-9]{64}$/u);
    expect(after).not.toContain("credential-canary");
    expect(after).not.toBe(
      fingerprint({ ...desired, environment: { ...desired.environment, PASSWORD: "${secret:db/other}" } }),
    );
    expect(after).not.toBe(
      fingerprint({ ...desired, environment: { ...desired.environment, LITERAL: "other-credential" } }),
    );
  });

  const hostProxyContractDigestOf = (session: string): string => sha256Hex(session).slice(0, 16);
  const trustedHostProxyExtension = (session: string): ServicePlan["extensions"] => ({
    [HOST_PROXY_TRANSPORT_EXTENSION_KEY]: { contractDigest: hostProxyContractDigestOf(session) },
  });
  const hostProxySessionMounts = (source: string): ServicePlan["mounts"] =>
    [
      "/run/lando/host-proxy",
      "/run/lando/host-proxy.sock",
      "/usr/local/bin/lando",
      "/usr/local/bin/xdg-open",
      "/usr/local/bin/open",
    ].map((target) => ({
      type: "bind" as const,
      source,
      target: PortablePath.make(target),
      readOnly: true,
      realization: "passthrough" as const,
    }));

  test("normalizes trusted host-proxy overlays without token/session/app env", () => {
    // Given an overlay: trusted contract digest, container-facing directory and shim binds, no credential env.
    const overlay: ServicePlan = makeServicePlanFixture({
      ...service,
      environment: {
        ...service.environment,
        LANDO_HOST_IP: "192.0.2.9",
        LANDO_HOST_PROXY_SOCKET: "/run/lando/host-proxy/sock",
        LANDO_HOST_PROXY_URL: "http://gateway:32001",
        LANDO_HOST_PROXY_TRANSPORT: "tcp-host-gateway",
        LANDO_HOST_PROXY_DEPTH: "0",
        SSH_AUTH_SOCK: "/run/lando/ssh-agent/agent.sock",
        GNUPGHOME: "/tmp/lando-gnupg",
        LANDO_GPG_AGENT_SOCKET: "/run/lando/gpg-agent/S.gpg-agent",
        LANDO_GPG_KEYRING: "/run/lando/gpg-agent-keys",
      },
      mounts: [
        ...hostProxySessionMounts("/session/one"),
        ...["/run/lando/ssh-agent", "/run/lando/gpg-agent", "/run/lando/gpg-agent-keys"].map((target) => ({
          type: "bind" as const,
          source: "/session/one",
          target: PortablePath.make(target),
          readOnly: true,
          realization: "passthrough" as const,
        })),
      ],
      extensions: trustedHostProxyExtension("session-1"),
    });
    // When the label is computed for the overlay-bearing plan.
    const actual = fingerprint(overlay);
    // Then trusted session binds (including credentials) and remaining host-proxy env do not drift create-config.
    expect(actual).toBe(fingerprint(service));
    expect(actual).toBe(
      fingerprint({
        ...overlay,
        environment: {
          ...overlay.environment,
          LANDO_HOST_PROXY_URL: "http://gateway:32002",
          LANDO_HOST_PROXY_DEPTH: "1",
        },
        mounts: overlay.mounts.map((mount) => ({ ...mount, source: "/session/two" })),
        extensions: trustedHostProxyExtension("session-2"),
      }),
    );
    expect(Result.getOrThrow(commonContainerLabels(plan, overlay))[HOST_PROXY_CONTRACT_LABEL]).toBe(
      hostProxyContractDigestOf("session-1"),
    );
    expect(actual).not.toBe(
      fingerprint({
        ...service,
        environment: { ...service.environment, SSH_AUTH_SOCK: "/custom/auth.sock" },
      }),
    );
    expect(actual).not.toBe(
      fingerprint({ ...service, environment: { ...service.environment, LANDO_CUSTOM: "authored" } }),
    );
    expect(actual).not.toBe(
      fingerprint({
        ...service,
        mounts: [
          {
            type: "bind",
            source: "/authored",
            target: PortablePath.make("/usr/local/bin/lando"),
            readOnly: true,
            realization: "passthrough",
          },
        ],
      }),
    );
  });

  test("legacy env-only host-proxy overlay does not exclude session binds from create-config", () => {
    // Given the pre-credentials-file overlay: SESSION/TOKEN/APP env and socket/shim binds, no trusted extension.
    const legacy: ServicePlan = makeServicePlanFixture({
      ...service,
      environment: {
        ...service.environment,
        LANDO_HOST_PROXY_SESSION: "session-1",
        LANDO_HOST_PROXY_TOKEN: "token-1",
        LANDO_HOST_PROXY_APP: "app-1",
        LANDO_HOST_PROXY_SOCKET: "/run/lando/host-proxy.sock",
        LANDO_HOST_PROXY_TRANSPORT: "unix-socket",
      },
      mounts: hostProxySessionMounts("/session/legacy").filter(
        (mount) => mount.target !== "/run/lando/host-proxy.sock",
      ),
    });
    // When fingerprints are compared against the bare service and a source rotation.
    const bare = fingerprint(service);
    const withBinds = fingerprint(legacy);
    const rotated = fingerprint({
      ...legacy,
      mounts: legacy.mounts.map((mount) => ({ ...mount, source: "/session/legacy-2" })),
    });
    // Then env alone never stamps a session label or excludes host-proxy binds from the digest.
    expect(Result.getOrThrow(commonContainerLabels(plan, legacy))[HOST_PROXY_CONTRACT_LABEL]).toBeUndefined();
    expect(withBinds).not.toBe(bare);
    expect(rotated).not.toBe(withBinds);
    // And a forged session label still cannot unlock bind exclusion without the trusted extension.
    expect(
      fingerprint({
        ...legacy,
        extensions: {
          compose: { labels: { [HOST_PROXY_CONTRACT_LABEL]: hostProxyContractDigestOf("session-1") } },
        },
      }),
    ).toBe(withBinds);
  });

  test("trusted extension excludes the container-facing directory bind from create-config", () => {
    // Given only the container-facing directory bind under a trusted extension.
    const withCredentials: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "bind",
          source: "/run/session/container",
          target: PortablePath.make("/run/lando/host-proxy"),
          readOnly: true,
          realization: "passthrough",
        },
      ],
      extensions: trustedHostProxyExtension("session-credentials"),
    });
    // When sources rotate under the same trusted digest.
    const rotated = {
      ...withCredentials,
      mounts: withCredentials.mounts.map((mount) => ({ ...mount, source: "/run/session/container-2" })),
    };
    // Then credentials remain outside create-config identity.
    expect(fingerprint(withCredentials)).toBe(fingerprint(service));
    expect(fingerprint(rotated)).toBe(fingerprint(service));
  });

  test("fingerprints a supervised stop tuple once, whatever the authored spelling", () => {
    const helperBind = {
      type: "bind" as const,
      origin: "integration" as const,
      source: "/helper",
      target: PortablePath.make("/run/lando/helper"),
      readOnly: true,
      realization: "passthrough" as const,
    };
    const supervised = (compose: Record<string, unknown>): ServicePlan =>
      makeServicePlanFixture({
        ...service,
        command: ["npm", "run", "start"],
        mounts: [helperBind],
        extensions: { "@lando/core/command-supervision": "service-run", compose },
      });
    // Equivalent spellings of one signal are one create identity.
    expect(fingerprint(supervised({ stop_signal: "TERM" }))).toBe(
      fingerprint(supervised({ stop_signal: "SIGTERM" })),
    );
    // The signal and the deadline are the supervision tuple, so a changed one still drifts.
    expect(fingerprint(supervised({ stop_signal: "SIGUSR1" }))).not.toBe(
      fingerprint(supervised({ stop_signal: "SIGTERM" })),
    );
    expect(fingerprint(supervised({ stop_grace_period: 30 }))).not.toBe(
      fingerprint(supervised({ stop_grace_period: 31 })),
    );
    // An unsupervised service keeps the preserved-knob identity it always had.
    const unsupervised = (stop_signal: string): ServicePlan =>
      makeServicePlanFixture({ ...service, extensions: { compose: { stop_signal } } });
    expect(fingerprint(unsupervised("TERM"))).not.toBe(fingerprint(unsupervised("SIGTERM")));
  });

  test("overrides a user-supplied fingerprint and excludes the agent session label", () => {
    // Given spoofed self-label input and per-apply agent-session metadata.
    const spoofed = { ...service, extensions: { compose: { labels: { [CREATE_CONFIG_LABEL]: "spoofed" } } } };
    // When final create labels are built.
    const labels = Result.getOrThrow(
      commonContainerLabels(plan, spoofed, { [AGENT_SESSION_LABEL]: "session-1" }),
    );
    // Then the self-label is computed last and never hashes itself or a session id.
    expect(labels[CREATE_CONFIG_LABEL]).toBe(fingerprint(service));
    expect(labels[AGENT_SESSION_LABEL]).toBe("session-1");
  });

  test("emits the fingerprint label on the direct create request", () => {
    // Given / When
    const body = Result.getOrThrow(containerCreateBodyFragment(plan, service));
    // Then
    expect(body).toMatchObject({ Labels: { [CREATE_CONFIG_LABEL]: fingerprint(service) } });
  });
});
