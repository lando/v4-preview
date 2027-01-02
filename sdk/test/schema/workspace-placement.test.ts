import { expect, test } from "bun:test";
import { WorkspaceClaim, WorkspacePlacement, getJsonSchema } from "@lando/sdk/schema";
import Ajv2020 from "ajv/dist/2020.js";
import { Number as EffectNumber, Result, Schema } from "effect";
import { ajvOptions } from "./landofile-parity-harness.ts";

const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownSync(WorkspacePlacement);
const decodeResult = Schema.decodeUnknownResult(WorkspacePlacement);
const encode = Schema.encodeSync(WorkspacePlacement);
const decodeClaim = Schema.decodeUnknownSync(WorkspaceClaim);
const decodeClaimResult = Schema.decodeUnknownResult(WorkspaceClaim);
const encodeClaim = Schema.encodeSync(WorkspaceClaim);
const refused = { machine: "local", verdict: "refused", reason: "budget-unknown" } as const;
const requested = { cpus: 1, memoryBytes: 256 * 1024 ** 2, enforcement: "pending" } as const;
const claimed = { cpus: 2, memoryBytes: 512 * 1024 ** 2 };
const reclaimable = { cpus: 0, memoryBytes: 0 };
const headroom = { detectedCpus: 4 };

const quoteWithRequested = (
  requested: Extract<typeof WorkspaceClaim.Encoded, { readonly enforcement: "pending" }>,
) =>
  ({
    mode: "local",
    candidates: [
      {
        machine: "local",
        verdict: "fits",
        reason: "first-fit",
        budget: { cpus: 8, memoryBytes: 4096 * 1024 ** 2 },
        claimed,
        reclaimable,
        requested,
      },
    ],
  }) satisfies typeof WorkspacePlacement.Encoded;

// Ajv's division can round a valid CPU quantity to a non-integer quotient.
const ajv = new Ajv2020(ajvOptions).removeKeyword("multipleOf").addKeyword({
  keyword: "multipleOf",
  type: "number",
  schemaType: "number",
  validate: (divisor: number, value: number) => EffectNumber.remainder(value, divisor) === 0,
});
const validateClaim = ajv.compile(getJsonSchema("WorkspaceClaim"));
const validateQuote = ajv.compile(getJsonSchema("WorkspacePlacement"));

const cpuVerdicts = (cpus: number) => {
  const claim = { ...requested, cpus };
  const quote = quoteWithRequested(claim);
  return {
    cpus,
    sdkClaim: Result.isSuccess(decodeClaimResult(claim, strict)),
    sdkQuote: Result.isSuccess(decodeResult(quote, strict)),
    jsonClaim: validateClaim(claim),
    jsonQuote: validateQuote(quote),
  };
};

test("claims and quote requests accept every positive thousandth through 8 CPUs in SDK and JSON Schema", () => {
  const rejected = [];
  for (let units = 1; units <= 8000; units++) {
    const verdicts = cpuVerdicts(units / 1000);
    if (!verdicts.sdkClaim || !verdicts.sdkQuote || !verdicts.jsonClaim || !verdicts.jsonQuote) {
      rejected.push(verdicts);
    }
  }
  expect(rejected).toEqual([]);
}, 15_000);

test.each([0.001, 0.043, 0.1, 1.001, 1.1, 4.095])("claims and quotes round-trip %p CPU units", (cpus) => {
  const claim = { ...requested, cpus };
  const quote = quoteWithRequested(claim);

  const decodedClaim = decodeClaim(claim, strict);
  const decodedQuote = decode(quote, strict);

  expect(decodedClaim).toEqual(claim);
  expect(decodedQuote).toEqual(quote);
  expect(encodeClaim(decodedClaim, strict)).toEqual(claim);
  expect(encode(decodedQuote, strict)).toEqual(quote);
});

test.each([-0.001, 0, 0.1234, 0.1000000000001, 0.9999999999999999, 1.0000000000000002])(
  "claims and quote requests reject %p CPUs in SDK and JSON Schema",
  (cpus) => {
    expect(cpuVerdicts(cpus)).toEqual({
      cpus,
      sdkClaim: false,
      sdkQuote: false,
      jsonClaim: false,
      jsonQuote: false,
    });
  },
);

