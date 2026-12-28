import { mapFailures } from "@lando/sdk/command-result";
import { causeMessage } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { scrubTelemetryValue } from "@lando/telemetry/redaction";
import { Effect } from "effect";
import { UpdateLaunchProbeError } from "../update/errors";

export const probeExecutable = Effect.fn("Install.probeExecutable")(function* (
  path: string,
  version: string,
  platform: string,
) {
  const error = (exitCode: number, output: string, cause?: unknown) =>
    new UpdateLaunchProbeError({
      message: `Lando ${version} failed its launch probe on ${platform}.`,
      platform,
      attemptedVersion: version,
      probeCommand: `${scrubTelemetryValue(path)} --version`,
      outputSummary: scrubTelemetryValue(output).slice(0, 500),
      exitCode,
      remediation: "Try installing a known-good Lando release.",
      cause,
    });
  const runner = yield* ProcessRunner;
  const result = yield* runner
    .run({ cmd: path, args: ["--version"], timeoutMs: 15_000 })
    .pipe(mapFailures((cause) => error(-1, causeMessage(cause), cause)));
  if (result.exitCode !== 0 || result.stdout.trim() !== version) {
    return yield* error(result.exitCode, `${result.stdout}\n${result.stderr}`.trim());
  }
});
