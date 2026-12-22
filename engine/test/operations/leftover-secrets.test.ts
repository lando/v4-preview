import { expect, test } from "bun:test";
import { readAppEnvironment } from "@lando/container-runtime/runtime-provider";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ServiceName } from "@lando/sdk/schema";
import { type ProviderError, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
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
import { applied, container } from "./leftover-support.ts";

const worker = ServiceName.make("worker");
const leftover = { ...container("worker"), containerId: "cid-worker" };
const printed = ["walnut-harp-2203", "otter-lamp-5521", "production"];

/** `worker`'s container, readable only through the engine: no plan here names it or its variables. */
const harness = async (status = 200) => {
  const redaction = makeRedactionService();
  const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
  // What the live redactor makes of each line at the moment the provider emits it.
  const emitted: string[] = [];
  const api = {
    request: () =>
      Effect.succeed({
        status,
        body: JSON.stringify({
          Config: {
            Labels: { ...leftover.labels, "dev.lando.redacted-env": '["SALUTE"]' },
            Env: ["SALUTE=walnut-harp-2203", "API_TOKEN=otter-lamp-5521", "NODE_ENV=production"],
          },
        }),
      }),
  };
  const raw: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: String(applied.provider),
    capabilities: { ...TestRuntimeProvider.capabilities, serviceLogs: true },
    list: () => Effect.succeed([leftover]),
    readAppEnvironment: (target, names) =>
      readAppEnvironment(target, names, { api, ctx: { providerId: "test", remediation: "Retry.", env: {} } }),
    logs: ({ service }) =>
      Stream.fromIterable(printed).pipe(
        Stream.map((line) => {
          emitted.push(redactor.redactString(line));
          return { service, stream: "stdout" as const, line };
        }),
      ),
  };
  const redactionLayer = Layer.succeed(RedactionService, redaction);
  // The registry selects inside the runtime that owns the redactor, so registrations land there.
  const registered = outputRegisteredTestProvider(raw, applied);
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
  return { emitted, layer, provider };
};
type Harness = Awaited<ReturnType<typeof harness>>;

const options: LogsAppOptions = { services: [worker] };
const scratch = ({ provider }: Harness) => ({ id: applied.id, provider, leftovers: [leftover] });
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
    const h = await harness(500);

    const failure = await Effect.runPromise(read(h).pipe(Effect.provide(h.layer), Effect.flip));

    expect(failure as ProviderError).toMatchObject({
      _tag: "ProviderUnavailableError",
      operation: "readAppEnvironment",
    });
    expect(h.emitted).toEqual([]);
  },
);
