import { Duration, Effect, Option, Stream } from "effect";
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
});
