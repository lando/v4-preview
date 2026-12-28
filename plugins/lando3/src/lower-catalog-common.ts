import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import {
  CATALOG,
  type CatalogResolution,
  FIXED_PORT,
  LANDO3_CREDS_MEMBERS,
  SERVES_FILES,
  isServer,
  leavesPort,
  resolveCatalogType,
  typeId,
} from "./catalog.ts";
import { serviceCursor } from "./claims.ts";
import type { Lando3Path } from "./contract.ts";
import { lowerAssignments } from "./environment.ts";
import { withoutHostIpVariable } from "./host-reachability.ts";
import { isShellCommand, shellCommand } from "./lower-builder-options.ts";
import { lowerCatalogConfig } from "./lower-catalog-config.ts";
import { catalogVersionDiagnostics } from "./lower-catalog-version.ts";
import {
  type ListenPortResolution,
  keptPort,
  lando3ReachedPort,
  lowerPortforward,
  numericPort,
  resolveListenPort,
} from "./lower-listen-port.ts";
import { lowerScannerAndHome } from "./lower-runtime-intent.ts";
import { lowerServiceMemory } from "./lower-service-memory.ts";
import { lowerLegacySsl } from "./lower-ssl.ts";
import { lowerTomcatWebroot } from "./lower-tomcat-webroot.ts";
import { isScalar } from "./lower-tooling-prompt.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  hasOwnImage,
  hasPlainObjectPrototype,
  isAppMountDisabled,
  isInheritedServiceOverlay,
} from "./lowering-contract.ts";
import {
  droppedMoreHttpPorts,
  generatedService,
  needsReviewServiceKey,
  rewrittenMeUser,
  rewrittenServiceKey,
  unsupportedServiceKey,
} from "./service-diagnostics.ts";
import { lando3Webroot } from "./unmounted-app.ts";

export interface CatalogCommonResult extends LoweringPatch {
  readonly resolution: CatalogResolution;
  readonly listenPort: ListenPortResolution | undefined;
  readonly unlistedVersion: boolean;
}

