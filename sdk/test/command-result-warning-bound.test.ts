import { expect, test } from "bun:test";
import {
  type EncodeCommandResultOptions,
  buildCommandResultEnvelope,
  commandWarningOmission,
  encodeCommandResult,
  encodeStreamResultFrame,
  fitCommandWarnings,
  identityRedactor,
} from "@lando/sdk/command-result";
import { CommandResultEnvelope, type CommandWarning, StreamFrame } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";

const options = {
  command: "app:info",
  resultSchema: Schema.Unknown,
  outcome: { _tag: "success", value: {} },
  redactor: identityRedactor,
} satisfies EncodeCommandResultOptions;

const envelope = (input: EncodeCommandResultOptions) => {
  const line = Effect.runSync(encodeCommandResult(input));
  return Schema.decodeUnknownSync(CommandResultEnvelope)(
    input.format === "yaml" ? Bun.YAML.parse(line) : JSON.parse(line),
  );
};
const frame = (input: EncodeCommandResultOptions) =>
  Schema.decodeUnknownSync(StreamFrame)(JSON.parse(Effect.runSync(encodeStreamResultFrame(input))));

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test("a transport building its own envelope receives raw warnings, even on encode failure", () => {
  const warnings = [{ code: "W", message: "private".repeat(10_000) }];
  const redactor = createRedactor("secrets", { values: ["private"] });
  for (const resultSchema of [Schema.Unknown, Schema.Number]) {
    const raw = Effect.runSync(buildCommandResultEnvelope({ ...options, resultSchema, redactor, warnings }));
    expect(raw.warnings).toEqual(warnings);
  }
});

test("fitting keeps the longest prefix that leaves room for the omission notice", () => {
  const warnings = Array.from({ length: 102 }, (_, index) => ({ code: "W", message: String(index) }));
  expect(fitCommandWarnings({ warnings })).toEqual({ warnings: warnings.slice(0, 99), omitted: 3 });
  expect(fitCommandWarnings({ warnings, omitted: 5 })).toEqual({
    warnings: warnings.slice(0, 99),
    omitted: 8,
  });
});

test("a fitted list and its omission notice hold at most 100 entries", () => {
  const warnings = Array.from({ length: 100 }, (_, index) => ({ code: "W", message: String(index) }));

  // A list that fits whole keeps all 100 entries and needs no notice.
  expect(fitCommandWarnings({ warnings })).toEqual({ warnings, omitted: 0 });
  // The 101st publication costs one retained entry: 99 entries plus the notice that counts 2.
  expect(fitCommandWarnings({ warnings, omitted: 1 })).toEqual({
    warnings: warnings.slice(0, 99),
    omitted: 2,
  });
});

test("a byte budget smaller than the omission notice cannot describe a fitted list", () => {
  expect(() => fitCommandWarnings({ warnings: [], omitted: 1, limitBytes: 2 })).toThrow(RangeError);
});

test("the 64 KiB wire budget includes brackets, commas, UTF-8, and the omission notice, but not frame loss", () => {
  const notice = commandWarningOmission(9);
  const first = { code: "W1", message: "🙂" };
  const last = { code: "W2", message: "" };
  const limit = 64 * 1024;
  const exact = { ...last, message: "x".repeat(limit - bytes([first, last, notice])) };
  const input = { ...options, omitted: 9, droppedEventFrames: 3 };

  const fitted = envelope({ ...input, warnings: [first, exact] }).warnings;
  expect(fitted).toEqual([
    first,
    exact,
    notice,
    {
      code: "LANDO_EVENT_FRAMES_DROPPED",
      message: "3 events were dropped because the output reader fell behind.",
    },
  ]);
  expect(bytes(fitted.slice(0, -1))).toBe(limit);
  const over = envelope({ ...input, warnings: [first, { ...exact, message: `${exact.message}x` }] });
  expect(over.warnings).toEqual([
    first,
    commandWarningOmission(10),
    {
      code: "LANDO_EVENT_FRAMES_DROPPED",
      message: "3 events were dropped because the output reader fell behind.",
    },
  ]);
});

