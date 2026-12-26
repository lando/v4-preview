import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { type LifecycleDialect, dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpRequest, EngineHttpResponse, PodmanApiClient } from "../src/engine-api.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { type BringUpOptions, bringUp, commonContainerLabels } from "./support/service-creation.ts";

const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;
const cache = ServiceName.make("cache");
const ANONYMOUS = "a".repeat(64);

const volumeMount = (
  target: string,
  origin: "authored" | "service" = "authored",
  store = "kept",
): ServicePlan["mounts"][number] => ({
  type: "volume",
  store,
  origin,
  target: PortablePath.make(target),
  readOnly: false,
});
const assignedPort: ServicePlan["endpoints"] = [
  {
    kind: "published",
    port: 6379,
    protocol: "tcp",
    name: "redis",
    publication: { bindAddress: "127.0.0.1" },
  },
];

const planOf = (service: Partial<ServicePlan> = {}, app: Partial<AppPlan> = {}): AppPlan => {
  const planned = makeServicePlanFixture({
    name: cache,
    type: "compose",
    provider: ProviderId.make("lando"),
    artifact: { kind: "ref", ref: "redis:7-alpine" },
    ...service,
  } as Parameters<typeof makeServicePlanFixture>[0]);
  return makeExecutableAppPlanFixture({
    id: AppId.make("volumes"),
    name: "volumes",
    slug: "volumes",
    root: AbsolutePath.make("/tmp/lando-volumes"),
    provider: ProviderId.make("lando"),
    services: { [cache]: planned },
    stores: planned.mounts.flatMap((mount) =>
      mount.type === "volume"
        ? [{ name: mount.store, scope: "service" as const, kind: "data" as const }]
        : [],
    ),
    networking: { perAppBridge: { name: "volumes-network", driver: "bridge" } },
    ...app,
  } as Parameters<typeof makeExecutableAppPlanFixture>[0]);
};

interface EngineInput {
  /** `Config.Volumes` for each successive image inspect; the last one repeats. */
  readonly imageVolumes?: ReadonlyArray<unknown>;
  readonly imageStatus?: number;
  /** The plan and mounts of the container that exists before apply. */
  readonly existing?: {
    readonly plan: AppPlan;
    readonly mounts: ReadonlyArray<object>;
    readonly running?: boolean;
  };
  readonly volumeLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly rejectFirstStart?: boolean;
  readonly missingImageOnFirstCreate?: boolean;
}