test.each([
  "unsupported-version",
  "not-offered",
  "stale-offer",
  "revoked",
  "not-permitted",
  "unknown-workspace",
])("a target denial round-trips without capacity or project details: %s", (reason) => {
  const wire = { mode: "auto", candidates: [{ machine: "build-host", verdict: "refused", reason }] } as const;
  expect(encode(decode(wire, strict), strict)).toEqual(wire);
});

test.each([
  { reason: "over-budget" },
  { verdict: "fits", budget: claimed, claimed, reclaimable, requested },
  { verdict: "fits-after-reconcile", budget: claimed, claimed, reclaimable, requested },
  { verdict: "unreachable" },
  { budget: claimed },
  { claimed },
  { reclaimable },
  { requested },
  { headroom },
  { budget: claimed, claimed, reclaimable, requested },
])("rejects invalid target-denial candidates: %j", (overrides) => {
  const candidate = { machine: "build-host", verdict: "refused", reason: "revoked", ...overrides };
  const wire = { mode: "auto", candidates: [candidate] };
  expect(Result.isFailure(decodeResult(wire, strict))).toBe(true);
  expect(Result.isFailure(decodeResult(wire))).toBe(true);
});

test("the strict target-denial wire shape rejects project details", () => {
  const candidate = { machine: "build-host", verdict: "refused", reason: "revoked", project: "private" };
  expect(Result.isFailure(decodeResult({ mode: "auto", candidates: [candidate] }, strict))).toBe(true);
});

test.each([
  refused,
  { ...refused, claimed, reclaimable, headroom },
  { ...refused, budget: claimed },
  { ...refused, requested },
])("a budget-unknown refusal preserves known figures without filling gaps: %j", (candidate) => {
  const wire = { mode: "local", candidates: [candidate] } as const;
  expect(encode(decode(wire, strict), strict)).toEqual(wire);
});

test.each([
  ["fits", "first-fit"],
  ["fits-after-reconcile", "over-budget"],
  ["refused", "over-budget"],
] as const)("%s still requires all four capacity figures", (verdict, reason) => {
  const candidate = { machine: "local", verdict, reason, budget: claimed, claimed, reclaimable, requested };
  expect(Result.isSuccess(decodeResult({ mode: "local", candidates: [candidate] }, strict))).toBe(true);
  for (const field of ["budget", "claimed", "reclaimable", "requested"] as const) {
    const { [field]: _removed, ...incomplete } = candidate;
    expect(Result.isFailure(decodeResult({ mode: "local", candidates: [incomplete] }, strict))).toBe(true);
  }
});

test.each([
  { enforcement: "per-container", limits: { cpus: requested.cpus } },
  { enforcement: "advisory", enforcementReason: "not-applied" },
  { enforcement: "advisory", enforcementReason: "provider-unsupported", provider: "test" },
])("a quote can't hold the claim of a started app: %j", (started) => {
  const claim = { ...requested, ...started };
  expect(Schema.is(WorkspaceClaim)(claim)).toBe(true);
  const quote = { ...quoteWithRequested(requested).candidates[0], requested: claim };
  expect(Result.isFailure(decodeResult({ mode: "local", candidates: [quote] }, strict))).toBe(true);
  const unknownBudget = { ...refused, requested: claim };
  expect(Result.isFailure(decodeResult({ mode: "local", candidates: [unknownBudget] }, strict))).toBe(true);
});

test("only a refusal can use the partial budget-unknown shape, with no invalid or extra fields", () => {
  for (const overrides of [
    { verdict: "fits" },
    { budget: null },
    { requested: { ...requested, memoryBytes: requested.memoryBytes - 1 } },
    { other: true },
  ]) {
    const wire = { mode: "local", candidates: [{ ...refused, ...overrides }] };
    expect(Result.isFailure(decodeResult(wire, strict))).toBe(true);
  }
});
