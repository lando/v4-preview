import { expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { Effect } from "effect";
import { buildOomDoctorCheck } from "../../src/cli/commands/doctor-oom.ts";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";

test("OOM diagnostics mask registered correlation values", async () => {
  // Given
  const secret = "oom-registered-canary";
  const envSecret = "oom-environment-canary";
  const service = makeRedactionService();
  await Effect.runPromise(service.registerValues([secret]));
  // When
  const check = buildOomDoctorCheck(
    { kind: "oom", correlation: { app: secret, containerName: envSecret } },
    { platform: "linux" },
    await Effect.runPromise(service.forProfile("secrets", { sourceEnv: { P5_OOM_SECRET: envSecret } })),
  );
  // Then
  expect(check?.context?.app).toBe("[redacted]");
  expect(check?.context?.containerName).toBe("[redacted]");
});

test("bundled Lando 3 translator ports observe later secret registration", async () => {
  // Given
  const service = makeRedactionService();
  const ports = await loadLando3TranslatorPorts(
    serviceTypeFacts,
    await Effect.runPromise(service.forProfile("secrets")),
  );
  const secret = "lando3-registered-canary";
  await Effect.runPromise(service.registerValues([secret]));
  // When
  const output = ports.redactor.redactString(`translation failed with ${secret}`);
  // Then
  expect(output).toBe("translation failed with [redacted]");
});

import { serviceTypeFacts } from "@lando/service-lando";
