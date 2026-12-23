import { describe, expect, test } from "bun:test";

import {
  ContainerPlanError,
  fingerprintInspectPublishPorts,
  fingerprintPlannedPublishPorts,
  mergeAppliedPlan,
  mountSuffix,
  serviceContainerName,
} from "@lando/container-runtime/plan";
import {
  AbsolutePath,
  type AppPlan,
  type AppliedAppPlan,
  HealthcheckInput,
  PortablePath,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Result, Schema } from "effect";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import {
  commonContainerLabels,
  containerCreateBodyFragment,
  containerHostConfigFragment,
  containerPortBindings,
  envArrayFromRecord,
} from "../src/service-create-request.ts";
import { loweringFailure } from "./support/lowering.ts";

const plan = {
  valueModel: 1,
  id: "app-id",
  name: "myapp",
  slug: "myapp",
  fileSync: [] as AppPlan["fileSync"],
  extensions: {},
} as AppPlan;

const service = {
  name: "web",
  environment: { FOO: "bar", BAZ: "qux" },
  processUser: { source: "image" },
  artifact: { kind: "ref", ref: "nginx:latest" },
  command: "echo hi",
  entrypoint: "docker-entrypoint.sh",
  workingDirectory: "/app",
  healthcheck: {
    kind: "command",
    command: "curl --fail http://localhost:8080/health || exit 1",
    intervalSeconds: 30,
    timeoutSeconds: 5,
    retries: 3,
    startPeriodSeconds: 10,
  },
  endpoints: [
    {
      kind: "published",
      port: 8080,
      protocol: "tcp",
      publication: { bindAddress: "127.0.0.1", hostPort: 38080 },
    },
    { kind: "internal", port: 9090, protocol: "tcp" },
  ],
  mounts: [
    {
      type: "bind",
      source: "/host/app",
      target: "/app",
      readOnly: true,
      realization: "passthrough",
      role: "app",
    },
    { type: "bind", source: "/host/cache", target: "/cache", readOnly: false, realization: "passthrough" },
    { type: "volume", store: "lando-cache-npm", target: "/home/node/.npm", readOnly: false },
  ],
  hostAliases: [],
  routes: [],
  extensions: {},
} as unknown as ServicePlan;

