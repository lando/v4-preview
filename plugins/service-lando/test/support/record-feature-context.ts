import { landoServiceStoreName } from "@lando/sdk/schema";
import type { ServiceFeatureContext } from "@lando/sdk/services";

export const recordFeatureContext = (
  input: Pick<ServiceFeatureContext, "serviceType" | "normalizedConfig" | "config" | "connection">,
) => {
  const calls: unknown[][] = [];
  const record =
    (method: string) =>
    (...args: unknown[]): void => {
      calls.push([method, ...args]);
    };
  const ctx: ServiceFeatureContext = {
    appName: "myapp",
    serviceName: "web",
    base: "lando",
    primary: true,
    appRoot: "/srv/apps/myapp",
    authoredMounts: [],
    ...input,
    serviceStoreName: (role) => landoServiceStoreName("myapp", "web", role),
    addEnv: record("addEnv"),
    defaultEnvFromPrimaryRouteHostname: record("defaultEnvFromPrimaryRouteHostname"),
    addMount: record("addMount"),
    setAppMount: record("setAppMount"),
    addBuildStep: record("addBuildStep"),
    addExtension: record("addExtension"),
    addStorage: record("addStorage"),
    addDependencyEnvironment: record("addDependencyEnvironment"),
    addDependency: record("addDependency"),
    addHostAlias: record("addHostAlias"),
    setHealthcheck: record("setHealthcheck"),
    setReadiness: record("setReadiness"),
    setListenerAuthority: record("setListenerAuthority"),
    setDataVersion: record("setDataVersion"),
    setCerts: record("setCerts"),
    setEntrypoint: record("setEntrypoint"),
    setCommand: record("setCommand"),
    setInit: record("setInit"),
    setArtifact: record("setArtifact"),
    setUser: record("setUser"),
    setWorkingDirectory: record("setWorkingDirectory"),
    setDocumentRoot: record("setDocumentRoot"),
  };
  return { ctx, calls };
};
