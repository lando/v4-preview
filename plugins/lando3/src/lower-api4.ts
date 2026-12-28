import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { serviceCursor } from "./claims.ts";
import { splitStringArgv } from "./compose-command.ts";
import { lowerComposeFields } from "./compose-fields.ts";
import type { Lando3Path } from "./contract.ts";
import { lowerAssignments } from "./environment.ts";
import { withoutHostIpVariable } from "./host-reachability.ts";
import { lowerApi4Certs } from "./lower-api4-certs.ts";
import { lowerApi4Image } from "./lower-api4-image.ts";
import { lowerApi4Mounts } from "./lower-api4-mounts.ts";
import { lowerHealthcheck } from "./lower-healthcheck.ts";
import { lowerL337 } from "./lower-l337.ts";
import { lowerScannerAndHome } from "./lower-runtime-intent.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  asList,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";
import { isApi4Key } from "./model.ts";
import { mapping } from "./recipe-layer-choices.ts";
import {
  droppedMoreHttpPorts,
  rejectedComposeKey,
  rewrittenServiceKey,
  unsupportedServiceKey,
} from "./service-diagnostics.ts";
import { splitAround } from "./source-text.ts";

/** Pure API-4 authoring translation; sibling lowerers own hooks and Compose overrides. */
export const lowerApi4Service = (
  service: Record<string, unknown>,
  ctx: ServiceLoweringContext,
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  cursor.take(["api"]);
  cursor.take(["type"]);
  // Local accumulators preserve authored array order without mutating the input.
  const patch: Record<string, unknown> = { type: "lando" };
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  let blocked = false;
  const drop = (relative: Lando3Path): void => {
    diagnostics.push(
      cursor.dropTree(
        relative,
        "This setting is omitted from the converted service.",
        "Review the generated service and configure the equivalent behavior manually.",
      ),
    );
  };
  const rewrite = (relative: Lando3Path): void => {
    diagnostics.push(
      rewrittenServiceKey({
        ctx,
        relative,
        message: "This setting was rewritten to Lando 4 authoring fields.",
        remediation: "Review the generated field before starting the service.",
      }),
    );
  };
  const rejectTag = (relative: Lando3Path): void => {
    cursor.acceptNoOp(relative);
    diagnostics.push(
      unsupportedServiceKey({
        ctx,
        relative,
        message: "Tagged file references cannot be converted here.",
        remediation:
          "Replace the reference with an explicit value; referenced files are never read during conversion.",
      }),
    );
  };
  const image = lowerApi4Image(service.image, { ...ctx, cursor });
  Object.assign(patch, image.patch);
  diagnostics.push(...image.diagnostics);
  blocked ||= image.blocked === true;
  for (const key of ["command", "entrypoint"]) {
    const value = service[key];
    cursor.mapTo([key]);
    if (isLegacyTagged(value) || asList(value).some(isLegacyTagged)) {
      rejectTag([key]);
      blocked = true;
    } else if (service.type === "l337" && value !== undefined) {
      const lowered = lowerComposeFields({ [key]: value }, ctx, { basePath: [] });
      Object.assign(patch, lowered.patch);
      diagnostics.push(...lowered.diagnostics);
      blocked ||= lowered.blocked === true;
    } else if (typeof value === "string" && value.length > 0 && !value.includes("\n")) {
      // Lando 3 ran a multi-line value as a mounted script, so only a single line splits.
      const { result, restore } = splitAround(value, splitStringArgv);
      patch[key] = result.map(restore);
      diagnostics.push(
        rewrittenServiceKey({
          ctx,
          relative: [key],
          message: `Split single-line ${key} into arguments as Lando 3 did, so it runs without a shell.`,
          remediation: "Keep the argument list; a Lando 4 string command runs as a shell script.",
        }),
      );
    } else if (value !== undefined) patch[key] = value;
  }
  for (const key of ["user", "hostnames", "volumes", "networks"]) {
    if (service[key] !== undefined) patch[key] = cursor.mapTo([key]);
  }
  const certs = lowerApi4Certs(cursor, ctx, service);
  Object.assign(patch, certs.patch);
  diagnostics.push(...certs.diagnostics);
  blocked ||= certs.blocked === true;
  if (service.working_dir !== undefined) {
    cursor.take(["working_dir"]);
    patch.working_dir = service.working_dir;
    rewrite(["working_dir"]);
  }
  if (service.environment !== undefined) {
    const environment = lowerAssignments(
      service.environment,
      { ctx: { ...ctx, cursor }, relative: ["environment"] },
      "environment",
    );
    diagnostics.push(...environment.diagnostics);
    patch.environment = withoutHostIpVariable(environment.entries, ctx, diagnostics);
  }
  if (service.labels !== undefined) {
    const labels = lowerAssignments(
      service.labels,
      { ctx: { ...ctx, cursor }, relative: ["labels"] },
      "labels",
    );
    diagnostics.push(...labels.diagnostics);
    patch.labels = Object.fromEntries(labels.entries.map(({ name, value }) => [name, value]));
  }
  if (service.type === "l337") {
    const rest = Object.entries(service).filter(([key]) => !isApi4Key(key));
    const lowered = lowerComposeFields(Object.fromEntries(rest), ctx, { basePath: [] });
    Object.assign(patch, lowered.patch);
    diagnostics.push(...lowered.diagnostics);
    blocked ||= lowered.blocked === true;
  }
  const mountService =
    service.type === "l337"
      ? Object.fromEntries(
          Object.entries(service).filter(([key]) => !["appMount", "appmount", "app-mount"].includes(key)),
        )
      : service;
  const mounts = lowerApi4Mounts(mountService, {
    ...ctx,
    cursor,
    ...(service.type === "l337" ? { topLevel: { excludes: [], includes: [] } } : {}),
  });
  Object.assign(patch, mounts.patch);
  diagnostics.push(...mounts.diagnostics);
  blocked ||= mounts.blocked === true;
  if (Object.hasOwn(service, "endpoints"))
    diagnostics.push(
      cursor.dropTree(
        ["endpoints"],
        "Lando 3 ignored endpoints on API-4 services.",
        "Declare Lando 4 endpoints by hand if this service needs them.",
      ),
    );
  if (hasPlainObjectPrototype(service.security)) {
    cursor.take(["security"]);
    const ca: unknown[] = [];
    for (const key of ["ca", "cas", "certificate-authority", "certificate-authorities"]) {
      const value = service.security[key];
      if (value === undefined) continue;
      cursor.mapTo(["security", key]);
      if (key !== "ca") rewrite(["security", key]);
      (Array.isArray(value) ? value : [value]).forEach((item: unknown, index) => {
        if (isLegacyTagged(item)) rejectTag(["security", key, index]);
        else ca.push(item);
      });
    }
    patch.tls = { ...mapping(patch.tls), ca: { certs: ca } };
  }
  if (hasPlainObjectPrototype(service.packages)) {
    cursor.take(["packages"]);
    for (const key of Object.keys(service.packages)) drop(["packages", key]);
  }
  const health = lowerHealthcheck(service, { ...ctx, cursor });
  Object.assign(patch, health.patch);
  diagnostics.push(...health.diagnostics);
  blocked ||= health.blocked === true;
  const endpoints: V4Wire[] = [];
  cursor.mapTo(["ports"]);
  const ports: unknown[] = [];
  for (const port of asList(service.ports)) {
    const published =
      typeof port === "string"
        ? /^(?:(?:([^:]+|\[[^\]]+\]):)?(\d*):)?(\d+)(?:\/(https?|tcp|udp))?$/.exec(port)
        : null;
    if (published !== null && (published[4] !== undefined || published[2] === "0")) {
      const [, bindAddress, hostPort, target, protocol] = published;
      // Lando 3 published every ports entry, using TCP for HTTP(S) and zero for random host ports.
      endpoints.push({
        kind: "published",
        protocol: protocol ?? "tcp",
        port: Number(target),
        publication: {
          ...(bindAddress === undefined ? {} : { bindAddress: bindAddress.replace(/^\[|\]$/g, "") }),
          ...(hostPort === undefined || hostPort === "" || Number(hostPort) === 0
            ? {}
            : { hostPort: Number(hostPort) }),
        },
      });
    } else ports.push(port);
  }
  if (endpoints.length > 0) {
    patch.endpoints = endpoints;
    rewrite(["ports"]);
  }
  if (ports.length > 0) patch.ports = ports;
  if (service.moreHttpPorts !== undefined) {
    cursor.acceptNoOp(["moreHttpPorts"]);
    diagnostics.push(droppedMoreHttpPorts({ ctx, relative: ["moreHttpPorts"] }));
  }
  const runtime = lowerScannerAndHome(service, { ...ctx, cursor });
  Object.assign(patch, runtime.patch);
  diagnostics.push(...runtime.diagnostics);
  for (const key of ["tty", "stdin_open"]) {
    if (!Object.hasOwn(service, key)) continue;
    diagnostics.push(rejectedComposeKey({ ctx, relative: [key], key }));
    blocked = true;
  }
  const result = {
    patch,
    claims: cursor.claims,
    diagnostics,
    ...(blocked ? { blocked: true as const } : {}),
  };
  return service.type === "l337" ? lowerL337(service, result, ctx) : result;
};
