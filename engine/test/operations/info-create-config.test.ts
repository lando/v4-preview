import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { libpodLifecycleDialect } from "@lando/container-runtime/dialect";
import { describeServiceCreate } from "@lando/container-runtime/service-create-description";
import { FileSyncSelectionError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppliedAppPlan,
  PortablePath,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { AppPlanner, type RuntimeProviderShape } from "@lando/sdk/services";
import {
  makeAppliedAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { type InfoAppOptions, infoApp } from "../../src/operations/info.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const removed = ServiceName.make("removed");
const recordedBase = appliedPlanRecord(plan);
const applied: AppliedAppPlan = makeAppliedAppPlanFixture({
  ...recordedBase,
  services: {
    [web.name]: makeServicePlanFixture({ ...web, command: ["node", "applied.js"] }),
    [removed]: makeServicePlanFixture({ ...web, name: removed }),
  },
  primaryService: plan.primaryService,
});
const desired = makeExecutableAppPlanFixture({
  ...plan,
  services: {
    [web.name]: makeServicePlanFixture({
      ...web,
      command: ["node", "desired.js"],
      environment: { PLAIN: "plain-literal-value", API_TOKEN: { _tag: "SecretRef", reference: "CC_TOKEN" } },
      mounts: [
        {
          type: "bind",
          source: "/srv/app/config.json",
          target: PortablePath.make("/etc/app/config.json"),
          readOnly: true,
          realization: "passthrough",
          origin: "authored",
          fileMode: 0o644,
        },
        {
          type: "inline",
          target: PortablePath.make("/usr/local/etc/php/conf.d/lando.ini"),
          content: "inline-secret-looking-content\n",
          mode: 0o444,
          readOnly: true,
          origin: "service",
        },
      ],
    }),
  },
  primaryService: plan.primaryService,
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const runInfo = (
  options: InfoAppOptions,
  providerOverrides: Partial<RuntimeProviderShape>,
  planned: () => Effect.Effect<typeof desired, FileSyncSelectionError> = () => Effect.succeed(desired),
) => {
  const harness = makeHarness({
    appliedPlans: [applied],
    resolveAppliedPlan: () => Effect.succeed(applied),
    providerOverrides,
    inspect: ({ service }) =>
      Effect.succeed({
        app: plan.id,
        service,
        providerId: plan.provider,
        status: "running",
        publications: { status: "missing" },
      }),
  });
  roots.push(harness.userDataRoot);
  return Effect.runPromise(
    withResolvedCwd(
      plan.root,
      infoApp(options).pipe(Effect.provideService(AppPlanner, { plan: planned })),
    ).pipe(Effect.provide(harness.layer)),
  );
};

const recordingDescriber = () => {
  const described: Array<{ readonly plan: AppPlan; readonly service: ServicePlan }> = [];
  const describeCreateConfig: NonNullable<RuntimeProviderShape["describeCreateConfig"]> = (
    target,
    service,
  ) => {
    described.push({ plan: target, service });
    return describeServiceCreate(target, service, libpodLifecycleDialect);
  };
  return { described, describeCreateConfig };
};

const row = (info: Awaited<ReturnType<typeof runInfo>>, name: string) =>
  info.services.find((service) => service.service === name);

test("create config describes the desired plan, never the recorded applied one", async () => {
  // Given an applied web that runs applied.js and a Landofile that now runs desired.js
  const { described, describeCreateConfig } = recordingDescriber();

  // When info is asked for create config
  const info = await runInfo({ createConfig: true }, { describeCreateConfig });

  // Then the provider describes only the desired service, and the row says so
  expect(described.map(({ plan: target, service }) => [target === desired, service.command])).toEqual([
    [true, ["node", "desired.js"]],
  ]);
  expect(row(info, "web")?.createConfig).toMatchObject({
    status: "described",
    source: "desired",
    command: ["node", "desired.js"],
    environment: [
      { name: "PLAIN", kind: "literal" },
      { name: "API_TOKEN", kind: "secret" },
    ],
    mounts: [
      {
        type: "bind",
        target: "/etc/app/config.json",
        source: "/srv/app/config.json",
        readOnly: true,
        provenance: "authored",
        delivery: "staged-copy",
      },
      // An inline file is a private copy: its content never reaches the view, nor a source
      {
        type: "bind",
        target: "/usr/local/etc/php/conf.d/lando.ini",
        readOnly: true,
        delivery: "staged-copy",
      },
    ],
  });
  // And a service the Landofile dropped is unavailable rather than re-lowered from its record
  expect(row(info, "removed")?.createConfig).toMatchObject({
    status: "unavailable",
    reason: "removed-from-landofile",
  });
  const text = JSON.stringify(info);
  expect(text).not.toContain("plain-literal-value");
  expect(text).not.toContain("CC_TOKEN");
  expect(text).not.toContain("inline-secret-looking-content");
});

test("default info neither describes nor reports create config", async () => {
  const { described, describeCreateConfig } = recordingDescriber();

  const info = await runInfo({}, { describeCreateConfig });

  expect(described).toEqual([]);
  expect(info.services.map((service) => "createConfig" in service)).toEqual([false, false]);
});

test("a provider that cannot describe its requests is unavailable, not empty", async () => {
  const info = await runInfo({ createConfig: true }, {});

  expect(row(info, "web")?.createConfig).toEqual({
    status: "unavailable",
    reason: "provider-unsupported",
    message: expect.stringContaining("cannot describe"),
  });
});

test("an unplannable Landofile leaves every row unavailable", async () => {
  const { described, describeCreateConfig } = recordingDescriber();
  const failure = new FileSyncSelectionError({
    reason: "missing",
    candidates: [],
    message: "Desired file-sync engine is unavailable",
    remediation: "Install the desired file-sync engine.",
  });

  const info = await runInfo({ createConfig: true }, { describeCreateConfig }, () => Effect.fail(failure));

  expect(described).toEqual([]);
  expect(info.services.map((service) => service.createConfig)).toEqual([
    expect.objectContaining({ status: "unavailable", reason: "landofile-unavailable" }),
    expect.objectContaining({ status: "unavailable", reason: "landofile-unavailable" }),
  ]);
});
