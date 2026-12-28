import { isLegacyTagged, isPlainRecord, mergeLandofiles, mergeValues } from "@lando/sdk/landofile";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateExpectation,
  ConfigTranslateSourceId,
  LandofileLayer,
} from "@lando/sdk/schema";
import { LandofileAuthoringFragment, ServiceConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { lowerBuildHooks } from "./build-hooks.ts";
import { ClaimCursor } from "./claims.ts";
import { lowerComposeFields } from "./compose-fields.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { dedupeDiagnostics } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import { lowerApi4Service } from "./lower-api4.ts";
import { lowerCatalogAppMountMasks } from "./lower-catalog-app-mount-masks.ts";
import { lowerCatalogService } from "./lower-catalog-service.ts";
import { lowerEvents } from "./lower-events.ts";
import { accountPrimary, legacyPrimaryClaims, lowerPrimary } from "./lower-primary.ts";
import { bindPortlessRouteDefaults, lowerProxy, routesByConvertedName } from "./lower-proxy.ts";
import { lowerRawService } from "./lower-raw-service.ts";
import { withHomeIntent } from "./lower-runtime-intent.ts";
import { lowerTooling } from "./lower-tooling.ts";
import { lowerTopLevel } from "./lower-top-level.ts";
import {
  type FrontendMounts,
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  hasPlainObjectPrototype,
  mergePatches,
} from "./lowering-contract.ts";
import { type DocumentLoweringContext, makeReport } from "./lowering-report.ts";
import { decodeLando3Landofile } from "./model.ts";
import { slugifyAppName } from "./naming.ts";
import type { RecipePrefixFacts } from "./recipe-prefix-facts.ts";
import { replacesImage } from "./service-config-mount.ts";
import { unsupportedServiceKey } from "./service-diagnostics.ts";

export interface LoweredServicePrefix {
  readonly targetLayer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: V4Wire;
}
export interface LoweredServices {
  readonly prefixes: ReadonlyArray<LoweredServicePrefix>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly expectations: ReadonlyArray<ConfigTranslateExpectation>;
  readonly convertedServices: ReadonlyMap<string, V4Wire>;
}

const decodeServiceKey = Schema.decodeUnknownResult(LandofileAuthoringFragment);

const lowerService = (service: Record<string, unknown>, ctx: ServiceLoweringContext): LoweringPatch => {
  const overrides = lowerComposeFields(service.overrides ?? {}, ctx, { basePath: ["overrides"] });
  ctx.cursor?.take(["api"]);
  const raw = service.api !== 4 && (service.type === "lando" || service.type === "compose");
  const nested = raw
    ? lowerComposeFields(service.services ?? {}, ctx, { basePath: ["services"] })
    : { patch: {}, diagnostics: [] };
  const hooks = lowerBuildHooks(
    service,
    ctx,
    typeof service.meUser === "string" ? { meUser: service.meUser } : {},
  );
  if (service.api === 4) return mergePatches(lowerApi4Service(service, ctx), hooks, overrides);
  if (raw) {
    return mergePatches(lowerRawService(service, ctx, nested), overrides, hooks);
  }
  return lowerCatalogService(service, ctx, [hooks, overrides]);
};

export const lowerServiceViews = (
  folded: ReadonlyArray<LegacyPrefixView>,
  serviceFacts: Lando3TranslatorPorts["serviceFacts"],
  factsAt: (layer: LandofileLayer) => RecipePrefixFacts | undefined = () => undefined,
): LoweredServices => {
  const prefixes: LoweredServicePrefix[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const expectations = new Map<string, ConfigTranslateExpectation>();
  let convertedServices: ReadonlyMap<string, V4Wire> = new Map();
  const finalView = folded.at(-1);
  // Views accumulate, and a later file can add the task an event brackets or the service a route names,
  // so only the last view decides.
  let unmatched: ConfigTranslateDiagnostic[] = [];
  const complete = mergedToPlain(finalView?.merged);
  const finalServices =
    hasPlainObjectPrototype(complete) && hasPlainObjectPrototype(complete.services) ? complete.services : {};
  for (const view of folded) {
    const doc = mergedToPlain(view.merged);
    const fallbackSourceId = view.sourceIds.at(-1);
    if (!hasPlainObjectPrototype(doc) || fallbackSourceId === undefined) continue;
    const provenance: DocumentLoweringContext = {
      fallbackSourceId,
      occurrenceAt: (relative) => occurrencesAt(view.merged, relative).at(-1),
    };
    const top = lowerTopLevel(doc, provenance);
    diagnostics.push(...top.diagnostics);
    let topLevel = top.fragment;
    const report = makeReport(provenance, diagnostics);
    const tooling = lowerTooling(doc.tooling, report);
    const proxy = lowerProxy(doc.proxy, report);
    const authored = hasPlainObjectPrototype(doc.services) ? doc.services : {};
    const inherited = factsAt(view.targetLayer);
    const primaryClaims = legacyPrimaryClaims(authored);
    unmatched = [];
    const reportUnmatched = makeReport(provenance, unmatched);
    const events = lowerEvents(
      doc.events,
      {
        services: authored,
        primary: primaryClaims[0] ?? (inherited?.hasRecipe === false ? inherited.primary : undefined),
        recipeServices: inherited?.hasRecipe === true ? [...inherited.services.keys()] : [],
        tasks: tooling.tasks,
        inheritedTools: inherited?.tools ?? new Set(),
      },
      report,
      reportUnmatched,
    );
    const unknownKeys = decodeLando3Landofile(doc).unknownKeys;
    const appSlug = slugifyAppName(typeof doc.name === "string" ? doc.name : "app");
    const services = new Map<string, V4Wire>();
    const frontendMounts: FrontendMounts[] = [];
    for (const [serviceName, service] of Object.entries(authored)) {
      if (service === false || service === null || service === undefined) continue;
      const inheritedService = inherited?.establishedServices.has(serviceName)
        ? inherited.services.get(serviceName)
        : undefined;
      const frontends =
        inheritedService?.via === "fpm" ? inherited?.nginxFrontends.get(serviceName) : undefined;
      const frontend = frontends?.length === 1 ? frontends[0] : undefined;
      const location: ServiceLoweringContext = {
        serviceFacts,
        serviceName,
        ...(inheritedService === undefined ? {} : { inherited: inheritedService }),
        ...(frontend === undefined ? {} : { inheritedNginxFrontend: frontend }),
        hasOwnImage: replacesImage(finalServices[serviceName], inheritedService),
        appSlug,
        keyPath: ["services", serviceName],
        fallbackSourceId,
        occurrenceAt: (relative) => occurrencesAt(view.merged, ["services", serviceName, ...relative]).at(-1),
        topLevel: {
          excludes: top.appMountExcludes,
          includes: top.appMountIncludes,
          includeLocations: top.appMountIncludeLocations ?? [],
        },
      };
      const cursor = new ClaimCursor(service, location);
      const ctx: ServiceLoweringContext = { ...location, cursor };
      const key = decodeServiceKey({ services: { [serviceName]: {} } });
      if (Result.isFailure(key)) {
        diagnostics.push(
          unsupportedServiceKey({
            ctx,
            relative: [],
            message: key.failure.message,
            remediation: "Rename the service and update references to it before converting.",
          }),
        );
        continue;
      }
      if (!hasPlainObjectPrototype(service) || isLegacyTagged(service)) {
        diagnostics.push(
          unsupportedServiceKey({
            ctx,
            relative: [],
            message: "Service must be an explicit mapping to convert.",
            remediation: "Inline the service mapping; tagged references are not read.",
          }),
        );
        continue;
      }
      if (service.api === 4) accountPrimary(cursor, diagnostics);
      const lowered = withHomeIntent(lowerService(service, ctx), service, ctx);
      diagnostics.push(...lowered.diagnostics);
      const unknownRoots = unknownKeys.flatMap(([section, name, ...rest]) =>
        section === "services" && name === serviceName ? [rest] : [],
      );
      diagnostics.push(...cursor.residuals(lowered.diagnostics, unknownRoots));
      expectations.delete(serviceName);
      for (const expectation of lowered.expectations ?? []) expectations.set(serviceName, expectation);
      if (lowered.blocked === true) continue;
      const patch =
        service.api === 4 ? lowered.patch : lowerCatalogAppMountMasks(lowered.patch, top, serviceFacts);
      services.set(serviceName, patch);
      frontendMounts.push(...(lowered.frontendMounts ?? []));
      topLevel = mergeLandofiles([topLevel, lowered.topLevel ?? {}]);
      for (const [name, companion] of Object.entries(lowered.companions ?? {})) {
        if (Object.hasOwn(authored, name)) {
          diagnostics.push(
            unsupportedServiceKey({
              ctx,
              relative: [],
              message: `Generated companion ${name} collides with an authored service.`,
              remediation: `Rename the authored ${name} service or configure the companion manually.`,
            }),
          );
        } else {
          const merged = mergeValues(ServiceConfig, services.get(name) ?? {}, companion);
          if (isPlainRecord(merged)) services.set(name, merged);
        }
      }
    }
    for (const { service, mounts } of frontendMounts) {
      const patch = services.get(service) ?? {};
      services.set(service, {
        ...patch,
        mounts: [...(Array.isArray(patch.mounts) ? patch.mounts : []), ...mounts],
      });
    }
    if (view === finalView && serviceFacts.php?.phpExtensions !== undefined)
      convertedServices = new Map(services);
    const converted = [...(inherited?.services ?? []), ...services];
    const lowered = routesByConvertedName(proxy.routes, converted, report);
    const routes = bindPortlessRouteDefaults(lowered, services, report, {
      serviceFacts,
      external: inherited?.services ?? new Map(),
    });
    const primary = lowerPrimary(primaryClaims, services, report);
    for (const [name, list] of routes) {
      const service = services.get(name);
      // A recipe may supply the service, so a routed name need not be authored here.
      if (service !== undefined || inherited?.services.has(name) === true)
        services.set(name, { ...service, routes: list });
      // An authored service that could not convert already has its own diagnostic.
      else if (!Object.hasOwn(authored, name) || authored[name] === false || authored[name] == null)
        reportUnmatched(
          "dropped",
          ["proxy", name],
          `proxy.${name} names a service this app does not define, so its routes lead nowhere.`,
          "If the app needs these routes, add them to the routes of the service that serves them.",
        );
    }
    prefixes.push({
      targetLayer: view.targetLayer,
      sourceIds: view.sourceIds,
      fragment: {
        ...(services.size === 0 ? {} : { services: Object.fromEntries(services) }),
        ...(Object.keys(tooling.tooling).length === 0 ? {} : { tooling: tooling.tooling }),
        ...(Object.keys(events).length === 0 ? {} : { events }),
        ...proxy.fragment,
        ...topLevel,
        ...(primary === undefined ? {} : { primary }),
      },
    });
  }
  return {
    prefixes,
    diagnostics: dedupeDiagnostics([...diagnostics, ...unmatched]),
    expectations: [...expectations.values()],
    convertedServices,
  };
};