describe("container plan helpers", () => {
  test("delivers a read-only named volume at a simple container target", () => {
    // Given a borrowed volume, not an app-owned store.
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "volume",
          store: "lando-ssh-agent",
          target: PortablePath.make("/run/lando/ssh-agent"),
          readOnly: true,
        },
      ],
    });
    // When
    const host = Result.getOrThrow(containerHostConfigFragment(plan, mounted));
    // Then
    expect(host.Binds).toEqual(["lando-ssh-agent:/run/lando/ssh-agent:ro"]);
  });
  test.each(["passthrough", "accelerated"] as const)(
    "preserves colon targets in API Mounts when %s",
    (realization) => {
      // Given
      const target = PortablePath.make("/home/user:ro");
      const withColons: ServicePlan = makeServicePlanFixture({
        ...service,
        mounts: [
          {
            type: "bind",
            source: "/host/app",
            target,
            readOnly: true,
            realization,
            role: "app",
            ...(realization === "accelerated" ? { mountKey: "app-mount" } : {}),
          },
          {
            type: "bind",
            source: "/host/cache",
            target: PortablePath.make("/cache:v1"),
            readOnly: false,
            realization,
            ...(realization === "accelerated" ? { mountKey: "mount-deadbeef" } : {}),
          },
          { type: "volume", store: "data", target: PortablePath.make("/data:v1"), readOnly: true },
          {
            type: "bind",
            source: "/host/config",
            target: PortablePath.make("/etc/config:v1"),
            readOnly: true,
            realization: "passthrough",
          },
        ],
        extensions: { compose: { configs: [{ source: "config", target: "/etc/config:v1" }] } },
      });
      // When
      const host = Result.getOrThrow(
        containerHostConfigFragment(
          {
            ...plan,
            root: AbsolutePath.make("/host"),
            extensions: { compose: { configs: { config: { file: "config" } } } },
          },
          withColons,
        ),
      );
      // Then
      expect(host.Mounts).toEqual([
        {
          Type: realization === "accelerated" ? "volume" : "bind",
          Source: realization === "accelerated" ? "myapp-web-app-mount" : "/host/app",
          Target: target,
          ReadOnly: true,
          ...(realization === "accelerated" ? {} : { BindOptions: { CreateMountpoint: true } }),
        },
        {
          Type: realization === "accelerated" ? "volume" : "bind",
          Source: realization === "accelerated" ? "myapp-web-mount-deadbeef" : "/host/cache",
          Target: "/cache:v1",
          ReadOnly: false,
          ...(realization === "accelerated" ? {} : { BindOptions: { CreateMountpoint: true } }),
        },
        { Type: "volume", Source: "data", Target: "/data:v1", ReadOnly: true },
        {
          Type: "bind",
          Source: "/host/config",
          Target: "/etc/config:v1",
          ReadOnly: true,
          BindOptions: { CreateMountpoint: true },
        },
      ]);
      expect(host).not.toHaveProperty("Binds");
    },
  );

  test("binds the sync volume of the service that owns an accelerated mount's session", () => {
    // Given
    const job: ServicePlan = makeServicePlanFixture({
      ...service,
      name: ServiceName.make("web-prepare"),
      mounts: [
        {
          type: "bind",
          source: "/host/app",
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "accelerated",
          role: "app",
          mountKey: "app-mount",
          syncOwner: "web",
        },
      ],
    });
    // When
    const host = Result.getOrThrow(containerHostConfigFragment(plan, job));
    // Then
    expect(host.Binds).toEqual(["myapp-web-app-mount:/app"]);
  });

  test("owner and syncOwner mounts share the s-- volume on a stamped scratch plan", () => {
    // Given a stamped scratch plan whose recorded session still says user
    const scratchPlan = {
      ...plan,
      extensions: { "@lando/core/scratch": { id: "myapp" } },
      fileSync: [
        {
          engineId: "mutagen",
          session: {
            app: { kind: "user", id: "app-id", root: "/host" },
            service: "web",
            mountKey: "app-mount",
          },
        },
      ],
    } as unknown as AppPlan;
    const mount = {
      type: "bind",
      source: "/host/app",
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      role: "app",
      mountKey: "app-mount",
    } as const;
    const owner: ServicePlan = makeServicePlanFixture({ ...service, mounts: [mount] });
    const job: ServicePlan = makeServicePlanFixture({
      ...service,
      name: ServiceName.make("web-prepare"),
      mounts: [{ ...mount, syncOwner: "web" }],
    });
    // When / Then both attach the volume Mutagen syncs, in the s-- namespace
    expect(Result.getOrThrow(containerHostConfigFragment(scratchPlan, owner)).Binds).toEqual([
      "s--myapp-web-app-mount:/app",
    ]);
    expect(Result.getOrThrow(containerHostConfigFragment(scratchPlan, job)).Binds).toEqual([
      "s--myapp-web-app-mount:/app",
    ]);
  });

  test("omits ExtraHosts when host aliases are empty", () => {
    // Given
    const withoutAliases = { ...service, hostAliases: [] };
    // When
    const hostConfig = Result.getOrThrow(containerHostConfigFragment(plan, withoutAliases));
    // Then
    expect(hostConfig).not.toHaveProperty("ExtraHosts");
  });

  test.each([
    {
      aliases: [{ hostname: "host.lando.internal", ip: "host-gateway" }],
      expected: ["host.lando.internal:host-gateway"],
    },
    {
      aliases: [
        { hostname: "host.lando.internal", ip: "host-gateway" },
        { hostname: "api.local", ip: "10.0.0.1" },
      ],
      expected: ["host.lando.internal:host-gateway", "api.local:10.0.0.1"],
    },
  ])("renders host aliases in order when given $expected", ({ aliases, expected }) => {
    // Given
    const withAliases = { ...service, hostAliases: aliases };
    // When
    const hostConfig = Result.getOrThrow(containerHostConfigFragment(plan, withAliases));
    // Then
    expect(hostConfig.ExtraHosts).toEqual(expected);
  });

  test("retains prior services only for a partial apply that does not name every service", () => {
    const oldService = { ...service, name: "database" } as ServicePlan;
    const changedService = { ...service, environment: { UPDATED: "yes" } } as ServicePlan;
    const previous = {
      ...appliedPlanRecord(plan),
      routes: [],
      stores: [],
      services: { database: oldService, web: service },
    } as AppliedAppPlan;
    const incoming = {
      ...appliedPlanRecord(plan),
      routes: [],
      stores: [],
      services: { web: changedService },
    } as AppliedAppPlan;

    expect(mergeAppliedPlan(previous, incoming).services).toEqual({
      [ServiceName.make("database")]: oldService,
      [ServiceName.make("web")]: changedService,
    });
    expect(mergeAppliedPlan(previous, incoming, { complete: true }).services).toEqual({
      [ServiceName.make("web")]: changedService,
    });
    expect(mergeAppliedPlan(previous, incoming, { complete: false }).services).toEqual({
      [ServiceName.make("database")]: oldService,
      [ServiceName.make("web")]: changedService,
    });
    expect(incoming).toBe(mergeAppliedPlan(undefined, incoming));
    expect(incoming).toBe(mergeAppliedPlan(undefined, incoming, { complete: true }));
  });

  test("converts env records and mount read-only suffixes", () => {
    expect(envArrayFromRecord({ FOO: "bar", BAZ: "qux" })).toEqual(["FOO=bar", "BAZ=qux"]);
    expect(mountSuffix(true)).toBe(":ro");
    expect(mountSuffix(false)).toBe("");
  });

  test("builds common labels and host config fragments", () => {
    const serviceWithLabels: ServicePlan = makeServicePlanFixture({
      ...service,
      extensions: {
        compose: {
          labels: {
            "example.com/role": "web",
            "dev.lando.app": "user-value",
            "skip-number": 42,
            "skip-null": null,
          },
        },
      },
    });

    expect(
      Result.getOrThrow(commonContainerLabels(plan, serviceWithLabels, { "dev.lando.scratch": "TRUE" })),
    ).toEqual({
      "example.com/role": "web",
      "dev.lando.app": "app-id",
      "dev.lando.service": "web",
      "dev.lando.scratch": "TRUE",
      [CREATE_CONFIG_LABEL]: expect.stringMatching(/^v4:[a-f0-9]{64}$/u),
    });

    expect(Result.getOrThrow(containerHostConfigFragment(plan, service))).toEqual({
      PortBindings: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "38080" }] },
      Binds: ["/host/app:/app:ro", "/host/cache:/cache", "lando-cache-npm:/home/node/.npm"],
    });
  });

  test("uses a local endpoint copy for PortBindings without rewriting desired state", () => {
    const unpinned: ServicePlan = makeServicePlanFixture({
      ...service,
      endpoints: [
        { kind: "published", port: 8080, protocol: "tcp", publication: { bindAddress: "127.0.0.1" } },
      ],
    });
    const localCopy = [
      {
        kind: "published" as const,
        port: 8080,
        protocol: "tcp" as const,
        publication: { bindAddress: "127.0.0.1", hostPort: 30_000 },
      },
    ];
    expect(
      Result.getOrThrow(containerHostConfigFragment(plan, unpinned, { endpoints: localCopy })),
    ).toMatchObject({
      PortBindings: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "30000" }] },
    });
    expect(unpinned.endpoints[0]).toEqual({
      kind: "published",
      port: 8080,
      protocol: "tcp",
      publication: { bindAddress: "127.0.0.1" },
    });
  });

  test("emits option-bearing mounts as HostConfig Mounts without duplicate Binds", () => {
    const serviceWithMountOptions: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "bind",
          source: "/host/existing",
          target: PortablePath.make("/existing"),
          readOnly: true,
          createHostPath: false,
          realization: "passthrough",
        },
        {
          type: "bind",
          source: "/host/synced",
          target: PortablePath.make("/synced"),
          readOnly: false,
          createHostPath: false,
          realization: "accelerated",
          mountKey: "mount-deadbeef",
        },
        {
          type: "bind",
          source: "/host/ordinary",
          target: PortablePath.make("/ordinary"),
          readOnly: false,
          realization: "passthrough",
        },
        {
          type: "volume",
          store: "lando-data",
          target: PortablePath.make("/data"),
          readOnly: true,
          subpath: "tenant",
        },
        { type: "volume", store: "lando-cache", target: PortablePath.make("/cache"), readOnly: false },
      ],
    });

    const hostConfig = Result.getOrThrow(containerHostConfigFragment(plan, serviceWithMountOptions));

    expect(hostConfig).toEqual({
      PortBindings: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "38080" }] },
      Binds: ["myapp-web-mount-deadbeef:/synced", "/host/ordinary:/ordinary", "lando-cache:/cache"],
      Mounts: [
        {
          Type: "bind",
          Source: "/host/existing",
          Target: "/existing",
          ReadOnly: true,
          BindOptions: { CreateMountpoint: false },
        },
        {
          Type: "volume",
          Source: "lando-data",
          Target: "/data",
          ReadOnly: true,
          VolumeOptions: { Subpath: "tenant" },
        },
      ],
    });
  });

  test("rejects duplicate targets rather than dropping an overlapping bind", () => {
    const serviceWithOverlap: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        ...service.mounts,
        {
          type: "bind",
          source: "/host/app",
          target: PortablePath.make("/app"),
          readOnly: true,
          createHostPath: false,
          realization: "passthrough",
        },
      ],
    });

    expect(loweringFailure(containerHostConfigFragment(plan, serviceWithOverlap))).toMatchObject({
      _tag: "ServiceLoweringError",
      fragment: "mounts",
    });
  });

  test.each([
    { target: "/scratch", readOnly: false, options: undefined, expected: "" },
    { target: "/scratch:v1", readOnly: false, options: "size=64m", expected: "size=64m" },
    {
      target: "/scratch",
      readOnly: true,
      options: "size=64m,mode=1777,noexec",
      expected: "ro,size=64m,mode=1777,noexec",
    },
  ])("realizes tmpfs at $target with $expected", ({ target, readOnly, options, expected }) => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "tmpfs",
          target: PortablePath.make(target),
          readOnly,
          ...(options === undefined ? {} : { options }),
        },
      ],
    });
    const host = Result.getOrThrow(containerHostConfigFragment(plan, mounted));
    expect(host.Tmpfs).toEqual({ [target]: expected });
    expect(host).not.toHaveProperty("Mounts");
    expect(host).not.toHaveProperty("Binds");
  });

  test("retains a nested bind beneath a volume in plan order", () => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        { type: "volume", store: "vendor", target: PortablePath.make("/app/vendor"), readOnly: false },
        {
          type: "bind",
          source: "/host/sdk",
          target: PortablePath.make("/app/vendor/acme/sdk"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
    });
    const host = Result.getOrThrow(containerHostConfigFragment(plan, mounted));
    expect(host.Binds).toEqual(["vendor:/app/vendor", "/host/sdk:/app/vendor/acme/sdk"]);
  });

  test("preserves colon targets and canonical tmpfs options without splitting the target", () => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "tmpfs",
          target: PortablePath.make("/run:app"),
          readOnly: true,
          options: "size=67108864,mode=1770",
        },
        { type: "tmpfs", target: PortablePath.make("/ordinary"), readOnly: false, options: "size=32m" },
      ],
    });
    expect(Result.getOrThrow(containerHostConfigFragment(plan, mounted)).Tmpfs).toEqual({
      "/run:app": "ro,size=67108864,mode=1770",
      "/ordinary": "size=32m",
    });
  });

  test("realizes tmpfs mounts with and without options from the mount list", () => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        { type: "tmpfs", target: PortablePath.make("/run"), readOnly: false },
        { type: "tmpfs", target: PortablePath.make("/tmp"), readOnly: false, options: "size=64m,mode=1777" },
      ],
    });
    expect(Result.getOrThrow(containerHostConfigFragment(plan, mounted)).Tmpfs).toEqual({
      "/run": "",
      "/tmp": "size=64m,mode=1777",
    });
  });

  test("delivers canonical long-form tmpfs options to the runtime", () => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "tmpfs",
          target: PortablePath.make("/run/app"),
          readOnly: true,
          options: "size=67108864,mode=1770",
        },
      ],
    });
    expect(Result.getOrThrow(containerHostConfigFragment(plan, mounted)).Tmpfs).toEqual({
      "/run/app": "ro,size=67108864,mode=1770",
    });
  });

  test("rejects duplicate tmpfs destinations instead of overwriting options", () => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        { type: "tmpfs", target: PortablePath.make("/tmp"), readOnly: false, options: "size=64m" },
        { type: "tmpfs", target: PortablePath.make("/tmp"), readOnly: false, options: "mode=1777" },
      ],
    });
    expect(loweringFailure(containerHostConfigFragment(plan, mounted))).toMatchObject({
      _tag: "ServiceLoweringError",
      fragment: "mounts",
    });
  });

  test("rejects a Compose config grant at a planned mount target", () => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        { type: "tmpfs", target: PortablePath.make("/etc/app.ini"), readOnly: false },
        {
          type: "bind",
          source: "/srv/app/app.ini",
          target: PortablePath.make("/etc/app.ini"),
          readOnly: true,
          realization: "passthrough",
        },
      ],
      extensions: { compose: { configs: [{ source: "appini", target: "/etc/app.ini" }] } },
    });
    const withConfig = {
      ...plan,
      root: AbsolutePath.make("/srv/app"),
      extensions: { compose: { configs: { appini: { file: "app.ini" } } } },
    };
    expect(loweringFailure(containerHostConfigFragment(withConfig, mounted))).toMatchObject({
      _tag: "ServiceLoweringError",
      fragment: "mounts",
    });
  });

  test("rejects acceleration without a planner mount identity", () => {
    const mounted: ServicePlan = makeServicePlanFixture({
      ...service,
      mounts: [
        {
          type: "bind",
          source: "/host/app",
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "accelerated",
        },
      ],
    });
    expect(loweringFailure(containerHostConfigFragment(plan, mounted))).toMatchObject({
      _tag: "ServiceLoweringError",
      fragment: "mounts",
    });
  });

  test("builds common create body fields from a ref artifact", () => {
    expect(
      Result.getOrThrow(
        containerCreateBodyFragment(plan, service, {
          labels: Result.getOrThrow(commonContainerLabels(plan, service)),
          hostConfig: Result.getOrThrow(containerHostConfigFragment(plan, service)),
          networkingConfig: { EndpointsConfig: { "lando-myapp": {} } },
        }),
      ),
    ).toEqual({
      Image: "nginx:latest",
      Hostname: "lando-myapp--web",
      Env: ["FOO=bar", "BAZ=qux"],
      Cmd: ["sh", "-c", "echo hi"],
      Entrypoint: ["docker-entrypoint.sh"],
      WorkingDir: "/app",
      Healthcheck: {
        Test: ["CMD", "sh", "-c", "curl --fail http://localhost:8080/health || exit 1"],
        Interval: 30_000_000_000,
        Timeout: 5_000_000_000,
        Retries: 3,
        StartPeriod: 10_000_000_000,
      },
      ExposedPorts: { "8080/tcp": {}, "9090/tcp": {} },
      Labels: {
        "dev.lando.app": "app-id",
        "dev.lando.app-root": undefined,
        "dev.lando.service": "web",
        [CREATE_CONFIG_LABEL]: expect.stringMatching(/^v4:[a-f0-9]{64}$/u),
      },
      HostConfig: {
        PortBindings: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "38080" }] },
        Binds: ["/host/app:/app:ro", "/host/cache:/cache", "lando-cache-npm:/home/node/.npm"],
      },
      NetworkingConfig: { EndpointsConfig: { "lando-myapp": {} } },
    });
  });

  test.each([
    ["no artifact", undefined],
    ["an unbuilt build spec", { kind: "build", context: "/host/app" }],
  ] as const)("refuses to create a container from %s", (_label, artifact) => {
    const { artifact: _built, ...rest } = service;
    const unbuilt = (artifact === undefined ? rest : { ...rest, artifact }) as ServicePlan;
    expect(() => containerCreateBodyFragment(plan, unbuilt)).toThrow(ContainerPlanError);
  });

  test("applies extension start_interval as native StartInterval nanoseconds", () => {
    // Given a planned healthcheck with compose start_interval from Lando startIntervalSeconds.
    const withStartInterval = {
      ...service,
      extensions: { compose: { healthcheck: { start_interval: "2s" } } },
    };
    // When
    const body = Result.getOrThrow(containerCreateBodyFragment(plan, withStartInterval));
    // Then
    expect(body.Healthcheck).toMatchObject({
      StartInterval: 2_000_000_000,
    });
  });

  test("sends authored Compose healthcheck durations as the integer nanoseconds the Engine API takes (#3040)", () => {
    // Given Compose durations whose seconds are not exact binary fractions.
    const authored = Schema.decodeUnknownSync(HealthcheckInput)({
      test: ["CMD", "true"],
      interval: "67ms",
      timeout: "1001ms",
      start_period: "1.001s",
    });
    if (authored === false) throw new TypeError("Expected an enabled healthcheck");
    const timed = {
      ...service,
      healthcheck: {
        kind: "command",
        command: ["true"],
        intervalSeconds: authored.intervalSeconds ?? 10,
        timeoutSeconds: authored.timeoutSeconds ?? 5,
        retries: 3,
        startPeriodSeconds: authored.startPeriodSeconds,
      },
      extensions: { compose: { healthcheck: { start_interval: "1001ms" } } },
    } as ServicePlan;
    // When
    const body = Result.getOrThrow(containerCreateBodyFragment(plan, timed));
    // Then
    expect(body.Healthcheck).toEqual({
      Test: ["CMD", "true"],
      Interval: 67_000_000,
      Timeout: 1_001_000_000,
      Retries: 3,
      StartPeriod: 1_001_000_000,
      StartInterval: 1_001_000_000,
    });
  });

  test("keeps omitted, explicit-zero, and disabled healthcheck timing distinct", () => {
    // Given
    const timing = { kind: "command", command: ["true"], timeoutSeconds: 1, retries: 0 } as const;
    const omitted = { ...service, healthcheck: { ...timing, intervalSeconds: 0 } };
    const explicitZero = {
      ...service,
      healthcheck: { ...timing, intervalSeconds: 0, startPeriodSeconds: 0 },
    };
    const disabled = {
      ...service,
      healthcheck: { ...timing, kind: "none", intervalSeconds: 0 },
    } as ServicePlan;
    // When / Then
    expect(Result.getOrThrow(containerCreateBodyFragment(plan, omitted)).Healthcheck).not.toHaveProperty(
      "StartPeriod",
    );
    expect(Result.getOrThrow(containerCreateBodyFragment(plan, omitted)).Healthcheck).not.toHaveProperty(
      "StartInterval",
    );
    expect(Result.getOrThrow(containerCreateBodyFragment(plan, explicitZero)).Healthcheck).toMatchObject({
      Interval: 0,
      StartPeriod: 0,
    });
    expect(Result.getOrThrow(containerCreateBodyFragment(plan, disabled)).Healthcheck).toEqual({
      Test: ["NONE"],
    });
  });

  test.each([
    { case: "a 500us interval", healthcheck: { intervalSeconds: 0.0005 } },
    { case: "a 1ns start period", healthcheck: { startPeriodSeconds: 1e-9 } },
    { case: "a timeout that rounds to 0ns", healthcheck: { timeoutSeconds: 1e-10 } },
    { case: "an interval past the safe nanosecond range", healthcheck: { intervalSeconds: 1e8 } },
    { case: "a numeric 100ns start interval", startInterval: 1e-7 },
    { case: "an unparseable start interval", startInterval: "soon" },
  ])("refuses $case instead of sending 0, a float, or nothing", ({ healthcheck, startInterval }) => {
    // Given
    const refused = {
      ...service,
      healthcheck: { ...service.healthcheck, ...healthcheck },
      extensions:
        startInterval === undefined ? {} : { compose: { healthcheck: { start_interval: startInterval } } },
    } as ServicePlan;
    // When / Then
    expect(loweringFailure(containerCreateBodyFragment(plan, refused))).toMatchObject({
      _tag: "ServiceLoweringError",
      fragment: "healthcheck",
    });
  });

  test.each(["web", "web_1", "a".repeat(70)])("uses the container name as hostname for %s", (name) => {
    // Given a planned service, including keys requiring a hashed physical name.
    const selected = { ...service, name: ServiceName.make(name) };
    const containerName = serviceContainerName(plan, name);
    // When
    const body = Result.getOrThrow(containerCreateBodyFragment(plan, selected, { name: containerName }));
    // Then
    expect(body).toMatchObject({ name: containerName, Hostname: containerName });
  });

  test("passes the planned runtime user through to the create body", () => {
    expect(
      Result.getOrThrow(
        containerCreateBodyFragment(plan, {
          ...service,
          user: "root",
          processUser: { source: "user", user: "root" },
        }),
      ),
    ).toMatchObject({ User: "root" });
    expect(
      Result.getOrThrow(
        containerCreateBodyFragment(plan, {
          ...service,
          user: "",
          processUser: { source: "image" },
        }),
      ),
    ).not.toHaveProperty("User");
    expect(Result.getOrThrow(containerCreateBodyFragment(plan, service))).not.toHaveProperty("User");
  });

  test("uses a transient environment override without changing the service plan", () => {
    // Given
    const plannedEnvironment = service.environment;

    // When
    const body = Result.getOrThrow(
      containerCreateBodyFragment(plan, service, {
        environment: { TOKEN: "resolved-canary" },
      }),
    );

    // Then
    expect(body.Env).toEqual(["TOKEN=resolved-canary"]);
    expect(service.environment).toBe(plannedEnvironment);
    expect(service.environment).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  test("uses preserved user labels in the default create body with Lando labels winning", () => {
    const serviceWithLabels: ServicePlan = makeServicePlanFixture({
      ...service,
      extensions: {
        compose: { labels: { "example.com/role": "web", "dev.lando.service": "user-value" } },
      },
    });

    expect(Result.getOrThrow(containerCreateBodyFragment(plan, serviceWithLabels))).toMatchObject({
      Labels: {
        "example.com/role": "web",
        "dev.lando.app": "app-id",
        "dev.lando.service": "web",
      },
    });
  });

  test("groups multiple host bindings for the same container port", () => {
    expect(
      containerPortBindings([
        {
          kind: "published",
          port: 8080,
          protocol: "tcp",
          publication: { bindAddress: "127.0.0.1", hostPort: 38080 },
        },
        {
          kind: "published",
          port: 8080,
          protocol: "tcp",
          publication: { bindAddress: "0.0.0.0", hostPort: 48080 },
        },
      ]),
    ).toEqual({
      "8080/tcp": [
        { HostIp: "127.0.0.1", HostPort: "38080" },
        { HostIp: "0.0.0.0", HostPort: "48080" },
      ],
    });
  });
});

