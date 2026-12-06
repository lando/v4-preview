import { describe, expect, test } from "bun:test";
import {
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  landoServiceHomeStoreName as homeStoreName,
} from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";

import { appBuildKeyForStep, buildKeyForService } from "../../src/services/build-key.ts";

const providerId = ProviderId.make("test");
const provider = { ...TestRuntimeProvider, id: providerId, version: "1.0.0", platform: "linux" as const };

const baseServiceFields = {
  name: ServiceName.make("web"),
  type: "node",
  provider: providerId,
  artifact: { kind: "ref" as const, ref: "debian:12" },
  environment: {},
  mounts: [] as ServicePlan["mounts"],
  endpoints: [] as ServicePlan["endpoints"],
  routes: [] as ServicePlan["routes"],
  dependsOn: [] as ServicePlan["dependsOn"],
  hostAliases: [] as ServicePlan["hostAliases"],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    source: "build-key-user.test",
    runtime: 4 as const,
  },
};

const serviceWithStepUser = (user?: string | null): ServicePlan => ({
  ...baseServiceFields,
  extensions: {
    "@lando/core/service-features": {
      buildSteps: [
        {
          id: "scaffold",
          phase: "build",
          command: "mkdir -p /etc/lando",
          ...(user === null ? { user: undefined } : user === undefined ? {} : { user }),
        },
      ],
    },
  },
});

const serviceWithOrderedSteps = (steps: ReadonlyArray<{ readonly user?: string }>): ServicePlan => ({
  ...baseServiceFields,
  extensions: {
    "@lando/core/service-features": {
      buildSteps: steps.map((step, index) => ({
        id: `step-${index}`,
        phase: "build" as const,
        command: "true",
        ...(step.user === undefined ? {} : { user: step.user }),
      })),
    },
  },
});

const keyForStepUser = (user?: string | null): Promise<string> =>
  Effect.runPromise(buildKeyForService(provider, serviceWithStepUser(user)));

const keyForOrderedSteps = (steps: ReadonlyArray<{ readonly user?: string }>): Promise<string> =>
  Effect.runPromise(buildKeyForService(provider, serviceWithOrderedSteps(steps)));
const serviceWithRenumber = (uid: string): ServicePlan => ({
  ...baseServiceFields,
  projectUser: { name: "www-data", uid: Number(uid), gid: Number(uid) },
  extensions: {
    "@lando/core/service-features": {
      buildSteps: [
        {
          id: "lando.project-user:renumber",
          phase: "build",
          user: "root",
          command: ["sh", "-c", `usermod -o -u '${uid}' www-data`],
        },
      ],
    },
  },
});

describe("build step user identity", () => {
  test("keeps the artifact build key unchanged when home storage is added", async () => {
    // Given
    const service = serviceWithStepUser("root");
    const before = await Effect.runPromise(buildKeyForService(provider, service));
    // When
    const after = await Effect.runPromise(
      buildKeyForService(provider, {
        ...service,
        mounts: [
          {
            type: "volume",
            store: homeStoreName("app", "web", "root"),
            target: PortablePath.make("/root"),
            readOnly: false,
          },
        ],
      }),
    );
    // Then
    expect(after).toBe(before);
  });

  test("changes the artifact build key when step user differs", async () => {
    // Given / When
    const asRoot = await keyForStepUser("root");
    const asWww = await keyForStepUser("www-data");

    // Then
    expect(asRoot).not.toBe(asWww);
  });

  test("keeps repeated identical user inputs stable", async () => {
    // Given / When
    const first = await keyForStepUser("root");
    const repeated = await keyForStepUser("root");

    // Then
    expect(repeated).toBe(first);
  });

  test("treats omitted user the same as an explicitly-absent user key", async () => {
    // Given / When
    const omitted = await keyForStepUser(undefined);
    const explicitAbsent = await keyForStepUser(null);

    // Then
    expect(omitted).toBe(explicitAbsent);
  });

  test("keeps step order significant when the same user is on different steps", async () => {
    // Given / When
    const userFirst = await keyForOrderedSteps([{ user: "root" }, {}]);
    const userSecond = await keyForOrderedSteps([{}, { user: "root" }]);

    // Then
    expect(userFirst).not.toBe(userSecond);
  });
});

describe("appBuildKeyForStep user identity", () => {
  const appService = (): ServicePlan => ({
    ...baseServiceFields,
    extensions: {},
  });

  test("keeps the app-step build key unchanged when home storage is added", () => {
    // Given
    const service = appService();
    const input = { command: ["sh", "-c", "echo hi"], service, stepId: "app-step" };
    const before = appBuildKeyForStep(input);
    // When
    const after = appBuildKeyForStep({
      ...input,
      service: {
        ...service,
        mounts: [
          {
            type: "volume",
            store: homeStoreName("app", "web", "root"),
            target: PortablePath.make("/root"),
            readOnly: false,
          },
        ],
      },
    });
    // Then
    expect(after).toBe(before);
  });

  test("changes the app-phase key when the step resolved user changes", () => {
    // Given
    const service = appService();
    const base = {
      command: ["sh", "-c", "echo hi"],
      service,
      stepId: "app-step",
    };

    // When
    const asRoot = appBuildKeyForStep({ ...base, user: "root" });
    const asWww = appBuildKeyForStep({ ...base, user: "www-data" });
    const omitted = appBuildKeyForStep(base);
    const repeated = appBuildKeyForStep({ ...base, user: "root" });

    // Then
    expect(asRoot).not.toBe(asWww);
    expect(asRoot).not.toBe(omitted);
    expect(repeated).toBe(asRoot);
  });
});

describe("project-user renumber build key", () => {
  test("host ids in the renumber step change the artifact build key", async () => {
    const first = await Effect.runPromise(buildKeyForService(provider, serviceWithRenumber("1000")));
    const second = await Effect.runPromise(buildKeyForService(provider, serviceWithRenumber("1001")));
    expect(first).not.toBe(second);
  });
});
