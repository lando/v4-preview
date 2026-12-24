import { expect, test } from "bun:test";
import { redactProseField } from "@lando/sdk/secrets";

test.each([
  ["Owner: web team. API_TOKEN: hunter2", "Owner: web team. API_TOKEN: [redacted]"],
  ["staging (DB_PASSWORD:hunter2)", "staging (DB_PASSWORD:[redacted]"],
  ["old **password** : hunter2 # note", "old **password** : [redacted]"],
  ["  # API_TOKEN: hunter2", "  # API_TOKEN: [redacted]"],
  ["API_TOKEN:hunter2", "API_TOKEN:[redacted]"],
])("masks the rest of a line that names a secret: %s", (line, masked) => {
  expect(redactProseField(line)).toBe(masked);
});

test.each([
  "Production runs 8.3: see https://example.com:8443/token",
  "ask Robin for the API_TOKEN:",
  // The scanner already judged a key that starts its line, including published defaults and references.
  "  - password: lando",
  "API_TOKEN: ${API_TOKEN}",
])("leaves %s as it is", (line) => {
  expect(redactProseField(line)).toBe(line);
});
