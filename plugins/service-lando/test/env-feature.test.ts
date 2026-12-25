import { describe, expect, test } from "bun:test";
import { landoServiceStoreName } from "@lando/sdk/schema";
import type { ServiceFeatureContext } from "@lando/sdk/services";
import { Effect } from "effect";

import { landoEnvFeature } from "../src/features/env.ts";

const featureContext = (config: Readonly<Record<string, unknown>> = {}) => {
  const env: Record<string, import("@lando/sdk/schema").EnvironmentValue> = {};
  const ctx: ServiceFeatureContext = {
    serviceName: "web",
    serviceType: "php",
    base: "lando",
    primary: true,
    appName: "myapp",
    appRoot: "/srv/apps/myapp",
    normalizedConfig: {},
    authoredMounts: [],
    config,
    serviceStoreName: (role) => landoServiceStoreName("myapp", "web", role),
    addEnv(name, value) {
      env[name] = value;
    },
    defaultEnvFromPrimaryRouteHostname() {},
    addMount() {},
    setAppMount() {},
    addBuildStep() {},
    addExtension() {},
    addStorage() {},
    addDependencyEnvironment() {},
    addDependency() {},
    addHostAlias() {},
    setHealthcheck() {},
    setReadiness() {},
    setListenerAuthority() {},
    setDataVersion() {},
    setCerts() {},
    setEntrypoint() {},
    setCommand() {},
    setInit() {},
    setArtifact() {},
    setUser() {},
    setWorkingDirectory() {},
    setDocumentRoot() {},
  };

  return { ctx, env };
};

describe("landoEnvFeature", () => {
  test("omits optional app path and webroot env when feature config is empty", async () => {
    const { ctx, env } = featureContext();

    await Effect.runPromise(landoEnvFeature.apply(ctx));

    expect(env.LANDO_APP_ROOT).toBeUndefined();
    expect(env.LANDO_PROJECT_MOUNT).toBeUndefined();
    expect(env.LANDO_WEBROOT).toBeUndefined();
  });

  test("emits webroot env without owning app paths", async () => {
    const { ctx, env } = featureContext({
      webroot: "/app/web",
    });

    await Effect.runPromise(landoEnvFeature.apply(ctx));

    expect(env.LANDO_APP_ROOT).toBeUndefined();
    expect(env.LANDO_PROJECT_MOUNT).toBeUndefined();
    expect(env.LANDO_WEBROOT).toBe("/app/web");
  });
});