describe("publish port fingerprints", () => {
  test("planned and inspect fingerprints match for the same host ports", () => {
    // Given: a published endpoint on 127.0.0.1:38080.
    const planned = fingerprintPlannedPublishPorts([
      {
        kind: "published",
        port: 80,
        protocol: "tcp",
        publication: { bindAddress: "127.0.0.1", hostPort: 38080 },
      },
    ]);
    const inspected = fingerprintInspectPublishPorts({
      HostConfig: {
        PortBindings: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "38080" }] },
      },
    });
    // Then: fingerprints are equal.
    expect(planned).toBe(inspected);
    expect(planned.length).toBeGreaterThan(0);
  });

  test("detects a host-port mismatch", () => {
    // Given: plan wants 8080 but inspect has 38080.
    const planned = fingerprintPlannedPublishPorts([
      {
        kind: "published",
        port: 80,
        protocol: "tcp",
        publication: { bindAddress: "127.0.0.1", hostPort: 8080 },
      },
    ]);
    const inspected = fingerprintInspectPublishPorts({
      HostConfig: {
        PortBindings: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "38080" }] },
      },
    });
    // Then: fingerprints differ.
    expect(planned).not.toBe(inspected);
  });

  test("unpinned planned host ports produce an empty fingerprint", () => {
    // Given: a published endpoint with no hostPort pin.
    const planned = fingerprintPlannedPublishPorts([
      {
        kind: "published",
        port: 80,
        protocol: "tcp",
        publication: { bindAddress: "127.0.0.1" },
      },
    ]);
    const inspected = fingerprintInspectPublishPorts({
      HostConfig: {
        PortBindings: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "32768" }] },
      },
    });
    // Then: planned fingerprint is empty so bring-up will not recreate.
    expect(planned).toBe("");
    expect(inspected.length).toBeGreaterThan(0);
  });
});
