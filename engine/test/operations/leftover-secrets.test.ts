import { expect, test } from "bun:test";
import { readContainerSecrets } from "@lando/container-runtime/runtime-provider";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import { type AppPlan, ServiceName } from "@lando/sdk/schema";
import { type ProviderError, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import {
  type LogsAppOptions,
  followLogsForPlan,
  followLogsForUnrecorded,
  logsAppForTarget,
  logsForPlan,
  logsForUnrecorded,
} from "../../src/operations/logs.ts";
import { outputRegisteredTestProvider } from "../../src/testing/output-provider.ts";
import { applied, container, serviceNamed } from "./leftover-support.ts";

const worker = ServiceName.make("worker");
const leftover = { ...container("worker"), containerId: "cid-worker" };
const printed = ["walnut-harp-2203", "otter-lamp-5521", "production"];

/** `worker`'s container, readable only through the engine: no plan here names it or its variables. */
const harness = async ({
  status = 200,
  plan = applied,
  labelled = ["SALUTE"],
  env = ["SALUTE=walnut-harp-2203", "API_TOKEN=otter-lamp-5521", "NODE_ENV=production"],
  lines = printed,
}: {
  readonly status?: number;
  readonly plan?: AppPlan;
  readonly labelled?: ReadonlyArray<string>;
  readonly env?: ReadonlyArray<string>;
  readonly lines?: ReadonlyArray<string>;
} = {}) => {
  const redaction = makeRedactionService();
  const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
  // What the live redactor makes of each line at the moment the provider emits it.
  const emitted: string[] = [];
  // An id per harness: what a container was created with is remembered per process.
  const left = { ...leftover, containerId: `cid-worker-${crypto.randomUUID()}` };
  const labels = { ...leftover.labels, "dev.lando.redacted-env": JSON.stringify(labelled) };
  const api = {
    request: ({ path }: { readonly path: string }) =>
      Effect.succeed(
        path.startsWith("/containers/json?")
          ? { status: 200, body: JSON.stringify([{ Id: left.containerId, Labels: labels }]) }
          : { status, body: JSON.stringify({ Config: { Labels: labels, Env: env } }) },
      ),
  };
  const raw: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: String(applied.provider),
    capabilities: { ...TestRuntimeProvider.capabilities, serviceLogs: true },
    list: () => Effect.succeed([left]),
    readContainerSecrets: (target, request) =>
      readContainerSecrets(target, request, {
        api,
        ctx: { providerId: "test", remediation: "Retry.", env: {} },
      }),
    logs: ({ service }) =>
      Stream.fromIterable(lines).pipe(
        Stream.map((line) => {
          emitted.push(redactor.redactString(line));
          return { service, stream: "stdout" as const, line };
        }),
      ),
  };
  const redactionLayer = Layer.succeed(RedactionService, redaction);
  // The registry selects inside the runtime that owns the redactor, so registrations land there.
  const registered = outputRegisteredTestProvider(raw, plan);
  const provider: RuntimeProviderShape = {
    ...registered,
    logs: (target, options) => registered.logs(target, options).pipe(Stream.provide(redactionLayer)),
  };
  const layer = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      resolveAppliedPlan: () => Effect.succeed(applied),
      appliedPlansFor: () => Effect.succeed([applied]),
      select: () => Effect.succeed(provider),
    }),
  );
  return { emitted, layer, provider, left };
};
type Harness = Awaited<ReturnType<typeof harness>>;

const options: LogsAppOptions = { services: [worker] };
const scratch = ({ provider, left }: Harness) => ({ id: applied.id, provider, leftovers: [left] });
const readers: Readonly<
  Record<string, (h: Harness) => Effect.Effect<unknown, unknown, RuntimeProviderRegistry>>
> = {
  "a snapshot": () => logsForPlan(applied, options),
  "--follow": () => followLogsForPlan(applied, options),
  "a library handle": () =>
    Stream.runCollect(
      logsAppForTarget(options, {
        plan: applied,
        root: applied.root,
        app: { kind: "user", id: applied.id, root: applied.root },
      }),
    ),
  "an unrecorded scratch app": (h) => logsForUnrecorded(scratch(h), options),
  "an unrecorded scratch app with --follow": (h) => followLogsForUnrecorded(scratch(h), options),
};

test.each(Object.entries(readers))(
  "a leftover's secrets are known before its first line for %s",
  async (_name, read) => {
    const h = await harness();

    await Effect.runPromise(read(h).pipe(Effect.provide(h.layer)));

    expect(h.emitted).toEqual(["[redacted]", "[redacted]", "production"]);
  },
);

