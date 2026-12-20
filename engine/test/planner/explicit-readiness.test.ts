import { expect, test } from "bun:test";
import { ContainerUser, ServiceConfig, ServiceName, effectiveReadiness } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { applyAuthoredHealthcheck } from "../../src/planner/authored.ts";
import { validateServiceProbes } from "../../src/planner/service-probes.ts";
import { planWith } from "../services/build-app-runner-test-support.ts";

const native = {
  kind: "command",
  command: ["cheap"],
  intervalSeconds: 10,
  timeoutSeconds: 5,
  retries: 5,
} as const;
const strong = { ...native, command: ["strong"] };
const plan = planWith({ web: [] }, { web: { healthcheck: native, readiness: strong } });
const web = plan.services[ServiceName.make("web")];
if (web === undefined) throw new TypeError("Missing fixture service");

test.each([false, ["custom"]])("native override preserves contributed readiness: %j", (healthcheck) => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({ healthcheck });
  // When
  const result = applyAuthoredHealthcheck(web, config);
  // Then
  expect(effectiveReadiness(result)).toEqual(strong);
});

test("explicit false readiness blocks native fallback", () => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({ readiness: false });
  // When
  const result = applyAuthoredHealthcheck(web, config);
  // Then
  expect(effectiveReadiness(result)?.kind).toBe("none");
  expect(result.healthcheck).toEqual(native);
  expect(result.readinessSource).toBe("authored");
});

test("timing-only readiness inherits its own stronger command", () => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({ readiness: { timeoutSeconds: 9 } });
  // When
  const result = applyAuthoredHealthcheck(web, config);
  // Then
  expect(result.readiness).toEqual({ ...strong, timeoutSeconds: 9 });
  expect(result.healthcheck).toEqual(native);
});

test("authored readiness overrides the contributed start interval", () => {
  const contributed = { ...web, readiness: { ...strong, startIntervalSeconds: 2 } };
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    readiness: { startPeriodSeconds: 30, startIntervalSeconds: 1, intervalSeconds: 10 },
  });

  const result = applyAuthoredHealthcheck(contributed, config);

  expect(result.readiness).toMatchObject({
    startPeriodSeconds: 30,
    startIntervalSeconds: 1,
    intervalSeconds: 10,
  });
});

test("readiness inherits the start interval from an authored healthcheck when no readiness plan exists", () => {
  const { readiness: _readiness, ...bare } = web;
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    healthcheck: { startPeriodSeconds: 30, startIntervalSeconds: 2 },
    readiness: { intervalSeconds: 10 },
  });

  const result = applyAuthoredHealthcheck(bare, config);

  expect(result.readiness).toMatchObject({
    startPeriodSeconds: 30,
    startIntervalSeconds: 2,
    intervalSeconds: 10,
  });
});

test("authored host readiness drops a contributed container identity", async () => {
  // Given
  const contributed = { ...web, readiness: { ...strong, user: ContainerUser.make("root") } };
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    readiness: { target: "host", command: "test -f .ready" },
  });
  // When
  const service = applyAuthoredHealthcheck(contributed, config);
  const validation = await Effect.runPromise(
    Effect.result(validateServiceProbes({ ...plan, services: { [service.name]: service } })),
  );
  // Then
  expect(service.readiness?.executionTarget).toBe("host");
  expect(service.readiness?.user).toBeUndefined();
  expect(Result.isSuccess(validation)).toBe(true);
});

test.each([
  { user: "root", command: ["true"] },
  { target: "host", disable: true },
  { user: "root", disable: true },
])("native execution metadata rejects even disabled checks: %j", async (healthcheck) => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({ healthcheck });
  const service = applyAuthoredHealthcheck(web, config);
  // When
  const result = await Effect.runPromise(
    Effect.result(validateServiceProbes({ ...plan, services: { [service.name]: service } })),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure._tag).toBe("HealthcheckTargetUnsupportedError");
});

test("active missing command is a validation failure", async () => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({ readiness: {} });
  const { readiness: _readiness, healthcheck: _healthcheck, ...bare } = web;
  const service = applyAuthoredHealthcheck(bare, config);
  // When
  const result = await Effect.runPromise(
    Effect.result(validateServiceProbes({ ...plan, services: { [service.name]: service } })),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure._tag).toBe("LandofileValidationError");
});