test("a late redaction token that expands a context key costs its emitted bytes", () => {
  const key = "a".repeat(900);
  const warnings = Array.from({ length: 8 }, (_, index) => ({
    code: `W${index}`,
    message: "m",
    context: { [key]: "v" },
  }));
  const result = envelope({ ...options, warnings, redactor: createRedactor("secrets", { values: ["a"] }) });
  expect(result.warnings).toEqual([
    ...warnings.slice(0, 7).map((w) => ({ ...w, context: { ["[redacted]".repeat(900)]: "v" } })),
    commandWarningOmission(1),
  ]);
});

const warning = (message: string): CommandWarning => ({ code: "W", message });
for (const surface of [
  "json",
  "yaml",
  "result frame",
  "fallback envelope",
  "fallback result frame",
] as const) {
  test(`the ${surface} fits escape-expanded warnings and leaves the omission count readable`, () => {
    const fallback = surface.startsWith("fallback");
    const unit = String.raw`Q\\tZ`;
    const input = {
      ...options,
      resultSchema: fallback ? Schema.Number : Schema.Unknown,
      redactor: createRedactor("secrets", {
        values: [`Q${"\\".repeat(3)}`, "\tZ", "Ax", "1", "LANDO_WARNINGS_OMITTED"],
      }),
    };
    const emit = (warnings: ReadonlyArray<CommandWarning>) => {
      if (surface === "result frame" || surface === "fallback result frame") {
        const terminal = frame({ ...input, warnings });
        if (terminal._tag !== "result") throw new Error("Expected terminal result");
        return terminal.envelope;
      }
      return envelope({ ...input, warnings, format: surface === "yaml" ? "yaml" : "json" });
    };
    const result = emit([warning(String.raw`Q\\u0041x`), warning(unit.repeat(10))]);
    expect(result.ok).toBe(!fallback);
    if (fallback) expect(result.error?._tag).toBe("CommandResultEncodeError");
    expect(result.warnings).toEqual([
      warning("[redacted][redacted]"),
      warning("[redacted][redacted]".repeat(10)),
    ]);
    const overflow = emit([warning(unit.repeat(4_000))]).warnings;
    expect(overflow).toEqual([commandWarningOmission(1)]);
    expect(overflow[0]).toMatchObject({ code: "LANDO_WARNINGS_OMITTED", context: { omitted: "1" } });
  });
}

test("a terminal frame serialization failure reports every unavailable warning in its payload", () => {
  const terminal = frame({
    ...options,
    outcome: { _tag: "success", value: 1n },
    warnings: [warning("first"), warning("second")],
    omitted: 3,
    droppedEventFrames: 4,
  });
  expect(terminal).toMatchObject({
    _tag: "event",
    event: "stream-result-encode-error",
    payload: {
      _tag: "StreamResultEncodeError",
      warnings: [
        commandWarningOmission(5),
        {
          code: "LANDO_EVENT_FRAMES_DROPPED",
          message: "4 events were dropped because the output reader fell behind.",
        },
      ],
    },
  });
});

test("a terminal frame serialization failure keeps its event name under a redactor that matches it", () => {
  // Given: a redactor whose registered value is part of the frame's own event name
  const redactor = createRedactor("secrets", {
    values: [
      "stream-result-encode",
      "StreamResultEncodeError",
      "Failed to encode the terminal result frame.",
    ],
  });
  // When: the terminal result frame cannot be serialized
  const terminal = frame({ ...options, outcome: { _tag: "success", value: 1n }, redactor });
  // Then: the fixed name and tag survive, and the free text is masked
  expect(terminal).toMatchObject({ _tag: "event", event: "stream-result-encode-error" });
  const { payload } = terminal as {
    payload: { _tag: string; message: string; remediation: string };
  };
  expect(payload._tag).toBe("StreamResultEncodeError");
  expect(payload.message).toBe("[redacted]");
  expect(payload.remediation.includes("Failed to encode the terminal result frame.")).toBe(false);
  expect(payload.remediation.length).toBeGreaterThan(0);
});

test("an encode-error event omits warnings when none were lost or dropped", () => {
  const terminal = frame({ ...options, outcome: { _tag: "success", value: 1n } });
  expect(terminal._tag).toBe("event");
  expect(terminal).not.toHaveProperty("payload.warnings");
});
