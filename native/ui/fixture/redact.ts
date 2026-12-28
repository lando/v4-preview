import {
  encodeCommandResult,
  encodeStreamEventFrame,
  encodeStreamResultFrame,
  encodeStreamStdoutFrame,
} from "@lando/sdk/command-result";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";

const redactor = createRedactor("secrets", {
  authoritativeValues: ["faux-A", "faux-B", "é☃", "ababa", "babac", "123"],
});
const lines = [
  "before faux-A after", "ababacfaux-B", "é☃é☃", "trace 123 hidden",
  'token="hidden words"; done', "Authorization: Bearer Ab7-xy", "token=faux-A",
  "password=lando", 'api_key="open', "token=☃xyz, public", "ok Bearer token expected",
  "one\npassword=hidden\nend", "not a sensitive line",
].map(text => JSON.stringify(redactor.redactString(text)));

const value = {
  token: "demo-1",
  password: { note: "demo-2" },
  apiKey: [1, false, null, "demo-3"],
  "faux-A": "hello",
  "faux-B": "world",
  "[redacted]": "marker",
  ids: ["faux-A", "user", "é☃"],
  mount: { type: "inline", readOnly: true, target: "/file", content: "日本" },
};
const base = { command: "info", resultSchema: Schema.Unknown, redactor };
const doc = { ...base, outcome: { _tag: "success", value } } as const;
lines.push(Effect.runSync(encodeCommandResult(doc)));
lines.push(Effect.runSync(encodeStreamResultFrame(doc)));
lines.push(JSON.stringify(Effect.runSync(encodeCommandResult({ ...doc, format: "yaml" }))));
lines.push(Effect.runSync(encodeStreamEventFrame({ event: "demo", payload: value, redactor })));
const error = {
  _tag: "ColorSelectionError", message: "Unsupported faux-A", value: "faux-A",
  source: "flag", remediation: "Try faux-B.",
};
lines.push(Effect.runSync(encodeCommandResult({
  ...base, command: "cli:color-selection", outcome: { _tag: "failure", error, additionalErrors: [] },
})));
lines.push(Effect.runSync(encodeCommandResult({
  ...base, outcome: { _tag: "success", value: { redactionTokens: ["private-fixture"], name: "ok" } },
})));
// Compare each split to the SDK's complete logical channel, with no prefix release.
const chunk = 'before faux-A after\npassword="hidden words"; done';
const frame = Effect.runSync(encodeStreamStdoutFrame({ chunk, service: "web", redactor }));
for (let i = 0; i <= chunk.length; i++) lines.push(frame);
process.stdout.write(lines.join("\n") + "\n");
