import { expect, test } from "bun:test";
import { LandofileAuthoringFragment, LandofileShape } from "@lando/sdk/schema";
import { Schema } from "effect";

const strict = { onExcessProperty: "error" } as const;

test("round-trips a derived service through the Landofile codec without normalizing its process", () => {
  const worker = { api: 4, from: "web", command: 'bin/jobs "$QUEUE"', restart: "unless-stopped" } as const;
  const input = { name: "demo", services: { web: { image: "ruby:3.3" }, worker } };

  const decoded = Schema.decodeUnknownSync(LandofileShape)(input, strict);
  const encoded = Schema.encodeSync(LandofileShape)(decoded, strict);

  expect(encoded).toEqual(input);
  expect(Schema.decodeUnknownSync(LandofileShape)(encoded, strict)).toEqual(decoded);
});

test("the authoring fragment codec accepts a parent reference alone", () => {
  const fragment = { services: { worker: { from: "web" } } };

  const decoded = Schema.decodeUnknownSync(LandofileAuthoringFragment)(fragment, strict);

  expect(Schema.encodeSync(LandofileAuthoringFragment)(decoded, strict)).toEqual(fragment);
});
