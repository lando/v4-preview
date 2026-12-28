import { expect, test } from "bun:test";
import { collectSecretEnvValues, createStandaloneRedactor } from "@lando/redaction/service";

test("redacts Redis client authentication when it arrives through the environment", () => {
  // Given
  const password = "redis-auth-secret";
  const hostEnv = { REDISCLI_AUTH: password };
  // When
  const tokens = collectSecretEnvValues(hostEnv);
  const redactor = createStandaloneRedactor("secrets", { hostEnv });
  // Then
  expect(tokens).toContain(password);
  expect(redactor.redactString(password)).toBe("[redacted]");
});
