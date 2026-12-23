import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  BUILD_PREPARE_EXTENSION_KEY,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Option, Schema, Stream } from "effect";
import type { EngineHttpRequest, PodmanApiClient } from "../src/engine-api.ts";
import { dependencyGateRemediation } from "../src/podman/bring-up.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { installSupervisedExecFixture } from "./support/exec-supervision.ts";
import { type BringUpOptions, bringUp, commonContainerLabels } from "./support/service-creation.ts";

const providerId = ProviderId.make("lando");
const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;
const web = ServiceName.make("web");
const job = ServiceName.make("web-prepare");
const webContainer = "lando-prepare-app--web";
const jobContainer = "lando-prepare-app--web-prepare";

const service = (name: ServiceName): ServicePlan =>
  makeServicePlanFixture({
    name,
    type: "generic",
    provider: providerId,
    artifact: { kind: "ref", ref: "debian:12.11-slim" },
  });

/** The shape the planner gives a service with `build.prepare` steps and its job. */
const preparedApp = (
  step: string,
  options: { readonly greeting?: string; readonly dataRoot?: boolean } = {},
): AppPlan => {
  const digest = Bun.hash(step).toString(16);
  const root = AbsolutePath.make("/tmp/prepare-app");
  return makeExecutableAppPlanFixture({
    id: AppId.make("prepare-app"),
    name: "Prepare App",
    slug: "prepare-app",
    root,
    ...(options.dataRoot === true
      ? {
          identity: {
            appRoot: root,
            ownerKey: appIdentityKey("owner", root),
            dataRoot: AbsolutePath.make("/data/local"),
          },
          networking: { perAppBridge: { name: "lando-prepare-app" } },
        }
      : {}),
    provider: providerId,
    services: {
      [web]: makeServicePlanFixture({
        ...service(web),
        environment: { GREETING: options.greeting ?? "hello" },
        dependsOn: [{ service: job, condition: "service_completed_successfully", required: true }],
        extensions: { [BUILD_PREPARE_EXTENSION_KEY]: { job, digest } },
      }),
      [job]: makeServicePlanFixture({
        ...service(job),
        entrypoint: [],
        command: ["sh", "-c", 'for step do sh -c "$step" || exit; done', "lando-prepare", step],
        init: true,
        extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: web, digest } },
      }),
    },
  });
};

type Box = { id: string; labels: Readonly<Record<string, string>>; running: boolean; exitCode: number };