/** Records provider requests and published warnings on one timeline. */
const engineFor = (plan: AppPlan, input: EngineInput) => {
  const timeline: string[] = [];
  const warnings: Array<{ readonly code: string | undefined; readonly context: unknown }> = [];
  const snippets: unknown[] = [];
  const service = input.existing?.plan.services[cache];
  let current: { labels: unknown; mounts: ReadonlyArray<object>; running: boolean; id: string } | undefined =
    input.existing === undefined || service === undefined
      ? undefined
      : {
          labels: commonContainerLabels(input.existing.plan, service),
          mounts: input.existing.mounts,
          running: input.existing.running ?? true,
          id: "predecessor",
        };
  let inspections = 0;
  let rejectStart = input.rejectFirstStart === true;
  let missingImage = input.missingImageOnFirstCreate === true;
  const respond = ({ method, path, body }: EngineHttpRequest): EngineHttpResponse => {
    if (path.startsWith("/containers/json?")) return { status: 200, body: "[]" };
    if (path.startsWith("/images/")) {
      const volumes = input.imageVolumes?.[Math.min(inspections, input.imageVolumes.length - 1)];
      inspections += 1;
      return {
        status: input.imageStatus ?? 200,
        body: JSON.stringify({ Config: { User: "", Volumes: volumes } }),
      };
    }
    if (path.startsWith("/networks/") && method === "GET")
      return { status: 200, body: JSON.stringify(ownedNetworkInspection(plan, "volumes-network")) };
    if (path === "/volumes/create") return { status: 201, body: "{}" };
    if (path.startsWith("/volumes/")) {
      const name = path.slice("/volumes/".length);
      const labels = input.volumeLabels?.[name];
      return labels === undefined
        ? { status: 404, body: "{}" }
        : { status: 200, body: JSON.stringify({ Name: name, Labels: labels }) };
    }
    if (path.startsWith("/containers/create")) {
      if (missingImage) {
        missingImage = false;
        return { status: 404, body: "no such image" };
      }
      current = { labels: (body as { Labels: unknown }).Labels, mounts: [], running: false, id: "successor" };
      return { status: 201, body: JSON.stringify({ Id: "successor" }) };
    }
    if (method === "GET")
      return current === undefined
        ? { status: 404, body: "{}" }
        : {
            status: 200,
            body: JSON.stringify({
              Id: current.id,
              State: { Running: current.running, Status: current.running ? "running" : "created" },
              Config: { Labels: current.labels },
              Mounts: current.mounts,
              NetworkSettings: { Networks: { "volumes-network": {} } },
              HostConfig: { PortBindings: { "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: "16379" }] } },
            }),
          };
    if (method === "DELETE") {
      current = undefined;
      return { status: 204, body: "" };
    }
    if (path.endsWith("/start")) {
      if (rejectStart) {
        rejectStart = false;
        return { status: 500, body: JSON.stringify({ message: "bind: address already in use" }) };
      }
      if (current !== undefined) current.running = true;
    }
    return { status: 204, body: "" };
  };
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.void,
    request: (request) =>
      Effect.sync(() => {
        timeline.push(`${request.method} ${request.path}`);
        return respond(request);
      }),
  };
  const eventService: NonNullable<BringUpOptions["eventService"]> = {
    publish: (event) =>
      Effect.sync(() => {
        if (event._tag !== "message.warn") return;
        const context = event.context as Readonly<Record<string, string>>;
        warnings.push({ code: event.code as string, context });
        snippets.push(pasteable(event.remediation));
        timeline.push(`warn ${context.target} ${context.action}`);
      }),
  };
  return { api, eventService, timeline, warnings, snippets };
};

/** The storage entries a person would paste from this warning. */
const pasteable = (remediation: unknown): unknown => {
  const text = String(remediation);
  const at = text.indexOf("services:\n");
  if (at < 0) return undefined;
  const lines = text.slice(at).split("\n");
  const end = lines.findIndex((line, index) => index > 0 && !line.startsWith(" "));
  return Bun.YAML.parse(lines.slice(0, end < 0 ? undefined : end).join("\n"));
};

const apply = async (plan: AppPlan, input: EngineInput, options: Partial<BringUpOptions> = {}) => {
  const engine = engineFor(plan, input);
  const result = await Effect.runPromise(
    bringUp(plan, { api: engine.api, eventService: engine.eventService, ctx, reconcile: false, ...options }),
  );
  const indexOf = (prefix: string) => engine.timeline.findIndex((entry) => entry.startsWith(prefix));
  return {
    result,
    indexOf,
    timeline: engine.timeline,
    warnings: engine.warnings,
    snippets: engine.snippets,
    warned: engine.timeline.filter((entry) => entry.startsWith("warn ")),
    imageReads: engine.timeline.filter((entry) => entry.startsWith("GET /images/")).length,
  };
};

const namedAt = (Name: string, Destination: string) => ({ Type: "volume", Name, Source: "x", Destination });
const anonymousAt = (Destination: string) => ({ Type: "volume", Name: ANONYMOUS, Source: "x", Destination });
const drifted = (service: Partial<ServicePlan> = {}) => planOf({ ...service, environment: { DRIFT: "yes" } });

describe.each<[string, LifecycleDialect]>([
  ["libpod", libpodLifecycleDialect],
  ["docker", dockerLifecycleDialect],
])("volume lifetime warnings on %s", (_engine, dialect) => {
  test("a first create warns before the container exists and reads the image once", async () => {
    const run = await apply(planOf(), { imageVolumes: [{ "/data/": {} }] }, { dialect });
    expect(run.warnings).toEqual([
      {
        code: "LANDO_IMAGE_VOLUME_UNMAPPED",
        context: { service: "cache", target: "/data", action: "created" },
      },
    ]);
    expect(run.indexOf("warn /data")).toBeLessThan(run.indexOf("POST /containers/create"));
    expect(run.imageReads).toBe(1);
  });

  test("a replacement warns once, before the old container is removed", async () => {
    const run = await apply(
      drifted(),
      {
        imageVolumes: [{ "/data": {} }],
        existing: { plan: planOf(), mounts: [anonymousAt("/data")] },
        volumeLabels: { [ANONYMOUS]: {} },
      },
      { dialect },
    );
    expect(run.warned).toEqual(["warn /data replaced"]);
    expect(run.indexOf("warn /data")).toBeLessThan(run.indexOf("DELETE /containers/predecessor"));
    expect(run.imageReads).toBe(1);
  });
});

test.each([
  [true, "kept"],
  [false, "started"],
] as const)("an unchanged container reads no image or volume (running=%s)", async (running, action) => {
  const run = await apply(planOf(), {
    imageVolumes: [{ "/data": {} }],
    existing: { plan: planOf(), mounts: [anonymousAt("/data")], running },
    volumeLabels: { [ANONYMOUS]: {} },
  });
  expect(run.result.services).toEqual({ cache: { action } });
  expect(run.warned).toEqual([]);
  expect(run.timeline.filter((entry) => /^GET \/(images|volumes)\//u.test(entry))).toEqual([]);
});

describe("which image paths a create warns about", () => {
  test.each<[string, ServicePlan["mounts"]]>([
    ["volume", [volumeMount("/data")]],
    [
      "bind",
      [
        {
          type: "bind",
          source: "/host",
          target: PortablePath.make("/data"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
    ],
    ["tmpfs", [{ type: "tmpfs", target: PortablePath.make("/data"), readOnly: false }]],
  ])("none when a %s is mounted at the path", async (_kind, mounts) => {
    expect((await apply(planOf({ mounts }), { imageVolumes: [{ "/data": {} }] })).warned).toEqual([]);
  });

  test.each(["created", "replaced"])(
    "an authored store below the path does not cover it (%s)",
    async (action) => {
      const mounts = [volumeMount("/data/db")];
      const run = await apply(action === "created" ? planOf({ mounts }) : drifted({ mounts }), {
        imageVolumes: [{ "/data": {} }],
        volumeLabels: { [ANONYMOUS]: {} },
        ...(action === "created"
          ? {}
          : {
              existing: {
                plan: planOf({ mounts }),
                mounts: [anonymousAt("/data"), namedAt("kept", "/data/db")],
              },
            }),
      });
      expect(run.warned).toEqual([`warn /data ${action}`]);
      expect(run.snippets).toEqual([{ services: { cache: { storage: ["/data"] } } }]);
    },
  );

  test("a service whose type added a store is neither inspected nor given advice", async () => {
    const mounts = [volumeMount("/data/db", "service")];
    const imageVolumes = [{ "/data/db": {}, "/data/configdb": {} }];
    const first = await apply(planOf({ mounts }), { imageVolumes });
    expect(first.warned).toEqual([]);
    expect(first.imageReads).toBe(0);
    const replaced = await apply(drifted({ mounts }), {
      imageVolumes,
      existing: {
        plan: planOf({ mounts }),
        mounts: [anonymousAt("/data/configdb"), namedAt("kept", "/data/db")],
      },
      volumeLabels: { [ANONYMOUS]: {} },
    });
    expect(replaced.warned).toEqual([]);
    expect(replaced.result.services?.cache?.anonymousVolumes).toEqual(["/data/configdb"]);
  });

  /**
   * Plans whose type-added volume holds files Lando can rebuild, not the service's data. The job
   * names a consumer outside the plan so the fake engine never has to run it.
   */
  const rebuildable = (service: Partial<ServicePlan> = {}): ReadonlyArray<readonly [string, AppPlan]> => {
    const mounts = [volumeMount("/app/.deps", "service")];
    const planned = planOf({ ...service, mounts });
    const job = makeServicePlanFixture({
      ...planned.services[cache],
      name: ServiceName.make("python-env"),
      provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "dependency", from: "cache" } },
      extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers: ["idle"] } },
    } as Parameters<typeof makeServicePlanFixture>[0]);
    return [
      [
        "cache",
        planOf({ ...service, mounts }, { stores: [{ name: "kept", scope: "global", kind: "cache" }] }),
      ],
      ["dependency environment", { ...planned, services: { ...planned.services, [job.name]: job } }],
    ];
  };

  test.each(rebuildable())("a type-added %s does not decide where the data lives", async (_kind, plan) => {
    const run = await apply(plan, { imageVolumes: [{ "/data": {} }] });
    expect(run.warnings).toContainEqual({
      code: "LANDO_IMAGE_VOLUME_UNMAPPED",
      context: { service: "cache", target: "/data", action: "created" },
    });
    expect(run.snippets).toContainEqual({ services: { cache: { storage: ["/data"] } } });
  });

  test.each(rebuildable({ environment: { DRIFT: "yes" } }))(
    "sharing only a %s with the old container does not keep its data",
    async (_kind, plan) => {
      const run = await apply(plan, {
        imageVolumes: [{ "/data": {} }],
        existing: {
          plan: planOf({ mounts: [volumeMount("/app/.deps", "service")] }),
          mounts: [anonymousAt("/data"), namedAt("kept", "/app/.deps")],
        },
        volumeLabels: { [ANONYMOUS]: {} },
      });
      expect(run.warnings).toContainEqual({
        code: "LANDO_IMAGE_VOLUME_UNMAPPED",
        context: { service: "cache", target: "/data", action: "replaced" },
      });
      expect(run.snippets).toContainEqual({ services: { cache: { storage: ["/data"] } } });
    },
  );

  test("a derived service is told to add storage to the service it names", async () => {
    const run = await apply(planOf({ provenance: { derivedFrom: "source" } }), {
      imageVolumes: [{ "/data": {} }],
    });
    expect(run.warnings.map(({ context }) => context)).toEqual([
      { service: "cache", target: "/data", action: "created" },
    ]);
    expect(run.snippets).toEqual([{ services: { source: { storage: ["/data"] } } }]);
  });

  test("unusable volume metadata is skipped and never fails the create", async () => {
    const usable = await apply(planOf(), {
      imageVolumes: [
        { relative: {}, "/": {}, "/a\u001b[2J": {}, "/c${env.HOME}": {}, "/d{{ env.HOME }}": {}, "/b": {} },
      ],
    });
    expect(usable.warned).toEqual(["warn /b created"]);
    for (const input of [{ imageVolumes: ["/data"] }, { imageVolumes: [["/data"]] }, { imageStatus: 500 }]) {
      const run = await apply(planOf(), input);
      expect(run.warned).toEqual([]);
      expect(run.result.services).toEqual({ cache: { action: "created" } });
    }
  });

  test("services whose storage the author cannot choose are not inspected", async () => {
    const plans = [
      planOf({}, { id: AppId.make("global") }),
      planOf({}, { extensions: { "@lando/core/scratch": {} } }),
      planOf({ provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: "web" } } }),
    ];
    for (const plan of plans) {
      const run = await apply(plan, { imageVolumes: [{ "/data": {} }] });
      expect(run.warned).toEqual([]);
      expect(run.imageReads).toBe(0);
    }
  });
});

