import type { CatalogEntry, ConfigFileSlot } from "./catalog.ts";
import { serviceCursor } from "./claims.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  emptyPatch,
  hasPlainObjectPrototype,
  mergePatches,
} from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { serviceConfigTarget } from "./service-config-mount.ts";
import { rewrittenServiceKey, serviceDiagnostic } from "./service-diagnostics.ts";
import { type WebServer, isWebServerKey, webServerFile } from "./web-server-files.ts";

const webServerOf = (
  service: V4Wire,
  id: string,
  ctx: ServiceLoweringContext,
  inheritedFrontend: string | undefined,
): WebServer | undefined => {
  if (id === "nginx") return { id, service: ctx.serviceName };
  if (id === "apache")
    return {
      id,
      hasOwnImage: ctx.hasOwnImage === true,
      hasSsl: Boolean(service.ssl) || mapping(ctx.inherited?.tls).cert === true,
    };
  if (id !== "php") return undefined;
  return inheritedFrontend !== undefined || /^nginx(?::|$)/u.test(String(service.via))
    ? { id: "nginx", service: inheritedFrontend ?? `${ctx.serviceName}-nginx`, php: ctx.serviceName }
    : { id };
};

export const lowerCatalogConfig = (
  service: V4Wire,
  catalog: { readonly id: string; readonly entry: CatalogEntry | undefined },
  ctx: ServiceLoweringContext,
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const diagnostics: LoweringPatch["diagnostics"][number][] = [];
  const patch: Record<string, unknown> = {};
  const configFiles: { [slot in ConfigFileSlot]?: string } = {};
  const mounts: V4Wire[] = [];
  const serverFiles: LoweringPatch[] = [];
  const inheritedVia = service.via === undefined ? ctx.inherited?.via : undefined;
  const inheritedFrontend = service.via === undefined ? ctx.inheritedNginxFrontend : undefined;
  const rewrite = (relative: readonly string[], message: string) =>
    diagnostics.push(
      rewrittenServiceKey({
        ctx,
        relative,
        message,
        remediation: "Review the generated service fields before starting the app.",
      }),
    );
  cursor.take(["config"]);
  if (hasPlainObjectPrototype(service.config))
    for (const [key, value] of Object.entries(service.config)) {
      if (catalog.id === "php" && (key === "server" || key === "vhosts") && service.via === "cli") {
        diagnostics.push(
          cursor.dropTree(
            ["config", key],
            "Lando 3 ran no web server with via: cli, so nothing read this file.",
            "No action is needed.",
          ),
        );
        continue;
      }
      if (
        catalog.id === "php" &&
        (key === "server" || key === "vhosts") &&
        (inheritedVia === "fpm" || inheritedVia === "cli") &&
        inheritedFrontend === undefined
      ) {
        diagnostics.push(
          cursor.dropTree(
            ["config", key],
            `Conversion cannot determine the inherited PHP service's web frontend for ${key}.`,
            "Mount the configuration on the service that serves HTTP.",
          ),
        );
        continue;
      }
      const isInline = typeof value === "string" && value.includes("\n");
      const server = webServerOf(service, catalog.id, ctx, inheritedFrontend);
      if (server !== undefined && isWebServerKey(key) && typeof value === "string" && !isInline) {
        cursor.take(["config", key]);
        const file = webServerFile(key, value, server);
        diagnostics.push(serviceDiagnostic(file.kind, { ctx, relative: ["config", key], ...file }));
        if (file.patch !== undefined) serverFiles.push({ ...emptyPatch, patch: file.patch });
        continue;
      }
      const mounted = serviceConfigTarget(catalog, key, value);
      const slot = catalog.entry?.configKeys?.[key];
      if (typeof value === "string" && !isInline && mounted !== undefined) {
        cursor.take(["config", key]);
        mounts.push({ type: "bind", source: value, target: mounted, readOnly: true });
        rewrite(["config", key], `Mounted ${key} read-only at ${mounted}.`);
      } else if (typeof value === "string" && !isInline && slot !== undefined && slot !== "drop") {
        cursor.take(["config", key]);
        configFiles[slot] = value;
      } else {
        diagnostics.push(
          cursor.dropTree(
            ["config", key],
            isInline
              ? `Lando 3 wrote this text to a file for ${key}. Conversion does not create files.`
              : mounted !== undefined || (slot !== undefined && slot !== "drop")
                ? "Config slot requires a host path string."
                : `Config slot ${key} has no Lando 4 mapping for ${catalog.id}.`,
            "Configure the equivalent behavior by hand in the generated service if needed.",
          ),
        );
      }
    }
  if (mounts.length > 0) patch.mounts = mounts;
  if (Object.keys(configFiles).length > 0) {
    patch.configFiles = configFiles;
    const targets = ctx.serviceFacts[catalog.id]?.configTargets ?? {};
    // Lando picks another directory in an image of the app's own.
    const isElsewhere = catalog.id === "php" && ctx.hasOwnImage === true;
    const destinations = Object.entries(targets).flatMap(([slot, target]) =>
      !isElsewhere && Object.hasOwn(configFiles, slot) ? [target] : [],
    );
    rewrite(
      ["config"],
      destinations.length === 0
        ? `Rewrote config slots to the ${catalog.id} service's configFiles.`
        : `Rewrote config slots to configFiles, mounted at ${destinations.join(", ")}.`,
    );
  }
  return mergePatches({ patch, diagnostics, claims: cursor.claims }, ...serverFiles);
};
