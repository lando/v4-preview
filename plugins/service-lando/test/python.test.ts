import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, type ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";

import {
  PYTHON_FEATURE_ID,
  FRAMEWORK_PRESETS as PYTHON_FRAMEWORK_PRESETS,
  SUPPORTED_PYTHON_FRAMEWORKS,
  SUPPORTED_PYTHON_VERSIONS,
  python312ServiceType,
  pythonServiceFeature,
} from "../src/services/python.ts";
import { FRAMEWORK_PRESETS as RUBY_FRAMEWORK_PRESETS } from "../src/services/ruby.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-05-17T22:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const APP_ROOT = "/srv/apps/myapp";
test.each([
  ["flask", "FLASK_RUN_HOST"],
  ["fastapi", "UVICORN_HOST"],
])("%s listener host defaults remain overridable", async (framework, host) => {
  // Given / When
  const plan = await composePythonPlan(python312ServiceType, {
    type: "python:3.12",
    framework,
    environment: { [host]: "127.0.0.2" },
  });
  // Then
  expect(plan.environment[host]).toBe("127.0.0.2");
});
const featureOverrides = new Map([[PYTHON_FEATURE_ID, pythonServiceFeature]]);

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { web: raw },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composePythonPlan = (
  serviceType: ServiceType,
  raw: unknown,
  appRoot = APP_ROOT,
): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType,
    service: decodeService(raw),
    appRoot,
    appName: "myapp",
    serviceName: "web",
    metadata,
    featureOverrides,
  });

const expectRejectsToThrow = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
  let rejected = false;
  await promise.then(
    () => undefined,
    (error: unknown) => {
      rejected = true;
      const message =
        error instanceof ServiceTypeError
          ? [error.message, ...(error.issues ?? []).map((issue) => issue.suggestion ?? "")].join(" ")
          : error instanceof Error
            ? error.message
            : String(error);
      expect(message).toMatch(pattern);
    },
  );
  expect(rejected).toBe(true);
};

describe("python ServiceType — supported versions and frameworks", () => {
  test("exposes 3.12 as the supported python version", () => {
    expect([...SUPPORTED_PYTHON_VERSIONS]).toEqual(["3.12"]);
  });

  test("exposes django, fastapi, flask, none as supported frameworks", () => {
    expect([...SUPPORTED_PYTHON_FRAMEWORKS]).toEqual(["django", "fastapi", "flask", "none"]);
  });
});