describe("which paths of a replaced container are at risk", () => {
  test.each<[string, Partial<ServicePlan>, unknown]>([
    ["the Landofile just declared it", { mounts: [volumeMount("/data")] }, { "/data": {} }],
    ["the new image no longer declares it", { artifact: { kind: "ref", ref: "redis:8" } }, {}],
  ])("a volume is reported when %s", async (_case, service, volumes) => {
    const run = await apply(planOf(service), {
      imageVolumes: [volumes],
      existing: { plan: planOf(), mounts: [anonymousAt("/data")] },
      volumeLabels: { [ANONYMOUS]: {} },
    });
    expect(run.warned).toEqual(["warn /data replaced"]);
  });

  test("a volume whose origin cannot be read is reported, and one that survives is not", async () => {
    const run = await apply(drifted(), {
      imageVolumes: [{}],
      existing: {
        plan: planOf(),
        mounts: [
          anonymousAt("/unverified"),
          { Type: "volume", Name: "b".repeat(64), Destination: "/lando-store" },
          { Type: "volume", Name: "project-data", Destination: "/named" },
          { Type: "bind", Source: "/host", Destination: "/bound" },
        ],
      },
      volumeLabels: { ["b".repeat(64)]: { [VOLUME_INSTANCE_LABEL]: "created" } },
    });
    expect(run.warned).toEqual(["warn /unverified replaced"]);
    expect(run.result.services).toEqual({ cache: { action: "replaced", reason: "config" } });
  });

  test("switching to a type that owns its store reports the raw data, even with an unrelated shared store", async () => {
    const shared = volumeMount("/shared", "authored", "shared");
    const run = await apply(
      planOf({ mounts: [volumeMount("/var/lib/postgresql/data", "service"), shared] }),
      {
        imageVolumes: [{ "/var/lib/postgresql": {} }],
        existing: {
          plan: planOf({ mounts: [shared] }),
          mounts: [anonymousAt("/var/lib/postgresql"), namedAt("shared", "/shared")],
        },
        volumeLabels: { [ANONYMOUS]: {} },
      },
    );
    expect(run.warned).toEqual(["warn /var/lib/postgresql replaced"]);
    expect(run.snippets).toEqual([undefined]);
  });
});