test.each(Object.entries(readers))(
  "no line is read for %s when the leftover's environment cannot be",
  async (_name, read) => {
    const h = await harness({ status: 500 });

    const failure = await Effect.runPromise(read(h).pipe(Effect.provide(h.layer), Effect.flip));

    expect(failure as ProviderError).toMatchObject({
      _tag: "ProviderUnavailableError",
      operation: "readContainerSecrets",
    });
    expect(h.emitted).toEqual([]);
  },
);

test("a leftover's literal keeps the plan's whole-token match, unless a secret supplied it", async () => {
  const lines = ["/app/web/drupal-core/x.php", "token drupal", "pecan-core"];
  const env = ["API_TOKEN=drupal", "OTHER_TOKEN=pecan", "SALUTE=drupal"];
  const plan = makeAppPlanFixture({
    ...applied,
    services: {
      ...applied.services,
      [applied.primaryService ?? "web"]: serviceNamed("web", { environment: { API_TOKEN: "drupal" } }),
    },
    committedLiteralDigests: [sha256Hex("drupal")],
  });
  const emitted = async (labelled: ReadonlyArray<string>) => {
    const h = await harness({ plan, lines, env, labelled });
    await Effect.runPromise(logsForPlan(applied, options).pipe(Effect.provide(h.layer)));
    return h.emitted;
  };

  // No plan knows `pecan`, so its shape decides: a short one masks whole words.
  expect(await emitted([])).toEqual([lines[0] ?? "", "token [redacted]", "pecan-core"]);
  expect(await emitted(["SALUTE"])).toEqual([
    "/app/web/[redacted]-core/x.php",
    "token [redacted]",
    "pecan-core",
  ]);
});

test.each([
  { count: 0, services: undefined, expected: ["list", "inspect"] },
  { count: 1, services: undefined, expected: ["list", "inspect", "list", "inspect"] },
  {
    count: 10,
    services: undefined,
    expected: ["list", ...Array.from({ length: 10 }, () => "inspect"), "list", "inspect"],
  },
  { count: 10, services: [ServiceName.make("s3")], expected: ["list", "inspect"] },
] satisfies ReadonlyArray<{
  readonly count: number;
  readonly services: ReadonlyArray<ServiceName> | undefined;
  readonly expected: ReadonlyArray<string>;
}>)(
  "reading the logs of $count services and one leftover asks for each container once",
  async ({ count, services, expected }) => {
    const names = Array.from({ length: count }, (_, index) => `s${index}`);
    const plan = makeAppPlanFixture({
      ...applied,
      services: Object.fromEntries(names.map((name) => [name, serviceNamed(name)])),
      primaryService: undefined,
    });
    const run = crypto.randomUUID();
    const containers = [...names, "left"].map((name) => ({
      ...container(name),
      containerId: `${name}-${run}`,
    }));
    const requests: string[] = [];
    const api = {
      request: ({ path }: { readonly path: string }) =>
        Effect.sync(() => {
          const listing = path.startsWith("/containers/json?");
          requests.push(listing ? "list" : "inspect");
          return {
            status: 200,
            body: JSON.stringify(
              listing
                ? containers.map(({ containerId, labels }) => ({ Id: containerId, Labels: labels }))
                : { Config: { Env: [] } },
            ),
          };
        }),
    };
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: String(plan.provider),
      capabilities: { ...TestRuntimeProvider.capabilities, serviceLogs: true },
      list: () => Effect.succeed(containers),
      readContainerSecrets: (target, request) =>
        readContainerSecrets(target, request, {
          api,
          ctx: { providerId: "test", remediation: "Retry.", env: {} },
        }),
      logs: ({ service }) => Stream.make({ service, stream: "stdout" as const, line: "x" }),
    };
    const layer = Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        resolveAppliedPlan: () => Effect.succeed(plan),
        appliedPlansFor: () => Effect.succeed([plan]),
        select: () => Effect.succeed(outputRegisteredTestProvider(provider, plan)),
      }),
    );
    const read = (follow: boolean) => {
      requests.length = 0;
      const selection = services === undefined ? {} : { services };
      const logs = follow ? followLogsForPlan(plan, selection) : logsForPlan(plan, selection);
      return Effect.runPromise(logs.pipe(Effect.provide(layer)));
    };

    const { lines } = await read(false);
    expect(lines).toHaveLength(services === undefined ? count + 1 : 1);
    expect(requests).toEqual([...expected]);

    // The same process already knows what every container was created with.
    await read(true);
    expect(requests).toEqual([...expected].filter((request) => request === "list"));
  },
);
