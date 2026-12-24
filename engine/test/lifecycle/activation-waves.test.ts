import { expect, test } from "bun:test";
import {
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  ServiceName,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { activationWaves } from "../../src/lifecycle/activation-waves.ts";
import { planWith } from "../services/build-app-runner-test-support.ts";

const step = { phase: "app", command: "install" };
const worker = { provenance: { derivedFrom: "web" } };
const needs = (name: string) => ({
  dependsOn: [{ service: ServiceName.make(name), condition: "service_started" as const, required: true }],
});

test("worker barriers propagate through dependencies and repeat when a dependent builds for its own worker", () => {
  const plan = planWith(
    { second: [], consumer: [], api: [step], worker: [], web: [step], db: [] },
    {
      second: { provenance: { derivedFrom: "api" }, ...needs("worker") },
      consumer: needs("api"),
      api: needs("worker"),
      worker,
    },
  );
  expect(Effect.runSync(activationWaves(plan)).map((names) => names.map(String))).toEqual([
    ["web", "db"],
    ["consumer", "api", "worker"],
    ["second"],
  ]);
});

test("a parked, unselected or advisory-only source creates no barrier", () => {
  const advisory = { code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED", message: "failed", remediation: "retry" };
  for (const plan of [
    planWith({ web: [step], worker: [] }, { web: { parked: true }, worker }),
    planWith({ worker: [] }, { worker }),
    planWith({ web: [{ ...step, advisory }], worker: [] }, { worker }),
  ]) {
    expect(Effect.runSync(activationWaves(plan))).toEqual([Object.values(plan.services).map((s) => s.name)]);
  }
});

test("a job waits no longer than its own worker allows", () => {
  const plan = planWith(
    { job: [step], worker: [] },
    {
      worker: {
        provenance: { derivedFrom: "job" },
        dependsOn: [
          { service: ServiceName.make("job"), condition: "service_completed_successfully", required: true },
        ],
      },
    },
  );
  expect(Effect.runSync(activationWaves(plan)).map((names) => names.map(String))).toEqual([
    ["job"],
    ["worker"],
  ]);
});

test("a deferred consumer brings its generated jobs with it so the provider can run them", () => {
  const plan = planWith(
    { web: [step], worker: [], api: [], prepare: [], env: [] },
    {
      worker,
      api: {
        dependsOn: ["worker", "prepare", "env"].map((name) => ({
          service: ServiceName.make(name),
          condition: name === "worker" ? "service_started" : "service_completed_successfully",
          required: true,
        })),
      },
      prepare: { extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: "api", digest: "build" } } },
      env: { extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { consumers: ["api"], kind: "node" } } },
    },
  );
  expect(Effect.runSync(activationWaves(plan)).map((names) => names.map(String))).toEqual([
    ["web"],
    ["worker", "api", "prepare", "env"],
  ]);
});
