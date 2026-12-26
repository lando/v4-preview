import { expect, test } from "bun:test";
import { encodeCommandResult } from "@lando/sdk/command-result";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { REDACTED, createPayloadRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import {
  type RedactionForProfileOptions,
  createPayloadValues,
  createStandaloneRedactor,
  makeRedactionService,
} from "../src/service.ts";

const payload = (text: string, options: RedactionForProfileOptions): string => {
  const redactor = createPayloadRedactor(createPayloadValues([], options));
  return Buffer.concat([redactor.write(new TextEncoder().encode(text)), redactor.flush()]).toString();
};

const surfaces = (text: string, options: RedactionForProfileOptions): readonly string[] => {
  const service = makeRedactionService();
  const values = Effect.runSync(service.payloadValues(options));
  const live = createPayloadRedactor(values);
  return [
    createStandaloneRedactor("secrets", options).redactString(text),
    Effect.runSync(service.forProfile("secrets", options)).redactString(text),
    payload(text, options),
    Buffer.concat([live.write(new TextEncoder().encode(text)), live.flush()]).toString(),
  ];
};

const expectText = (value: string, options: RedactionForProfileOptions, masked: boolean): void => {
  const text = `<${value}> plain`;
  const expected = masked ? `<${REDACTED}> plain` : text;
  expect(surfaces(text, options)).toEqual([expected, expected, expected, expected]);
};

test.each([
  ["DB_PASSWORD", "root"],
  ["APP_SECRET", "true"],
  ["PIN_TOKEN", "1234567"],
  ["API_TOKEN", "a1b2c"],
  ["API_TOKEN", "production"],
  ["API_TOKEN", "PRODUCTION"],
  ["API_TOKEN", "Production"],
  ["API_TOKEN", "abcdefghijklmno"],
  ["API_TOKEN", " root "],
])("a host %s=%s is not a credential, and the same declared value is", (name, value) => {
  expectText(value, { hostEnv: { [name]: value } }, false);
  expectText(value, { declaredEnv: { [name]: value } }, true);
  expectText(value, { hostEnv: { [name]: value }, declaredEnv: { [name]: value } }, true);
});

test.each([
  "a1b2c3",
  "12345678",
  "abcdefghijklmnop",
  "hunterTwo",
  "pass-word",
  "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
])("a host API_TOKEN=%s is masked", (value) => {
  expectText(value, { hostEnv: { API_TOKEN: value } }, true);
});

test("the floor does not touch a secret the user named with LANDO_SECRET_", () => {
  expectText("root", { hostEnv: { LANDO_SECRET_X: "root" } }, true);
});

test("a nested JSON object in a host variable follows the same rule", () => {
  const nested = (name: string, value: Record<string, string>): RedactionForProfileOptions => ({
    hostEnv: { [name]: JSON.stringify(value) },
  });
  expectText("root", nested("SETTINGS", { DB_PASSWORD: "root" }), false);
  expectText("s3cr3t-value", nested("SETTINGS", { DB_PASSWORD: "s3cr3t-value" }), true);
  expectText("root", nested("SETTINGS", { LANDO_SECRET_DB: "root" }), true);
  expectText("root", nested("LANDO_SECRET_SETTINGS", { DB_PASSWORD: "root" }), true);
  expectText("root", { declaredEnv: { SETTINGS: '{"DB_PASSWORD":"root"}' } }, true);
});

test("a weak host value never hides registered, resolved or plan values", () => {
  const hostEnv = { DB_PASSWORD: "root" };
  expectText("root", { hostEnv, redactionTokens: ["root"] }, true);
  expectText("root", { hostEnv, authoritativeTokens: ["root"] }, true);
  expectText("root", { hostEnv, wholeTokenValues: ["root"] }, true);
});

test("a host APP_SECRET=true leaves JSON output alone and keeps masking a strong token", () => {
  const hostEnv = { APP_SECRET: "true", API_TOKEN: "s3cr3t-value" };
  expect(payload('{"ok":true,"token":"s3cr3t-value"}\n', { hostEnv })).toBe(
    `{"ok":true,"token":"${REDACTED}"}\n`,
  );
  const encoded: unknown = JSON.parse(
    Effect.runSync(
      encodeCommandResult({
        command: "test:result",
        resultSchema: Schema.Unknown,
        outcome: { _tag: "success", value: { text: "ok is true", token: "x s3cr3t-value" } },
        redactor: createStandaloneRedactor("secrets", { hostEnv }),
      }),
    ),
  );
  expect(Schema.decodeUnknownSync(CommandResultEnvelope)(encoded).result).toEqual({
    text: "ok is true",
    token: REDACTED,
  });
});
