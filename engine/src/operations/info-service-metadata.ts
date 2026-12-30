import type { InfoAppService } from "@lando/sdk/app";
import {
  type AppPlanBase,
  type ServiceCreds,
  type ServicePlan,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import { REDACTED, isPublicDefaultCredential } from "@lando/sdk/secrets";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Schema } from "effect";
import { infoLogSources } from "./info-log-sources.ts";
import { plannedServiceArtifact } from "./planned-service-artifact.ts";

export const CertsProvenance = Schema.Literals(["none", "custom"]);

// A published development default is public as a literal; every deferred
// descriptor and every other value stays redacted without touching a store.
const displayedCredential = (value: ServiceCreds["password"]): string =>
  typeof value === "string" && isPublicDefaultCredential(value) ? value : REDACTED;

const displayedCreds = (creds: ServiceCreds): InfoAppService["creds"] => ({
  user: creds.user,
  password: displayedCredential(creds.password),
  database: creds.database,
  ...(creds.rootPassword === undefined ? {} : { rootPassword: displayedCredential(creds.rootPassword) }),
});

const credsFromService = (service: ServicePlan): InfoAppService["creds"] => {
  if (service.sqlite !== undefined) return { engine: "sqlite", path: service.sqlite.path };
  if (service.connection !== undefined) return displayedCreds(service.connection.creds);
  return service.nonSqlCreds === undefined ? undefined : displayedCreds(service.nonSqlCreds);
};

export const serviceInfoMetadata = (
  plan: AppPlanBase,
  service: ServicePlan,
  capabilities: RuntimeProviderShape["capabilities"],
): Omit<InfoAppService, "status" | "health" | "readiness" | "connections" | "routes"> => {
  const logSources = infoLogSources(service, capabilities);
  const creds = credsFromService(service);
  const artifact = plannedServiceArtifact(service.artifact);
  const hostnames = Array.from(
    new Set(landoServiceNetworkAttachments(plan, service).flatMap((attachment) => attachment.aliases)),
  );
  const certsProvenance = service.extensions["@lando/core/certs"];
  const certs =
    service.certs !== undefined
      ? { state: "generated" as const }
      : Schema.is(CertsProvenance)(certsProvenance)
        ? { state: certsProvenance }
        : undefined;
  return {
    app: String(plan.id),
    service: String(service.name),
    api: 4,
    type: service.type,
    provider: String(service.provider),
    primary: service.name === plan.primaryService,
    ...(artifact === undefined ? {} : { artifact }),
    ...(service.user === undefined ? {} : { user: service.user }),
    processUser: service.processUser,
    ...(service.projectUser === undefined ? {} : { projectUser: service.projectUser }),
    ...(service.projectUserExplanation === undefined
      ? {}
      : { projectUserExplanation: service.projectUserExplanation }),
    ...(service.workingDirectory === undefined ? {} : { workingDirectory: service.workingDirectory }),
    hostnames,
    ...(certs === undefined ? {} : { certs }),
    ...(service.secretFiles === undefined || service.secretFiles.length === 0
      ? {}
      : {
          secretFiles: service.secretFiles.map(({ target, name, source }) => ({
            target,
            name,
            source: source.kind === "value" ? ("content" as const) : source.kind,
          })),
        }),
    ...(service.home === undefined ? {} : { home: service.home }),
    ...(service.listenerAuthority === undefined ? {} : { listenerAuthority: service.listenerAuthority }),
    ...(logSources.length === 0 ? {} : { logSources }),
    ...(creds === undefined ? {} : { creds }),
  };
};