export const lowerCatalogCommon = (
  service: Record<string, unknown>,
  ctx: ServiceLoweringContext,
): CatalogCommonResult => {
  const cursor = serviceCursor(service, ctx);
  const claimedContext = { ...ctx, cursor };
  cursor.take(["type"]);
  const overlay = isInheritedServiceOverlay(service, ctx);
  const inheritedType = overlay && typeof ctx.inherited?.type === "string" ? ctx.inherited.type : undefined;
  const resolution = resolveCatalogType(
    typeof service.type === "string" ? service.type : (inheritedType ?? ""),
    ctx.serviceFacts,
    inheritedType === undefined ? "legacy" : "established",
    hasOwnImage(service) || (ctx.inherited !== undefined && hasOwnImage(ctx.inherited, "established")),
  );
  const patch: Record<string, unknown> = {};
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  let blocked = false;
  const drop = (
    relative: Lando3Path,
    message: string,
    remediation = "Configure the equivalent behavior by hand in the generated service if needed.",
  ): void => {
    diagnostics.push(cursor.dropTree(relative, message, remediation));
  };
  const rewrite = (relative: Lando3Path, message: string): void => {
    diagnostics.push(
      rewrittenServiceKey({
        ctx,
        relative,
        message,
        remediation: "Review the generated service fields before starting the app.",
      }),
    );
  };

  const facts = Object.hasOwn(ctx.serviceFacts, resolution.id) ? ctx.serviceFacts[resolution.id] : undefined;
  const unlistedVersion =
    inheritedType !== undefined &&
    resolution._tag === "resolved" &&
    resolution.version !== undefined &&
    facts?.versions.includes(resolution.version) === false;
  switch (resolution._tag) {
    case "resolved":
      if (service.type !== undefined) patch.type = resolution.v4Type;
      if (!overlay && resolution.renamedFrom === "mailhog") {
        // MailHog caught the mail of no service unless hogfrom named it. Mailpit catches every PHP service's.
        if (
          [service.hogfrom, service.mailFrom, service.sendFrom, ctx.inherited?.mailFrom].every(
            (senders) => senders === undefined,
          )
        )
          patch.mailFrom = false;
        diagnostics.push(
          needsReviewServiceKey({
            ctx,
            relative: ["type"],
            message: "Lando 4 replaces MailHog with Mailpit. Both catch mail on SMTP port 1025.",
            remediation:
              "Switch scripts that call the MailHog API to Mailpit's API. Replace any MH_* settings with their Mailpit equivalents.",
          }),
        );
      } else if (!overlay && resolution.renamedFrom !== undefined) {
        rewrite(["type"], `Renamed ${resolution.renamedFrom} to ${resolution.id}.`);
      }
      diagnostics.push(...catalogVersionDiagnostics(resolution, ctx));
      if (unlistedVersion)
        diagnostics.push(
          needsReviewServiceKey({
            ctx,
            relative: [],
            message: `The established ${inheritedType} service version is not in the conversion catalog. Kept the inherited type and converted the settings that do not require its version.`,
            remediation: "Review this overlay against the established service before starting the app.",
          }),
        );
      break;
    case "unknown-type":
      if (!overlay) {
        blocked = true;
        diagnostics.push(
          unsupportedServiceKey({
            ctx,
            relative: ["type"],
            message: `Service type ${resolution.id} is not in the Lando 4 catalog.`,
            remediation: "Choose a supported service type or provide an explicit overrides.image.",
          }),
        );
      }
      break;
    default:
      return resolution satisfies never;
  }
  const entry = Object.hasOwn(CATALOG, resolution.id) ? CATALOG[resolution.id] : undefined;
  const reached =
    entry?.isServer === true
      ? lando3ReachedPort(service, {
          routed: ctx.routedPorts ?? new Set(),
          catalogPort: facts?.listener?.port,
          isUsedByOthers: ctx.isUsedByOthers === true,
          established: ctx.inherited,
        })
      : undefined;
  const listenPort = resolveListenPort(service, facts, { ctx, reached });
  // A file already converted holds the port, or leaves it to the service type.
  const defaultPort =
    reached?.isUsed === true &&
    listenPort === undefined &&
    !Object.hasOwn(service, "port") &&
    ctx.inherited?.port === undefined &&
    !(ctx.isReachedBelow === true && isServer(ctx.inherited?.type)) &&
    reached.port !== facts?.listener?.port
      ? reached.port
      : undefined;
  const { port: _port, ...inherited } = ctx.inherited ?? {};
  const heldListener = ctx.serviceFacts[typeId(inherited.type)]?.listener?.port;
  const portforward = lowerPortforward(
    service,
    {
      authored: listenPort,
      catalogPort: unlistedVersion ? undefined : (defaultPort ?? facts?.listener?.port),
    },
    leavesPort(ctx.inherited ?? {}, resolution.id, heldListener)
      ? { ...claimedContext, inherited }
      : claimedContext,
  );
  Object.assign(patch, portforward.patch);
  diagnostics.push(...portforward.diagnostics);

  const ssl = lowerLegacySsl(service, claimedContext, resolution.id);
  Object.assign(patch, ssl.patch);
  diagnostics.push(...ssl.diagnostics);

  if (service.environment !== undefined) {
    const environment = lowerAssignments(
      service.environment,
      { ctx: claimedContext, relative: ["environment"] },
      "environment",
    );
    diagnostics.push(...environment.diagnostics);
    patch.environment = withoutHostIpVariable(environment.entries, ctx, diagnostics);
  }

  if (service.user !== undefined) patch.user = cursor.mapTo(["user"]);
  if (service.command !== undefined && isShellCommand(resolution.id))
    patch.command = shellCommand(resolution.id, cursor.mapTo(["command"]));
  if (service.creds !== undefined) {
    const creds = service.creds;
    if (hasPlainObjectPrototype(creds)) {
      const lowered: Record<string, string> = {};
      if (Object.keys(creds).length === 0) cursor.acceptNoOp(["creds"]);
      const legacyMembers = Object.hasOwn(LANDO3_CREDS_MEMBERS, resolution.id)
        ? LANDO3_CREDS_MEMBERS[resolution.id]
        : undefined;
      for (const [key, value] of Object.entries(creds)) {
        const isEmpty = value === undefined || value === null || value === "";
        if (isEmpty && key === "password" && legacyMembers?.includes(key)) {
          cursor.take(["creds", key]);
          // The images Lando 4 runs create no user without one.
          lowered[key] = DEFAULT_PASSWORD;
          diagnostics.push(
            needsReviewServiceKey({
              ctx,
              relative: ["creds", key],
              message: `This login had no password in Lando 3. Lando 4's databases always have one, so ${ctx.serviceName} gets ${DEFAULT_PASSWORD}.`,
              remediation: `Add it to the app's connection to ${ctx.serviceName}. To use another one, change services.${ctx.serviceName}.creds.password.`,
            }),
          );
          continue;
        }
        if (value === undefined || value === null) {
          cursor.acceptNoOp(["creds", key]);
          continue;
        }
        if (!legacyMembers?.includes(key)) {
          drop(
            ["creds", key],
            `Lando 3 ignored creds.${key} on ${resolution.id}.`,
            "Configure the intended credentials by hand on an appropriate Lando 4 service.",
          );
          continue;
        }
        if (!isScalar(value)) {
          diagnostics.push(
            cursor.rejectTree(
              ["creds", key],
              `Credential member ${key} must be literal text and cannot be converted.`,
              "Author this credential as literal text in the generated service.",
            ),
          );
          continue;
        }
        lowered[key] = String(value);
        cursor.take(["creds", key]);
      }
      if (Object.keys(lowered).length > 0) patch.creds = lowered;
    } else {
      cursor.acceptNoOp(["creds"]);
      diagnostics.push(
        unsupportedServiceKey({
          ctx,
          relative: ["creds"],
          message: "Legacy credentials must be a mapping to convert.",
          remediation: "Author credentials under creds: as literal text in the generated service.",
        }),
      );
    }
  }
  if (typeof service.meUser === "string") {
    cursor.take(["meUser"]);
    patch.user = service.meUser;
    diagnostics.push(rewrittenMeUser({ ctx }));
  }
  const appMountDisabled = isAppMountDisabled(service);
  if (resolution.id === "tomcat") {
    const webroot = lowerTomcatWebroot(service, claimedContext);
    Object.assign(patch, webroot.patch);
    diagnostics.push(...webroot.diagnostics);
  } else if (service.webroot !== undefined && ["compose", "lando"].includes(resolution.id))
    drop(
      ["webroot"],
      `Lando 3 ignored webroot on a ${resolution.id} service, and Lando 4 takes it on services that serve files.`,
      "Remove webroot. Set the folder in the server's own configuration.",
    );
  else if (service.webroot !== undefined && !SERVES_FILES.has(resolution.id))
    drop(
      ["webroot"],
      `Lando 3 only told ${ctx.serviceName} this folder as LANDO_WEBROOT. Lando 4 takes webroot on services that serve files.`,
      `If something in ${ctx.serviceName} reads LANDO_WEBROOT, set it under services.${ctx.serviceName}.environment.`,
    );
  else if (service.webroot !== undefined) patch.webroot = lando3Webroot(cursor.mapTo(["webroot"]));
  const port = numericPort(service.port);
  if (port !== undefined && FIXED_PORT.has(resolution.id)) {
    // The variable of the server itself does move it.
    const isMoved = listenPort?.kind === "literal" && listenPort.port === port;
    if (port !== facts?.listener?.port && !isMoved)
      drop(
        ["port"],
        `Lando 3 left ${resolution.id} on port ${facts?.listener?.port} whatever this said. Lando 4 would move it.`,
        `To move the server on purpose, set services.${ctx.serviceName}.port, and the port in the app's connection settings.`,
      );
  } else if (port !== undefined) patch.port = port;
  else if (defaultPort !== undefined) {
    patch.port = defaultPort;
    diagnostics.push(
      generatedService({
        ctx,
        relative: ["type"],
        ...keptPort(ctx.serviceName, defaultPort, facts?.listener?.variable),
      }),
    );
  } else if (Object.hasOwn(service, "port"))
    drop(["port"], "This value is not a TCP port number; Lando 3 never ran a server there.");
  cursor.take(["port"]);

  if (service.app_mount === true) cursor.take(["app_mount"]);
  if (appMountDisabled) {
    cursor.take(["app_mount"]);
    patch.appMount = false;
    rewrite(["app_mount"], "Rewrote disabled app_mount as appMount: false.");
  } else if (["cached", "delegated", "consistent"].includes(String(service.app_mount))) {
    drop(["app_mount"], "Mount consistency hints have no Lando 4 appMount setting.");
  }

  const config = lowerCatalogConfig(service, { id: resolution.id, entry }, claimedContext);
  Object.assign(patch, config.patch);
  diagnostics.push(...config.diagnostics);

  if (Object.hasOwn(service, "moreHttpPorts")) {
    cursor.acceptNoOp(["moreHttpPorts"]);
    diagnostics.push(droppedMoreHttpPorts({ ctx, relative: ["moreHttpPorts"] }));
  }
  const memory = lowerServiceMemory(service, { id: resolution.id, patch }, claimedContext);
  Object.assign(patch, memory.patch);
  diagnostics.push(...memory.diagnostics);
  blocked ||= memory.blocked === true;
  const runtime = lowerScannerAndHome(service, claimedContext);
  Object.assign(patch, runtime.patch);
  diagnostics.push(...runtime.diagnostics);
  return {
    ...config,
    patch,
    claims: cursor.claims,
    diagnostics,
    resolution,
    unlistedVersion,
    listenPort,
    ...(blocked ? { blocked: true as const } : {}),
  };
};
