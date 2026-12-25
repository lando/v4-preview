import { expect, test } from "bun:test";
import { CLONED_SERVICE_PROVENANCE_KEY, ServiceName } from "@lando/sdk/schema";
import { Effect, Result } from "effect";

import { validateServiceDependencies } from "../../src/services/dependency-validation.ts";

test.each([true, false])(
  "explicitly disabled readiness cannot satisfy a healthy dependency (required=%s)",
  async (required) => {
    // Given
    const probe = {
      kind: "command",
      command: ["healthy"],
      intervalSeconds: 0,
      timeoutSeconds: 1,
      retries: 0,
    };
    const services = {
      web: { dependsOn: [{ service: "db", condition: "service_healthy", required }] },
      db: { dependsOn: [], healthcheck: probe, readiness: { ...probe, kind: "none" } },
    };
    // When
    const result = await Effect.runPromise(Effect.result(validateServiceDependencies("/app", services)));
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure._tag).toBe("LandofileValidationError");
  },
);

test("reports the first dependency cycle with authored conditions and its closing edge", async () => {
  // Given: a leading service enters a cycle that starts at db, not web.
  const services = {
    web: { dependsOn: [{ service: "db", condition: "service_started", required: true }] },
    db: { dependsOn: [{ service: "cache", condition: "service_completed_successfully", required: false }] },
    cache: { dependsOn: [{ service: "db", condition: "service_started", required: false }] },
  };
  // When
  const error = await Effect.runPromise(Effect.flip(validateServiceDependencies("/app", services)));
  // Then
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    message:
      "Dependency cycle detected: db --[service_completed_successfully]--> cache --[service_started]--> db. Remove or redirect one dependency edge; required: false does not break a dependency cycle.",
    file: "/app",
    issues: [{ path: ["services", "cache", "depends_on"] }],
  });
});

test("reports a self dependency as a one-edge cycle", async () => {
  // Given
  const services = { web: { dependsOn: [{ service: "web", condition: "service_started", required: true }] } };
  // When
  const error = await Effect.runPromise(Effect.flip(validateServiceDependencies("/app", services)));
  // Then
  expect(error).toMatchObject({
    message:
      "Dependency cycle detected: web --[service_started]--> web. Remove or redirect one dependency edge; required: false does not break a dependency cycle.",
    issues: [{ path: ["services", "web", "depends_on"] }],
  });
});

test.each([
  { target: "worker", cycle: "worker --[service_started]--> worker" },
  { target: "db", cycle: "db --[service_started]--> worker --[service_started]--> db" },
])("locates a derived cycle through $target at the source dependency", async ({ target, cycle }) => {
  const edge = { service: target, condition: "service_started", required: true };
  const services = {
    web: { dependsOn: [edge] },
    ...(target === "db"
      ? { db: { dependsOn: [{ service: "worker", condition: "service_started", required: true }] } }
      : {}),
    worker: { dependsOn: [edge], provenance: { derivedFrom: "web" } },
  };

  const error = await Effect.runPromise(Effect.flip(validateServiceDependencies("/app", services)));

  expect(error.issues).toMatchObject([{ path: ["services", "web", "depends_on"] }]);
  expect(error.message).toContain(cycle);
});

test("keeps a generated companion's cycle path even with inherited derived provenance", async () => {
  const services = {
    worker: { dependsOn: [{ service: "companion", condition: "service_started", required: true }] },
    companion: {
      dependsOn: [{ service: "worker", condition: "service_started", required: true }],
      provenance: {
        derivedFrom: "web",
        [CLONED_SERVICE_PROVENANCE_KEY]: { from: "worker", feature: "companion-feature" },
      },
    },
  };

  const error = await Effect.runPromise(Effect.flip(validateServiceDependencies("/app", services)));

  expect(error.issues).toMatchObject([{ path: ["services", "companion", "depends_on"] }]);
});

test("treats __proto__ as missing unless it is an own service property", async () => {
  // Given
  const services = {
    web: {
      dependsOn: [
        { service: ServiceName.make("__proto__"), condition: "service_started" as const, required: true },
      ],
    },
  };

  // When
  const error = await Effect.runPromise(Effect.flip(validateServiceDependencies("/app", services)));

  // Then
  expect(error).toMatchObject({ _tag: "LandofileValidationError" });
  expect(error.message).toContain("missing service __proto__");
});