describe("python:3.12 ServiceType", () => {
  test("plans a default Python 3.12 web service with framework=none defaults", async () => {
    const plan = await composePythonPlan(python312ServiceType, { type: "python:3.12" });

    expect(plan.type).toBe("python:3.12");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "python:3.12-slim" });
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
    expect(String(plan.workingDirectory)).toBe("/app");

    expect(String(serviceAppMount(plan)?.source)).toBe(APP_ROOT);
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
    expect(serviceAppMount(plan)?.readOnly).toBe(false);
    expect(serviceAppMount(plan)?.excludes).toEqual(expect.arrayContaining(["__pycache__", ".venv"]));

    expect(
      plan.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([]);

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8000, protocol: "http", name: "web", primary: true },
    ]);

    expect(plan.healthcheck).toBeUndefined();

    expect(plan.environment).toMatchObject({
      LANDO: "ON",
      LANDO_APP_NAME: "myapp",
      LANDO_APP_KIND: "user",
      LANDO_APP_ROOT: "/app",
      LANDO_PROJECT: "myapp",
      LANDO_PROJECT_MOUNT: "/app",
      LANDO_SERVICE_API: "4",
      LANDO_SERVICE_NAME: "web",
      LANDO_SERVICE_TYPE: "python:3.12",
      PYTHONUNBUFFERED: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    });

    expect(plan.extensions["lando-service-python"]).toEqual({
      framework: "none",
      version: "3.12",
      port: 8000,
    });
  });

  test("framework=django sets port 8000 without exporting DJANGO_SETTINGS_MODULE", async () => {
    const plan = await composePythonPlan(python312ServiceType, { type: "python:3.12", framework: "django" });

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
    expect(plan.extensions["lando-service-python"]).toMatchObject({
      framework: "django",
      port: 8000,
    });
    expect(plan.environment.DJANGO_SETTINGS_MODULE).toBeUndefined();
  });

  test("framework=fastapi sets port 8000 while keeping the service alive", async () => {
    const plan = await composePythonPlan(python312ServiceType, { type: "python:3.12", framework: "fastapi" });
    expect(plan.environment.UVICORN_HOST).toBe("0.0.0.0");

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
    expect(plan.extensions["lando-service-python"]).toMatchObject({
      framework: "fastapi",
      port: 8000,
    });
  });

  test("framework=flask sets port 5000 and host defaults without exporting FLASK_APP", async () => {
    const plan = await composePythonPlan(python312ServiceType, { type: "python:3.12", framework: "flask" });

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 5000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
    expect(plan.extensions["lando-service-python"]).toMatchObject({
      framework: "flask",
      port: 5000,
    });
    expect(plan.environment.FLASK_APP).toBeUndefined();
    expect(plan.environment.FLASK_RUN_HOST).toBe("0.0.0.0");
  });

  test("derives appName from appRoot basename when no explicit appName is provided", async () => {
    const plan = await composeServicePlan({
      serviceType: python312ServiceType,
      service: decodeService({ type: "python:3.12" }),
      appRoot: "/srv/apps/anotherapp",
      serviceName: "web",
      metadata,
      featureOverrides,
    });

    expect(plan.environment.LANDO_APP_NAME).toBe("anotherapp");
    expect(plan.environment.LANDO_PROJECT).toBe("anotherapp");
  });

  test("user environment overrides framework defaults but cannot override LANDO_*", async () => {
    const plan = await composePythonPlan(python312ServiceType, {
      type: "python:3.12",
      framework: "django",
      environment: { DJANGO_SETTINGS_MODULE: "myproject.settings.dev", FOO: "bar" },
    });

    expect(plan.environment.DJANGO_SETTINGS_MODULE).toBe("myproject.settings.dev");
    expect(plan.environment.FOO).toBe("bar");
    expect(plan.environment.LANDO_PROJECT).toBe("myapp");
  });

  test("propagates user image override and custom port", async () => {
    const plan = await composePythonPlan(python312ServiceType, {
      type: "python:3.12",
      image: "registry.example.com/python:3.12-custom",
      port: 9000,
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "registry.example.com/python:3.12-custom" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 9000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.extensions["lando-service-python"]).toMatchObject({ port: 9000 });
  });

  test("rejects unsupported framework values with remediation", async () => {
    await expectRejectsToThrow(
      composePythonPlan(python312ServiceType, { type: "python:3.12", framework: "rails" }),
      /Unsupported Python framework "rails"\./,
    );

    await expectRejectsToThrow(
      composePythonPlan(python312ServiceType, { type: "python:3.12", framework: "rails" }),
      /Set framework to one of: django, fastapi, flask, none/,
    );
  });

  test("rejects unsupported Python versions with remediation", async () => {
    await expectRejectsToThrow(
      composePythonPlan(python312ServiceType, { type: "python:3.11" }),
      /Unsupported Python version "3.11"\./,
    );

    await expectRejectsToThrow(
      composePythonPlan(python312ServiceType, { type: "python:3.11" }),
      /Set type to one of: python:3.12/,
    );
  });

  test("rejects user environment that targets reserved LANDO_* keys", async () => {
    await expectRejectsToThrow(
      composePythonPlan(python312ServiceType, {
        type: "python:3.12",
        environment: { LANDO_PROJECT: "evil", FOO: "bar" },
      }),
      /reserved LANDO_\* keys.*LANDO_PROJECT/,
    );
  });
});

describe("language framework presets — no selector environment shadowing", () => {
  const FORBIDDEN_PRESET_ENV = [
    "NODE_ENV",
    "RAILS_ENV",
    "DJANGO_SETTINGS_MODULE",
    "FLASK_APP",
    "APP_ENV",
    "SYMFONY_ENV",
  ] as const;

  test("no Python or Ruby framework preset exports a framework or entrypoint selector", () => {
    for (const [runtime, presets] of [
      ["python", PYTHON_FRAMEWORK_PRESETS],
      ["ruby", RUBY_FRAMEWORK_PRESETS],
    ] as const) {
      for (const [framework, preset] of Object.entries(presets)) {
        for (const key of FORBIDDEN_PRESET_ENV) {
          expect(
            preset.env?.has(key) ?? false,
            `[${runtime}/${framework}] preset must not export ${key}`,
          ).toBe(false);
        }
      }
    }
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
