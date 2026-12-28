import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, type ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import {
  RUBY_FEATURE_ID,
  SUPPORTED_RUBY_FRAMEWORKS,
  SUPPORTED_RUBY_VERSIONS,
  ruby33ServiceType,
  rubyServiceFeature,
} from "../src/services/ruby.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-05-18T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const APP_ROOT = "/srv/apps/myapp";
const featureOverrides = new Map([[RUBY_FEATURE_ID, rubyServiceFeature]]);

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { web: raw },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composeRubyPlan = (serviceType: ServiceType, raw: unknown, appRoot = APP_ROOT): Promise<ServicePlan> =>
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

describe("ruby ServiceType — supported versions and frameworks", () => {
  test("exposes the supported Ruby versions", () => {
    expect([...SUPPORTED_RUBY_VERSIONS]).toEqual(["3.3", "3.4", "4.0", "4.1"]);
  });

  test("exposes rails, sinatra, none as the supported frameworks", () => {
    expect([...SUPPORTED_RUBY_FRAMEWORKS]).toEqual(["rails", "sinatra", "none"]);
  });
});

describe("ruby:3.3 ServiceType", () => {
  test.each(["rails", "sinatra"] as const)(
    "omits implicit %s context when appMount is false",
    async (framework) => {
      // Given: a Ruby service that does not use app code.
      const definition = {
        type: "ruby:3.3",
        framework,
        appMount: false,
      };
      // When: the preset is resolved and composed.
      const plan = await composeRubyPlan(ruby33ServiceType, definition);
      // Then: the image supplies cwd and there is no app-relative webroot.
      expect(plan.environment.LANDO_WEBROOT).toBeUndefined();
      expect(plan.workingDirectory).toBeUndefined();
      expect(serviceAppMount(plan)).toBeUndefined();
      expect(plan.extensions["lando-service-ruby"]).not.toHaveProperty("webroot");
    },
  );
  test("plans a default Ruby 3.3 web service with framework=none defaults", async () => {
    const plan = await composeRubyPlan(ruby33ServiceType, { type: "ruby:3.3" });

    expect(plan.type).toBe("ruby:3.3");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "ruby:3.3-slim" });
    expect(String(plan.workingDirectory)).toBe("/app");

    expect(String(serviceAppMount(plan)?.source)).toBe(APP_ROOT);
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
    expect(serviceAppMount(plan)?.readOnly).toBe(false);
    expect(serviceAppMount(plan)?.excludes).toEqual([".bundle", "vendor/bundle"]);

    expect(
      plan.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([]);

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3000, protocol: "http", name: "web", primary: true },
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
      LANDO_SERVICE_TYPE: "ruby:3.3",
      LANDO_WEBROOT: "/app",
      BUNDLE_PATH: "vendor/bundle",
    });

    expect(plan.extensions["lando-service-ruby"]).toEqual({
      framework: "none",
      version: "3.3",
      port: 3000,
      webroot: "/app",
    });
  });

  test("framework=rails sets port, public context, and Rails env while keeping the service alive", async () => {
    const plan = await composeRubyPlan(ruby33ServiceType, { type: "ruby:3.3", framework: "rails" });

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(String(plan.workingDirectory)).toBe("/app");
    expect(plan.environment.RAILS_ENV).toBeUndefined();
    expect(plan.environment.RAILS_LOG_TO_STDOUT).toBe("true");
    expect(plan.environment.BINDING).toBe("0.0.0.0");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app/public");
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);

    expect(plan.extensions["lando-service-ruby"]).toEqual({
      framework: "rails",
      version: "3.3",
      port: 3000,
      webroot: "/app/public",
    });
  });

  test("Sinatra uses its conventional port without changing the process or Rails environment", async () => {
    const plan = await composeRubyPlan(ruby33ServiceType, { type: "ruby:3.3", framework: "sinatra" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 4567, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.environment.PORT).toBe("4567");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app");
    expect(plan.environment.BINDING).toBeUndefined();
    expect(plan.environment.RAILS_ENV).toBeUndefined();
    expect(plan.environment.RACK_ENV).toBeUndefined();
    expect(plan.environment.APP_ENV).toBeUndefined();
    expect(plan.environment.RAILS_LOG_TO_STDOUT).toBeUndefined();
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
    expect(plan.extensions["lando-service-ruby"]).toEqual({
      framework: "sinatra",
      version: "3.3",
      port: 4567,
      webroot: "/app",
    });
  });

  test("Sinatra preserves an authored port, webroot, command, and entrypoint", async () => {
    const plan = await composeRubyPlan(ruby33ServiceType, {
      type: "ruby:3.3",
      framework: "sinatra",
      port: 8081,
      webroot: "public",
      command: ["ruby", "app.rb", "-o", "0.0.0.0"],
      entrypoint: ["bundle", "exec"],
    });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8081, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.environment.PORT).toBe("8081");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app/public");
    expect(plan.command).toEqual(["ruby", "app.rb", "-o", "0.0.0.0"]);
    expect(plan.entrypoint).toEqual(["bundle", "exec"]);
    expect(plan.extensions["lando-service-ruby"]).toEqual({
      framework: "sinatra",
      version: "3.3",
      port: 8081,
      webroot: "/app/public",
    });
  });

  test("derives appName from appRoot basename when no explicit appName is provided", async () => {
    const plan = await composeServicePlan({
      serviceType: ruby33ServiceType,
      service: decodeService({ type: "ruby:3.3" }),
      appRoot: "/srv/apps/anotherapp",
      serviceName: "web",
      metadata,
      featureOverrides,
    });

    expect(plan.environment.LANDO_APP_NAME).toBe("anotherapp");
    expect(plan.environment.LANDO_PROJECT).toBe("anotherapp");
  });

  test.each([
    ["rails", "frontend/public", undefined, "/app/frontend/public"],
    ["rails", "./frontend/public/", { target: "/site/" }, "/site/frontend/public"],
    ["rails", "/srv/www/./public/", { target: "/site" }, "/srv/www/public"],
    ["sinatra", "frontend/public", { target: "/site" }, "/site/frontend/public"],
    ["none", "frontend/public", undefined, "/app/frontend/public"],
  ] as const)(
    "framework=%s resolves authored webroot %s with mount %j",
    async (framework, webroot, appMount, resolved) => {
      // Given: an authored webroot distinct from the framework default.
      const definition = {
        type: "ruby:3.3",
        framework,
        webroot,
        ...(appMount === undefined ? {} : { appMount }),
      };
      // When: the service is resolved and composed through its real features.
      const resolution = Effect.runSync(
        ruby33ServiceType.resolve({
          appName: "myapp",
          name: "web",
          service: decodeService(definition),
          appRoot: APP_ROOT,
          metadata,
        }),
      );
      const plan = await composeRubyPlan(ruby33ServiceType, definition);
      // Then: env and extension use the resolved path without rewriting authored config or cwd.
      expect(String(resolution.normalizedConfig.webroot)).toBe(webroot);
      expect(plan.environment.LANDO_WEBROOT).toBe(resolved);
      expect(plan.extensions["lando-service-ruby"]).toMatchObject({ webroot: resolved });
      expect(String(plan.workingDirectory)).toBe(appMount === undefined ? "/app" : "/site");
    },
  );

  test.each(["../outside", "frontend/../..", "$host", "web root", ""])(
    "rejects authored Rails webroot %s when app code is mounted",
    async (webroot) => {
      // Given: a webroot that escapes the mount or contains unsafe characters.
      const definition = { type: "ruby:3.3", framework: "rails", webroot };
      // When / Then: planning rejects the authored value rather than silently using public/.
      await expect(composeRubyPlan(ruby33ServiceType, definition)).rejects.toThrow(/Ruby webroot/);
    },
  );

  test("user environment overrides framework defaults", async () => {
    const plan = await composeRubyPlan(ruby33ServiceType, {
      type: "ruby:3.3",
      framework: "rails",
      webroot: "frontend/public",
      working_dir: "/work",
      environment: {
        RAILS_ENV: "production",
        RAILS_LOG_TO_STDOUT: "false",
        FOO: "bar",
        BINDING: "127.0.0.2",
      },
    });

    expect(plan.environment.RAILS_ENV).toBe("production");
    expect(plan.environment.RAILS_LOG_TO_STDOUT).toBe("false");
    expect(plan.environment.BINDING).toBe("127.0.0.2");
    expect(plan.environment.FOO).toBe("bar");
    expect(plan.environment.LANDO_PROJECT).toBe("myapp");
    expect(String(plan.workingDirectory)).toBe("/work");
  });

  test("propagates user image override and custom port", async () => {
    const plan = await composeRubyPlan(ruby33ServiceType, {
      type: "ruby:3.3",
      image: "registry.example.com/ruby:3.3-custom",
      port: 4000,
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "registry.example.com/ruby:3.3-custom" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 4000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.extensions["lando-service-ruby"]).toMatchObject({ port: 4000 });
  });

  test("plan uses provider-neutral ServicePlan fields", async () => {
    const plan = await composeRubyPlan(ruby33ServiceType, { type: "ruby:3.3", framework: "rails" });

    expect(plan.extensions["lando-service-ruby"]).toBeDefined();
    expect(plan.artifact?.kind).toBe("ref");
    expect(plan.endpoints[0]?.protocol).toBe("http");
    expect(plan.healthcheck).toBeUndefined();
    expect(Object.keys(plan)).not.toContain("providers");
    expect(Object.keys(plan)).not.toContain("providerInfo");
  });

  test("rejects unsupported framework values with remediation", async () => {
    await expectRejectsToThrow(
      composeRubyPlan(ruby33ServiceType, { type: "ruby:3.3", framework: "hanami" }),
      /Unsupported Ruby framework "hanami"\./,
    );

    await expectRejectsToThrow(
      composeRubyPlan(ruby33ServiceType, { type: "ruby:3.3", framework: "hanami" }),
      /Set framework to one of: rails, sinatra, none/,
    );
  });

  test("rejects unsupported Ruby versions with remediation", async () => {
    await expectRejectsToThrow(
      composeRubyPlan(ruby33ServiceType, { type: "ruby:3.2" }),
      /Unsupported Ruby version "3.2"\./,
    );

    await expectRejectsToThrow(
      composeRubyPlan(ruby33ServiceType, { type: "ruby:3.2" }),
      /Set type to one of: ruby:3.3/,
    );
  });

  test("rejects user environment that targets reserved LANDO_* keys", async () => {
    await expectRejectsToThrow(
      composeRubyPlan(ruby33ServiceType, {
        type: "ruby:3.3",
        environment: { LANDO_PROJECT: "evil", FOO: "bar" },
      }),
      /reserved LANDO_\* keys.*LANDO_PROJECT/,
    );
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
