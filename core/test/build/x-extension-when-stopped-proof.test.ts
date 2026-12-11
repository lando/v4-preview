import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { schemaDigest } from "./x-extension-schema-parity-edit.ts";
import { evolveHistoricalWhenStopped, whenStoppedDeltas } from "./x-extension-when-stopped-proof.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

test("pins the independently reviewed whenStopped projections", () => {
  expect(createHash("sha256").update(JSON.stringify(whenStoppedDeltas)).digest("hex")).toBe(
    "32991a0947640fbdb384a7ec5204a337793d3ae76489f86465360a0a418e266e",
  );
});

for (const delta of whenStoppedDeltas) {
  const label = `${delta.mode} ${delta.kind} ${delta.witnessSha256.slice(0, 8)}`;
  const witness = wireObject(
    JSON.parse(Buffer.from(Bun.gunzipSync(Buffer.from(delta.witnessGzipBase64, "base64"))).toString()),
  );
  test(`adds only the reviewed optional whenStopped to ${label}`, () => {
    expect(schemaDigest(witness)).toBe(delta.witnessSha256);
    expect(schemaDigest(evolveHistoricalWhenStopped(witness))).toBe(delta.afterSha256);
    expect(schemaDigest(witness)).toBe(delta.witnessSha256);
  });
  test(`preserves an unrelated tampered field on ${label}`, () => {
    const input = { ...witness, properties: { ...wireObject(witness.properties), dir: { type: "number" } } };
    const fields = wireObject(evolveHistoricalWhenStopped(input).properties);
    expect(fields.whenStopped).toBeUndefined();
    expect(fields.dir).toEqual({ type: "number" });
  });
  test(`does not add whenStopped to an open ${label}`, () => {
    const input = { ...witness, additionalProperties: true };
    expect(wireObject(evolveHistoricalWhenStopped(input).properties).whenStopped).toBeUndefined();
  });
}
