import {
  AbsolutePath,
  type AppId,
  type FileSyncPlan,
  type FileSyncPolicyReason,
  type FileSyncServicePolicy,
  type LandoAppKind,
  ServiceName,
  type ServicePlan,
  clonedServiceParent,
  plannedFileSyncSessions,
  serviceAppMount,
} from "@lando/sdk/schema";
import { recordFileSyncPolicy } from "../plugins/file-sync-policy.ts";

export const collectFileSyncEntries = (params: {
  readonly appId: ReturnType<typeof AppId.make>;
  readonly appKind?: LandoAppKind | undefined;
  readonly appRoot: string;
  readonly appName: string;
  readonly serviceName: string;
  readonly servicePlan: ServicePlan;
  readonly engineId: string;
}): ReadonlyArray<FileSyncPlan> => {
  const { appId, appRoot, appName, serviceName, servicePlan, engineId } = params;
  const app = { kind: params.appKind ?? ("user" as const), id: appId, root: AbsolutePath.make(appRoot) };
  return (
    plannedFileSyncSessions({
      name: appName,
      kind: params.appKind,
      services: { [serviceName]: servicePlan },
    }) ?? []
  ).map((entry) => ({
    engineId,
    session: {
      app,
      service: ServiceName.make(entry.service),
      mountKey: entry.mountKey,
      source: AbsolutePath.make(entry.source),
      target: { _tag: "volume" as const, name: entry.volumeName, path: entry.targetPath },
      mode: "two-way-safe" as const,
      excludes: entry.excludes,
    },
  }));
};

const generatedJobReason = (mode: FileSyncServicePolicy["mode"]): FileSyncPolicyReason => {
  switch (mode) {
    case "absent":
      return "absent-app-mount";
    case "ordinary":
      return "generated-job";
    case "accelerated":
      return "unknown";
    default:
      return mode satisfies never;
  }
};

/**
 * The app's recorded file-sync policy. A generated job (a dependency-environment or
 * `build.prepare` job) records the policy of the service it was cloned from for the app mount
 * the job actually has: the same realization keeps that service's reason, and a job that binds
 * the project directly beside an accelerated service records `generated-job`.
 */
export const plannedFileSyncPolicy = (
  input: Parameters<typeof recordFileSyncPolicy>[0] & { readonly jobs: Iterable<ServicePlan> },
) => {
  const services = { ...input.services };
  for (const job of input.jobs) {
    const parent = clonedServiceParent(job);
    const policy = parent === undefined ? undefined : input.services[parent];
    if (policy === undefined) continue;
    const mount = serviceAppMount(job);
    const mode =
      mount === undefined ? "absent" : mount.realization === "accelerated" ? "accelerated" : "ordinary";
    services[job.name] = mode === policy.mode ? policy : { mode, reason: generatedJobReason(mode) };
  }
  return recordFileSyncPolicy({ ...input, services });
};
