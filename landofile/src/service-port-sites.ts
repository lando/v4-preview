import { LandofileValidationError } from "@lando/sdk/errors";
import { expressionScopeMembers } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { servicePortRefusal } from "@lando/sdk/landofile/execution-sites";
import { ConfigLintRule, type ParsedPendingSite, type ValidationIssueSource } from "@lando/sdk/schema";

export const servicePortSiteError = (source: ValidationIssueSource, reason: "host-readiness") => {
  const { message, suggestion } = servicePortRefusal(reason);
  return new LandofileValidationError({
    file: "file" in source ? source.file : "<landofile>",
    message,
    remediation: suggestion,
    issues: [{ path: source.path, source, rule: ConfigLintRule.UnsupportedExpression, message, suggestion }],
  });
};

export const hostReadinessPortSite = (
  document: Record<string, unknown>,
  sites: readonly ParsedPendingSite[],
) => {
  const services = document.services;
  if (!isPlainRecord(services)) return undefined;
  return sites.find((site) => {
    const [section, name, field] = site.path;
    if (section !== "services" || typeof name !== "string" || field !== "readiness") return false;
    const service = services[name];
    if (!isPlainRecord(service) || !isPlainRecord(service.readiness) || service.readiness.target !== "host")
      return false;
    return expressionScopeMembers(site.template, "service").members.has("port");
  });
};
