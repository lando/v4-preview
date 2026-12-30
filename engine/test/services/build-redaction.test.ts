import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { createPayloadRedactor } from "@lando/sdk/secrets";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect } from "effect";
import { registerBuildRedaction } from "../../src/services/build-redaction.ts";
import { planWith, providerId } from "./build-app-runner-test-support.ts";

const plan = planWith({
  web: [
    {
      id: "install",
      phase: "app",
      command: { command: ["install"], env: { STEP_PASSWORD: "admin" } },
    },
  ],
});

test.each([true, false])(
  "build output is masked with the invocation's host environment (service=%p)",
  async (service) => {
    // Given: a host environment that differs from this process.
    const hostEnv = {
      API_TOKEN: "s3cr3t-value",
      DB_PASSWORD: "root",
      HTTPS_PROXY: "http://builder:proxy-canary@proxy.invalid:8080",
    };
    const register = registerBuildRedaction(plan).pipe(Effect.provideService(HostEnvironment, hostEnv));
    // When
    const registry = service ? makeRedactionService() : undefined;
    const { redactor, payloadValues } = await Effect.runPromise(
      registry ? register.pipe(Effect.provideService(RedactionService, registry)) : register,
    );
    // Then
    const text = `${providerId} root admin s3cr3t-value proxy-canary`;
    const expected = `${providerId} root [redacted] [redacted] [redacted]`;
    expect(redactor.redactString(text)).toBe(expected);
    const payload = createPayloadRedactor(payloadValues);
    const bytes = Buffer.concat([payload.write(new TextEncoder().encode(text)), payload.flush()]);
    expect(bytes.toString()).toBe(expected);
    if (registry) {
      // Later diagnostics receive no build options and depend on the registration alone.
      const diagnostics = await Effect.runPromise(registry.forProfile("secrets"));
      expect(diagnostics.redactString("build proxy-canary")).toBe("build [redacted]");
    }
  },
);
