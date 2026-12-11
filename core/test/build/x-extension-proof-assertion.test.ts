import { expect, test } from "bun:test";
import { assertProofEquals } from "./x-extension-proof-assertion.ts";

test("accepts structurally equal subtrees regardless of object key order", () => {
  expect(() => assertProofEquals({ a: [1, 2], b: false }, { b: false, a: [1, 2] })).not.toThrow();
});

test("reports an added property on the current side", () => {
  expect(() => assertProofEquals({ properties: {} }, { properties: { task: { type: "string" } } })).toThrow(
    /\+ \$\.properties\.task: replayed <missing>; current .*"string"/,
  );
});

test("reports a removed property on the current side", () => {
  expect(() => assertProofEquals({ properties: { "x.*": false } }, { properties: {} })).toThrow(
    /- \$\.properties\["x\.\*"\]: replayed false; current <missing>/,
  );
});

test("reports a changed constraint inside an array", () => {
  expect(() => assertProofEquals({ anyOf: [{ minLength: 1 }] }, { anyOf: [{ minLength: 2 }] })).toThrow(
    /~ \$\.anyOf\[0\]\.minLength: replayed 1; current 2/,
  );
});