/** A small engine: the job container exits with `jobExit` as soon as it starts; others keep running. */
const makeEngine = (jobExit = 0, networkOwner: AppPlan = preparedApp("x")) => {
  const boxes = new Map<string, Box>();
  const requests: string[] = [];
  const starts: string[] = [];
  let sequence = 0;
  const byRef = (ref: string | undefined) => {
    if (ref === undefined) return undefined;
    const decoded = decodeURIComponent(ref);
    if (boxes.has(decoded)) return decoded;
    for (const [name, box] of boxes) if (box.id === decoded) return name;
    return undefined;
  };
  const api: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.succeed(undefined),
    request: (request: EngineHttpRequest) =>
      Effect.sync(() => {
        requests.push(`${request.method} ${request.path}`);
        const ref = request.path.match(/^(?:\/libpod)?\/containers\/([^/?]+)/u)?.[1];
        const name = byRef(ref);
        const box = name === undefined ? undefined : boxes.get(name);
        if (request.method === "GET" && request.path.startsWith("/containers/json?"))
          return { status: 200, body: "[]" };
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const network = decodeURIComponent(request.path.slice("/networks/".length));
          return { status: 200, body: JSON.stringify(ownedNetworkInspection(networkOwner, network)) };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create?name=")) {
          const created = decodeURIComponent(request.path.slice("/containers/create?name=".length));
          sequence += 1;
          const labels = Schema.decodeUnknownOption(
            Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }),
          )(request.body);
          boxes.set(created, {
            id: `id-${created}-${sequence}`,
            labels: Option.isSome(labels) ? labels.value.Labels : {},
            running: false,
            exitCode: 0,
          });
          return { status: 201, body: JSON.stringify({ Id: `id-${created}-${sequence}` }) };
        }
        if (box === undefined) return { status: 404, body: "{}" };
        if (request.method === "POST" && request.path.endsWith("/wait"))
          return { status: 200, body: String(box.exitCode) };
        if (request.method === "GET" && request.path.endsWith("/json"))
          return {
            status: 200,
            body: JSON.stringify({
              Id: box.id,
              Config: { Labels: box.labels },
              State: box.running
                ? { Running: true, Status: "running" }
                : { Running: false, Status: "exited", ExitCode: box.exitCode },
            }),
          };
        if (request.method === "POST" && request.path.endsWith("/start")) {
          starts.push(name ?? "");
          if (name === jobContainer) box.exitCode = jobExit;
          else box.running = true;
          return { status: 204, body: "" };
        }
        if (request.method === "POST" && request.path.endsWith("/stop")) {
          box.running = false;
          return { status: 204, body: "" };
        }
        if (request.method === "DELETE" && name !== undefined) {
          boxes.delete(name);
          return { status: 204, body: "" };
        }
        return { status: 204, body: "" };
      }),
    stream: () => Stream.empty,
  };
  installSupervisedExecFixture(api);
  /** Leaves `container` as a previous apply of `plan` would have: created, then stopped or exited. */
  const seed = (plan: AppPlan, container: string, exitCode = 0, withoutLabel?: string) => {
    const name = container === jobContainer ? job : web;
    const planned = plan.services[name];
    if (planned === undefined) throw new TypeError(`Missing ${name}`);
    sequence += 1;
    const { [withoutLabel ?? ""]: _omitted, ...labels } = commonContainerLabels(plan, planned);
    boxes.set(container, {
      id: `id-${container}-${sequence}`,
      labels,
      running: false,
      exitCode,
    });
  };
  const started = (container: string) => starts.includes(container);
  const created = (container: string) =>
    requests.some((request) => request === `POST /containers/create?name=${encodeURIComponent(container)}`);
  const idOf = (container: string) => boxes.get(container)?.id ?? "";
  return { api, seed, started, created, starts, idOf };
};

const apply = (
  plan: AppPlan,
  engine: ReturnType<typeof makeEngine>,
  reconcile = false,
  adoptionReceipts?: BringUpOptions["adoptionReceipts"],
) =>
  Effect.runPromiseExit(
    bringUp(plan, {
      api: engine.api,
      ctx,
      ...(reconcile ? { reconcile } : {}),
      ...(adoptionReceipts === undefined ? {} : { adoptionReceipts }),
    }),
  );

