import { describe, expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { MessageWarnEvent } from "@lando/sdk/events";
import { type CommandWarning, StreamFrame } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { DateTime, Effect, Layer, Schema } from "effect";
import { metaDoctorSpec } from "../../src/cli/command-specs/meta-doctor.ts";
import type { DoctorReport } from "../../src/cli/commands/doctor-report.ts";
import {
  DoctorReportSchema,
  doctorCompletion,
  makeDoctorReport,
} from "../../src/cli/commands/doctor-report.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

const decodeFrames = (ndjson: string): ReadonlyArray<StreamFrame> =>
  ndjson
    .trimEnd()
    .split("\n")
    .map((line) => Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line)));

const runDoctorNdjson = async (operation: Effect.Effect<DoctorReport, unknown, RedactionService>) => {
  const io = createBufferedRendererIO();
  const exitCodes: number[] = [];
  const report = metaDoctorSpec.ndjsonReport;
  if (report === undefined) throw new Error("meta:doctor must supply its ndjson report");
  await runWithRendererHandling(operation, {
    runtime: Layer.succeed(RedactionService, RedactionService.of(makeRedactionService())),
    rendererMode: "plain",
    resultFormat: "ndjson",
    command: "meta:doctor",
    resultSchema: DoctorReportSchema,
    ndjsonReport: report,
    completion: doctorCompletion,
    io,
    setExitCode: (code) => exitCodes.push(code),
    formatError: ({ error }) => String(error),
  });
  return { frames: decodeFrames(io.stdout()), stdout: io.stdout(), stderr: io.stderr(), exitCodes };
};

describe("doctor --format=ndjson", () => {
  test("an injected secrets redactor masks a registered secret in a doctor check result", async () => {
    const secret = "us383-doctor-secret-value";
    const { frames, stdout } = await runDoctorNdjson(
      Effect.gen(function* () {
        const redaction = yield* RedactionService;
        yield* redaction.registerValues([secret]);
        return makeDoctorReport({
          version: "4.0.0-test",
          checks: [
            {
              section: "provider",
              name: "leaky-check",
              status: "fail",
              severity: "error",
              context: { detail: `leaked ${secret}` },
              solutions: [],
            },
          ],
          skipped: [],
        });
      }),
    );

    expect(stdout).not.toContain(secret);
    const [event] = frames;
    expect(event?._tag).toBe("event");
    const payload = (event as Extract<StreamFrame, { readonly _tag: "event" }>).payload as {
      readonly context?: { readonly detail?: string };
    };
    expect(payload.context?.detail).toContain("[redacted]");
    expect(payload.context?.detail).not.toContain(secret);
  });

  test("a doctor that cannot finish ends its stream in one failure result frame", async () => {
    const { frames, exitCodes } = await runDoctorNdjson(Effect.die(new Error("doctor crashed")));

    expect(frames.map((frame) => frame._tag)).toEqual(["result"]);
    expect(frames[0]).toMatchObject({ envelope: { command: "meta:doctor", ok: false } });
    expect(exitCodes).toEqual([1]);
  });

  test("NDJSON report routes keep pre-subscription, live, and post-retirement teardown warnings on both stdout result frame and stderr (#2897)", async () => {
    const publishWarning = (warning: CommandWarning) =>
      Effect.flatMap(EventService, (events) =>
        events.publish(
          MessageWarnEvent.make({
            code: warning.code,
            body: warning.message,
            timestamp: DateTime.makeUnsafe("2026-12-18T00:00:00.000Z"),
          }),
        ),
      ).pipe(Effect.orDie);
    const preWarning: CommandWarning = {
      code: "DOCTOR_PRE_WARN",
      message: "Pre-subscription config warning.",
    };
    const liveWarning: CommandWarning = {
      code: "DOCTOR_LIVE_WARN",
      message: "Live runtime warning.",
    };
    const teardownWarning: CommandWarning = {
      code: "DOCTOR_TEARDOWN_WARN",
      message: "Late teardown warning raised after narration stopped.",
    };
    const baseLayer = Layer.mergeAll(
      Layer.succeed(RedactionService, RedactionService.of(makeRedactionService())),
      LandoEventService.layerRuntime,
    );
    const runtime = Layer.mergeAll(
      Layer.effectDiscard(publishWarning(preWarning)),
      Layer.effectDiscard(Effect.addFinalizer(() => publishWarning(teardownWarning))),
    ).pipe(Layer.provideMerge(baseLayer));

    const io = createBufferedRendererIO();
    const report = metaDoctorSpec.ndjsonReport;
    if (report === undefined) throw new Error("meta:doctor must supply its ndjson report");
    await runWithRendererHandling(
      publishWarning(liveWarning).pipe(
        Effect.as(makeDoctorReport({ version: "4.0.0-test", checks: [], skipped: [] })),
      ),
      {
        runtime,
        rendererMode: "plain",
        resultFormat: "ndjson",
        command: "meta:doctor",
        resultSchema: DoctorReportSchema,
        ndjsonReport: report,
        completion: doctorCompletion,
        io,
        setExitCode: () => undefined,
        formatError: ({ error }) => String(error),
      },
    );

    const frames = decodeFrames(io.stdout());
    const stderr = io.stderr();
    const resultFrame = frames.find(
      (frame): frame is Extract<StreamFrame, { readonly _tag: "result" }> => frame._tag === "result",
    );
    expect(resultFrame).toBeDefined();
    expect(resultFrame?.envelope.warnings.map((warning) => warning.code)).toEqual([
      "DOCTOR_PRE_WARN",
      "DOCTOR_LIVE_WARN",
      "DOCTOR_TEARDOWN_WARN",
    ]);
    expect(stderr).toContain("Pre-subscription config warning.");
    expect(stderr).toContain("Live runtime warning.");
    expect(stderr).toContain("Late teardown warning raised after narration stopped.");
    // Each warning appears once on stderr (no duplication between live and suffix flush).
    expect(stderr.match(/Live runtime warning\./gu)).toHaveLength(1);
    expect(stderr.match(/Late teardown warning raised after narration stopped\./gu)).toHaveLength(1);
  });
});