describe("recovery paths", () => {
  test("host-port recovery of an existing container warns before removing it", async () => {
    const plan = planOf({ endpoints: assignedPort });
    const run = await apply(plan, {
      imageVolumes: [{ "/data": {} }],
      existing: { plan, mounts: [anonymousAt("/data")], running: false },
      volumeLabels: { [ANONYMOUS]: {} },
      rejectFirstStart: true,
    });
    expect(run.result.services?.cache).toMatchObject({ action: "replaced", reason: "host-port" });
    expect(run.warned).toEqual(["warn /data replaced"]);
    expect(run.indexOf("warn /data")).toBeLessThan(run.indexOf("DELETE /containers/predecessor"));
  });

  test("host-port recovery of a container this apply created does not repeat the warning", async () => {
    const run = await apply(planOf({ endpoints: assignedPort }), {
      imageVolumes: [{ "/data": {} }],
      rejectFirstStart: true,
    });
    expect(run.timeline.filter((entry) => entry.startsWith("POST /containers/create"))).toHaveLength(2);
    expect(run.warned).toEqual(["warn /data created"]);
    expect(run.imageReads).toBe(1);
  });

  test("a forced pull warns about a path the pulled image adds before the retried create", async () => {
    const run = await apply(
      planOf(),
      { imageVolumes: [{ "/data": {} }, { "/data": {}, "/logs": {} }], missingImageOnFirstCreate: true },
      {
        dialect: dockerLifecycleDialect,
        retryCreateOnMissingImage: true,
        ensureImage: () => Effect.succeed(undefined),
      },
    );
    expect(run.warned).toEqual(["warn /data created", "warn /logs created"]);
    const creates = run.timeline.flatMap((entry, at) =>
      entry.startsWith("POST /containers/create") ? [at] : [],
    );
    expect(creates).toHaveLength(2);
    expect(run.indexOf("warn /logs")).toBeLessThan(creates[1] ?? -1);
  });
});
