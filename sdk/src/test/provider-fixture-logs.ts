import { Duration, Effect, Option, Redacted, Stream } from "effect";
import type { AppPlan } from "../schema/index.ts";
import type { LogChunk, LogTarget, RuntimeProviderShape } from "../services/index.ts";
import {
  CONTRACT_LONG_LINE,
  CONTRACT_SPLIT_LINE,
  TEST_SERVICE_NAME,
  contractFailure,
  requireContract,
} from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";

export const waitForProviderFixture = (provider: RuntimeProviderShape, target: LogTarget) => {
  const step = `wait for ${target.service} fixture to handle SIGTERM`;
  return provider.logs(target, { follow: true }).pipe(
    // The fixture installs its SIGTERM handler before writing this line.
    Stream.filter((chunk) => chunk.line === CONTRACT_SPLIT_LINE),
    Stream.runHead,
    Effect.flatMap((line) => requireContract(Option.isSome(line), step)),
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => Effect.fail(contractFailure(step)),
    }),
    providerContractStep(step),
  );
};

/** A caller that lists containers reads one no plan names by its id. */
const checkContainerLogs = Effect.fnUntraced(function* (provider: RuntimeProviderShape, plan: AppPlan) {
  const rows = yield* provider
    .list({ app: plan.id, includeUnplanned: true })
    .pipe(providerContractStep("list reports the running fixture"));
  yield* requireContract(Array.isArray(rows), "list returns an array of service runtime snapshots", rows);
  const containerId = rows.find((row) => row.service === TEST_SERVICE_NAME)?.containerId;
  yield* requireContract(containerId !== undefined, "list reports the fixture's container id", rows);
  const read = (id: string) =>
    provider
      .logs({ app: plan.id, service: TEST_SERVICE_NAME, containerId: id }, { follow: false })
      .pipe(Stream.runCollect, providerContractStep("logs reads one container by id"));
  const lines = yield* read(String(containerId));
  yield* requireContract(
    lines.length > 0 && lines.every((chunk) => chunk.service === TEST_SERVICE_NAME),
    "logs reads the named container's console",
    Array.from(lines),
  );
  // No plan names this container's secrets to a caller, so the container itself must.
  const secrets = (id: string) =>
    provider
      .readAppEnvironment({ app: plan.id, containerId: id }, {})
      .pipe(providerContractStep("readAppEnvironment reads one container by id"));
  const values = yield* secrets(String(containerId));
  yield* requireContract(
    values.every(({ value }) => Redacted.isRedacted(value)) &&
      [...new Set(values.map(({ value }) => Redacted.value(value)))].sort().join() ===
        "contract-literal,contract=requested",
    "readAppEnvironment returns exactly the named container's secret values",
  );
  const beyondPlans = yield* provider
    .readAppEnvironment(
      {
        app: plan.id,
        containerId: String(containerId),
        knownLiterals: new Set(["contract-literal", "contract=requested"]),
      },
      {},
    )
    .pipe(providerContractStep("readAppEnvironment reads one container beside known literals"));
  yield* requireContract(
    beyondPlans.map(({ value }) => Redacted.value(value)).join() === "contract=requested",
    "readAppEnvironment leaves out known literals but never a secret reference's value",
  );
  yield* requireContract(
    (yield* secrets("0".repeat(64))).length === 0,
    "readAppEnvironment returns no values for a container id that does not exist",
  );
  const absent = yield* read("0".repeat(64));
  yield* requireContract(
    absent.length === 0,
    "logs stream no lines for a container id that does not exist",
    Array.from(absent),
  );
});

export const checkProviderFixtureLogs = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
) {
  const logChunks: LogChunk[] = [];
  let sawSplitLine = false;
  let sawLongLine = false;
  const logDetails = () =>
    logChunks.map((chunk) => ({ ...chunk, line: chunk.line.slice(0, 120), length: chunk.line.length }));
  yield* Effect.timeoutOrElse(
    provider.logs({ app: plan.id, service: TEST_SERVICE_NAME, plan }, { follow: true }).pipe(
      Stream.takeUntil((chunk) => {
        logChunks.push(chunk);
        sawSplitLine ||= chunk.line === CONTRACT_SPLIT_LINE;
        sawLongLine ||= chunk.line === CONTRACT_LONG_LINE;
        return sawSplitLine && sawLongLine;
      }),
      Stream.runDrain,
      providerContractStep("logs emits structured chunks"),
    ),
    {
      duration: Duration.seconds(30),
      orElse: () => Effect.fail(contractFailure("logs emits both complete console lines", logDetails())),
    },
  );
  yield* requireContract(
    logChunks.filter((chunk) => chunk.line === CONTRACT_SPLIT_LINE).length === 1,
    "logs reassemble a line written in pieces",
    logDetails(),
  );
  yield* requireContract(
    logChunks.filter((chunk) => chunk.line === CONTRACT_LONG_LINE).length === 1,
    "logs reassemble a line longer than the engine split size",
    logDetails(),
  );
  for (const chunk of logChunks) {
    yield* requireContract(chunk.service === TEST_SERVICE_NAME, "log chunk includes service name", chunk);
    yield* requireContract(
      chunk.stream === "stdout" || chunk.stream === "stderr",
      "log chunk includes stream name",
      chunk,
    );
    yield* requireContract(typeof chunk.line === "string", "log chunk includes a line", chunk);
  }
  yield* checkContainerLogs(provider, plan);
});