describe("build.prepare job bring-up", () => {
  test("a first start runs the job and starts the service after it exits 0", async () => {
    // Given no containers yet
    const engine = makeEngine();

    // When
    const exit = await apply(preparedApp("npm ci"), engine);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.started(jobContainer)).toBe(true);
    expect(engine.started(webContainer)).toBe(true);
    expect(engine.starts).toEqual([jobContainer, webContainer]);
  });

  test("a start after stop reuses the successful run and does not run the job again", async () => {
    // Given both containers from an earlier start, the job exited 0
    const plan = preparedApp("npm ci");
    const engine = makeEngine();
    engine.seed(plan, webContainer);
    engine.seed(plan, jobContainer, 0);

    // When
    const exit = await apply(plan, engine);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.started(jobContainer)).toBe(false);
    expect(engine.started(webContainer)).toBe(true);
  });

  test("a job whose last run failed runs again", async () => {
    // Given the service container exists and the job's last run exited 1
    const plan = preparedApp("npm ci");
    const engine = makeEngine();
    engine.seed(plan, webContainer);
    engine.seed(plan, jobContainer, 1);

    // When
    const exit = await apply(plan, engine);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.started(jobContainer)).toBe(true);
    expect(engine.started(webContainer)).toBe(true);
  });

  test("a missing job container runs the job again", async () => {
    // Given the service container exists but the job container was removed
    const plan = preparedApp("npm ci");
    const engine = makeEngine();
    engine.seed(plan, webContainer);

    // When
    const exit = await apply(plan, engine);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.created(jobContainer)).toBe(true);
    expect(engine.started(jobContainer)).toBe(true);
  });

  test("a replaced service container runs the unchanged job again before the service starts", async () => {
    // Given the job unchanged with a successful last run, and a service container from an older environment
    const engine = makeEngine();
    engine.seed(preparedApp("npm ci", { greeting: "before" }), webContainer);
    engine.seed(preparedApp("npm ci"), jobContainer, 0);

    // When
    const exit = await apply(preparedApp("npm ci"), engine);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.created(jobContainer)).toBe(false);
    expect(engine.created(webContainer)).toBe(true);
    expect(engine.starts).toEqual([jobContainer, webContainer]);
  });

  test("a service container replaced for a missing data-root label runs the job again", async () => {
    // Given a data-root plan whose service container predates the data-root label
    const plan = preparedApp("npm ci", { dataRoot: true });
    const engine = makeEngine(0, plan);
    engine.seed(plan, webContainer, 0, LANDO_DATA_ROOT_LABEL);
    engine.seed(plan, jobContainer, 0);

    // When
    // An adoption receipt proves the unlabeled container belongs to this installation.
    const exit = await apply(plan, engine, false, [
      {
        kind: "container",
        nativeName: webContainer,
        nativeId: engine.idOf(webContainer),
        dataRoot: "/data/local",
        providerId: ctx.providerId,
        appRoot: plan.root,
        appId: plan.id,
      },
    ]);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.created(webContainer)).toBe(true);
    expect(engine.created(jobContainer)).toBe(false);
    expect(engine.starts).toEqual([jobContainer, webContainer]);
  });

  test("an edited step replaces the job and the service it prepares", async () => {
    // Given both containers from a start with the previous step
    const engine = makeEngine();
    const before = preparedApp("npm ci");
    engine.seed(before, webContainer);
    engine.seed(before, jobContainer, 0);

    // When the step changes
    const exit = await apply(preparedApp("npm ci --omit=dev"), engine);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.created(jobContainer)).toBe(true);
    expect(engine.created(webContainer)).toBe(true);
    expect(engine.started(jobContainer)).toBe(true);
  });

  test("a rebuild runs the job again", async () => {
    // Given both containers from an earlier successful start
    const plan = preparedApp("npm ci");
    const engine = makeEngine();
    engine.seed(plan, webContainer);
    engine.seed(plan, jobContainer, 0);

    // When
    const exit = await apply(plan, engine, true);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(engine.created(jobContainer)).toBe(true);
    expect(engine.started(jobContainer)).toBe(true);
  });

  test("a failing step keeps the service from starting", async () => {
    // Given a job that exits 2
    const engine = makeEngine(2);

    // When
    const exit = await apply(preparedApp("npm ci"), engine);

    // Then
    expect(Exit.isFailure(exit)).toBe(true);
    expect(engine.started(jobContainer)).toBe(true);
    expect(engine.started(webContainer)).toBe(false);
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
      _tag: "ServiceStartError",
      remediation: expect.stringContaining("lando logs -s web-prepare"),
    });
  });
});

test.each([
  { kind: "user", id: "prepare-app", extensions: {}, logs: "lando logs", retry: "run `lando start` again" },
  {
    kind: "global",
    id: "global",
    extensions: {},
    logs: "lando global:logs",
    retry: "run `lando global:start` again",
  },
  {
    kind: "scratch",
    id: "scratch-demo",
    extensions: { "@lando/core/scratch": { id: "scratch-demo" } },
    logs: "lando scratch:logs scratch-demo",
    retry: "retry the scratch command",
  },
])("a failed prepare job names the commands of a $kind app", ({ id, extensions, logs, retry }) => {
  const plan = { ...preparedApp("exit 7"), id: AppId.make(id), extensions };
  expect(dependencyGateRemediation(plan, job)).toBe(
    `Run \`${logs} -s web-prepare\` to see which services.web.build.prepare step failed, fix it, then ${retry}.`,
  );
});
