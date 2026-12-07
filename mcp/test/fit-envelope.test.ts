import { expect, test } from "bun:test";
import { fitEnvelope } from "../src/fit-envelope";

test("a response-budget omission stays inside the 64 KiB warning array", () => {
  // The escaped tail costs more than the notice in the response's two copies,
  // but less than the notice in the structured array.
  const warnings = [
    { code: "A", message: "a".repeat(65_303) },
    { code: "B", message: "\\".repeat(90) },
  ];
  expect(Buffer.byteLength(JSON.stringify(warnings))).toBe(65_536);

  const envelope = fitEnvelope(
    { ok: true, warnings, result: "r".repeat(3_571_515), output: { chunks: [], truncated: false } },
    0,
  );
  expect(envelope.warnings).toEqual([
    expect.objectContaining({ code: "LANDO_WARNINGS_OMITTED", context: { omitted: "2" } }),
  ]);
});

test("a warning with an oversized issue is omitted whole", () => {
  const envelope = fitEnvelope(
    {
      ok: true,
      result: "done",
      warnings: [
        {
          code: "INVALID",
          message: "Issues remain.",
          issues: [{ path: ["setting"], message: "x".repeat(65_536) }],
        },
      ],
      output: { chunks: [], truncated: false },
    },
    0,
  );
  expect(envelope.warnings).toEqual([
    expect.objectContaining({ code: "LANDO_WARNINGS_OMITTED", context: { omitted: "1" } }),
  ]);
});