test("disabled native health does not silently disable an authored readiness object", async () => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    healthcheck: false,
    readiness: { timeoutSeconds: 1 },
  });
  const { readiness: _readiness, ...bare } = web;
  const service = applyAuthoredHealthcheck(bare, config);
  // When
  const result = await Effect.runPromise(
    Effect.result(validateServiceProbes({ ...plan, services: { [service.name]: service } })),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure._tag).toBe("LandofileValidationError");
});

test("native health rejects an explicit user even when it matches the service identity", async () => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    user: "root",
    healthcheck: { command: "true", user: "root" },
  });
  const service = applyAuthoredHealthcheck({ ...web, user: "root" }, config);
  // When
  const result = await Effect.runPromise(
    Effect.result(validateServiceProbes({ ...plan, services: { [service.name]: service } })),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure._tag).toBe("HealthcheckTargetUnsupportedError");
});

test("final-plan host readiness string command rejects Bun Shell dialect", async () => {
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    readiness: { target: "host", command: "test -f ${READY}" },
  });
  // Plan-level command is already decoded text (no Landofile $$ escape).
  const service = applyAuthoredHealthcheck(web, config);
  // Force a braced form onto the plan probe command.
  const readiness = service.readiness;
  if (readiness === undefined) throw new TypeError("expected host readiness");
  const poisoned = {
    ...service,
    readiness: { ...readiness, command: "test -f ${READY}" },
  };
  const validation = await Effect.runPromise(
    Effect.result(validateServiceProbes({ ...plan, services: { [poisoned.name]: poisoned } })),
  );
  expect(Result.isFailure(validation)).toBe(true);
  if (Result.isSuccess(validation)) return;
  expect(validation.failure._tag).toBe("LandofileValidationError");
  if (validation.failure._tag === "LandofileValidationError") {
    expect(validation.failure.issues[0]?.rule).toBe("landofile.host-shell");
    expect(validation.failure.issues[0]?.path).toEqual(["services", "web", "readiness", "command"]);
  }
});

test("explicit authored TCP readiness drops a contributed follow-up command", () => {
  // Given: a contributed readiness check that dials then runs a protocol command.
  const contributed = {
    ...web,
    readiness: {
      kind: "tcp" as const,
      target: { port: 27017, transport: "tcp" as const, names: [], primary: false },
      command: ["mongosh", "--eval", "ping"],
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
    },
  };
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    readiness: { kind: "tcp", port: 27017 },
  });
  // When
  const result = applyAuthoredHealthcheck(contributed, config);
  // Then
  expect(result.readiness).toEqual({
    kind: "tcp",
    port: 27017,
    intervalSeconds: 10,
    timeoutSeconds: 5,
    retries: 5,
  });
});

test("timing-only readiness keeps a contributed TCP follow-up command", () => {
  // Given
  const contributed = {
    ...web,
    readiness: {
      kind: "tcp" as const,
      target: { port: 27017, transport: "tcp" as const, names: [], primary: false },
      command: ["mongosh", "--eval", "ping"],
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
    },
  };
  const config = Schema.decodeUnknownSync(ServiceConfig)({ readiness: { timeoutSeconds: 9 } });
  // When
  const result = applyAuthoredHealthcheck(contributed, config);
  // Then
  expect(result.readiness).toMatchObject({
    kind: "tcp",
    target: { port: 27017, transport: "tcp", names: [], primary: false },
    command: ["mongosh", "--eval", "ping"],
    timeoutSeconds: 9,
  });
});

test("authored TCP follow-up keeps the contributed listener target", () => {
  // Given: a contributed readiness check with a declared listener and follow-up command.
  const contributed = {
    ...web,
    readiness: {
      kind: "tcp" as const,
      target: { port: 27017, transport: "tcp" as const, names: [], primary: false },
      command: ["mongosh", "--eval", "ping"],
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
    },
  };
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    readiness: { kind: "tcp", command: ["custom-check"] },
  });
  // When
  const result = applyAuthoredHealthcheck(contributed, config);
  // Then
  expect(result.readiness).toEqual({
    kind: "tcp",
    target: { port: 27017, transport: "tcp", names: [], primary: false },
    command: ["custom-check"],
    intervalSeconds: 10,
    timeoutSeconds: 5,
    retries: 5,
  });
});
