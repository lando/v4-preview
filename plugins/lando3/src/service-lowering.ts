import {
  isLegacyTagged,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
  mergeValues,
  reset,
} from "@lando/sdk/landofile";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateExpectation,
  ConfigTranslateSourceId,
  LandofileLayer,
} from "@lando/sdk/schema";
import { LandofileAuthoringFragment, ServiceConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { lowerBuildHooks } from "./build-hooks.ts";
import { resolveCatalogType } from "./catalog.ts";
import { ClaimCursor, claimReporter } from "./claims.ts";
import { lowerComposeFields } from "./compose-fields.ts";
import { isAppserverComposerTask } from "./composer-version.ts";
import { withoutServices } from "./conditional-settings.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { dedupeDiagnostics, recipeSetting } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { withoutUnsetSections } from "./empty-sections.ts";
import { followUrl, moveToFrontend, movedDefaultRoute, routesToFrontend } from "./frontend-move.ts";
import {
  LANDO3_RECIPE_SERVICES,
  commandServices,
  mailpitSenders,
  withLando3Defaults,
} from "./lando3-defaults.ts";
import { equal } from "./layer-delta-values.ts";
import { mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import { lowerApi4Service } from "./lower-api4.ts";
import { lowerCatalogAppMountMasks } from "./lower-catalog-app-mount-masks.ts";
import { lowerCatalogService } from "./lower-catalog-service.ts";
import { type EventLoweringInput, defaultEventService, lowerEvents } from "./lower-events.ts";
import { isUsedByOthers } from "./lower-listen-port.ts";
import { accountPrimary, legacyPrimaryClaims, lowerPrimary } from "./lower-primary.ts";
import {
  bindPortlessRouteDefaults,
  declareHttpListeners,
  lowerProxy,
  routedPorts,
  unroutablePort,
} from "./lower-proxy.ts";
import { lowerRawService } from "./lower-raw-service.ts";
import { withHomeIntent } from "./lower-runtime-intent.ts";
import { lowerTooling } from "./lower-tooling.ts";
import { lowerTopLevel } from "./lower-top-level.ts";
import {
  type FrontendMounts,
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  asList,
  definesService,
  hasPlainObjectPrototype,
  mapping,
  mergePatches,
} from "./lowering-contract.ts";
import { type DocumentLoweringContext, isLando3Default, makeReport } from "./lowering-report.ts";
import { decodeLando3Landofile } from "./model.ts";
import { slugifyAppName } from "./naming.ts";
import {
  companionOverrides,
  nginxCompanions,
  renameEvents,
  renameRoutes,
  renameServiceReferences,
  renameTasks,
  renamedAppserver,
  reportCompanions,
  withoutFrontendVia,
} from "./nginx-companion.ts";
import { withStartedBackend, withoutApacheSettings } from "./recipe-conflicts.ts";
import type { RecipePrefixFacts } from "./recipe-prefix-facts.ts";
import { droppedServiceKey, needsReviewServiceKey, unsupportedServiceKey } from "./service-diagnostics.ts";
import { keepsAppInContainer, unmountedWebroot } from "./unmounted-app.ts";

export interface LoweredServicePrefix {
  readonly targetLayer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: V4Wire;
  /** The Lando 3 names of services that Lando 4 calls something else. */
  readonly legacyNames: ReadonlyMap<string, readonly string[]>;
}
export interface LoweredServices {
  readonly prefixes: ReadonlyArray<LoweredServicePrefix>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly expectations: ReadonlyArray<ConfigTranslateExpectation>;
}

const decodeServiceKey = Schema.decodeUnknownResult(LandofileAuthoringFragment);

/**
 * Fields of the inherited task that contradict the converted one. Lando 3 had a single `cmd`, so an
 * authored command replaces the inherited one in either Lando 4 spelling and its declared input.
 */
const replacedTaskFields = (task: V4Wire, inherited: ReadonlySet<string>): V4Wire => {
  const replaced = [
    ...(task.cmd === undefined ? [] : ["cmds"]),
    ...(task.cmds === undefined ? [] : ["cmd"]),
    ...(task.wrapper === true ? ["flags", "args"] : []),
    ...(["cmd", "cmds", "flags", "args"].some((key) => task[key] !== undefined) ? ["wrapper"] : []),
  ];
  return Object.fromEntries(
    replaced.filter((key) => inherited.has(key) && task[key] === undefined).map((key) => [key, reset()]),
  );
};

const mergeService = (service: V4Wire | undefined, patch: V4Wire): V4Wire => {
  const merged = mergeValues(ServiceConfig, service ?? {}, patch);
  return isPlainRecord(merged) ? merged : patch;
};

/** What a file already converted set up for a type or command that this file replaces. */
const staleSettings = (
  established: V4Wire,
  patch: V4Wire,
  ctx: ServiceLoweringContext,
): readonly ConfigTranslateDiagnostic[] => {
  const portOf = (type: unknown) => {
    const resolved = typeof type === "string" ? resolveCatalogType(type, ctx.serviceFacts) : undefined;
    return resolved?._tag === "resolved" ? ctx.serviceFacts[resolved.id]?.listener?.port : undefined;
  };
  const [before, after] = [portOf(established.type), portOf(patch.type)];
  const { prepare } = mapping(established.build);
  const publishes =
    Array.isArray(established.ports) &&
    established.ports.some((port: unknown) =>
      typeof port === "string" ? port.split("/")[0]?.endsWith(`:${before}`) : mapping(port).target === before,
    );
  return [
    ...(patch.appMount === false &&
    established.appMount !== false &&
    Array.isArray(prepare) &&
    prepare.length > 0 &&
    keepsAppInContainer({ app_mount: false }, established, asList(patch.volumes))
      ? [
          needsReviewServiceKey({
            ctx,
            relative: ["app_mount"],
            message: `An earlier file runs build.prepare steps for ${ctx.serviceName}. Without the app mounted, what they write to /app is lost.`,
            remediation: `Move them to services.${ctx.serviceName}.build.app, which runs in the service's own container.`,
          }),
        ]
      : []),
    ...(before !== undefined &&
    after !== undefined &&
    before !== after &&
    publishes &&
    patch.ports === undefined
      ? [
          needsReviewServiceKey({
            ctx,
            relative: ["type"],
            message: `An earlier file publishes port ${before} of ${ctx.serviceName}, but ${String(patch.type)} listens on ${after}.`,
            remediation: `Set the container port under services.${ctx.serviceName}.ports to ${after}.`,
          }),
        ]
      : []),
    ...(patch.command !== undefined &&
    patch.build === undefined &&
    established.build === undefined &&
    Array.isArray(established.command) &&
    established.command.includes(":node-install-run")
      ? [
          needsReviewServiceKey({
            ctx,
            relative: ["command"],
            message:
              "This replaces the command that also installs the app's packages, so nothing runs npm install.",
            remediation: `If the app needs it, add npm install under services.${ctx.serviceName}.build.prepare.`,
          }),
        ]
      : []),
  ];
};

/** In Compose, `image` beside `build` only names the result. Lando 4 takes one or the other. */
const withoutBuiltImageName = (lowered: LoweringPatch, ctx: ServiceLoweringContext): LoweringPatch => {
  const { image, ...patch } = lowered.patch;
  const isBuilt = [patch.build, ctx.inherited?.build].some((build) => definesService({ build }));
  if (typeof image !== "string" || !isBuilt) return lowered;
  const relative = [
    ["overrides", "image"],
    ["services", "image"],
  ].find((path) => ctx.occurrenceAt(path) !== undefined) ?? ["image"];
  return {
    ...lowered,
    patch,
    diagnostics: [
      ...lowered.diagnostics,
      droppedServiceKey({
        ctx,
        relative,
        message: `Beside build, this only named the image Lando 3 built. Lando 4 names it itself, so ${image} is not used.`,
        remediation: "To run that image instead of building one, set image and remove build.",
      }),
    ],
  };
};

const lowerService = (service: Record<string, unknown>, ctx: ServiceLoweringContext): LoweringPatch => {
  const overrides = lowerComposeFields(service.overrides ?? {}, ctx, { basePath: ["overrides"] });
  ctx.cursor?.take(["api"]);
  const raw = service.api !== 4 && (service.type === "lando" || service.type === "compose");
  const nested = raw
    ? lowerComposeFields(service.services ?? {}, ctx, { basePath: ["services"] })
    : { patch: {}, diagnostics: [] };
  const hooks = lowerBuildHooks(service, ctx, {
    ...(typeof service.meUser === "string" ? { meUser: service.meUser } : {}),
    inContainer: keepsAppInContainer(
      service,
      ctx.inherited,
      [overrides.patch.volumes, nested.patch.volumes].flat(),
    ),
  });
  if (service.api === 4) return mergePatches(lowerApi4Service(service, ctx), hooks, overrides);
  if (raw) {
    return mergePatches(lowerRawService(service, ctx, { nested, overrides }), hooks);
  }
  return lowerCatalogService(service, ctx, { hooks, overrides });
};

export const lowerServiceViews = (
  folded: ReadonlyArray<LegacyPrefixView>,
  serviceFacts: Lando3TranslatorPorts["serviceFacts"],
  /** What the recipe and the established files define at each layer. */
  facts: ReadonlyMap<LandofileLayer, RecipePrefixFacts> = new Map(),
): LoweredServices => {
  const prefixes: LoweredServicePrefix[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const expectations = new Map<string, ConfigTranslateExpectation>();
  const defaultNotes = new Set<string>();
  const inboxes = new Map<string, NonNullable<ReturnType<typeof mailpitSenders>>>();
  // A later file can add the task an event brackets, so the last view decides.
  let unbracketed: ConfigTranslateDiagnostic[] = [];
  // Lando 3 put the recipe under every file, so a file below the one that names it can change it too.
  const recipeAt = ({ targetLayer }: LegacyPrefixView) =>
    [...facts]
      .sort(([left], [right]) => landofileLayerRank(left) - landofileLayerRank(right))
      .find(
        ([layer, { hasRecipe }]) => hasRecipe && landofileLayerRank(layer) >= landofileLayerRank(targetLayer),
      )?.[1] ?? facts.get(targetLayer);
  // A companion exists when the options at any layer add it, so it has a name even where they do not.
  const establishedBelow = [...facts].findLast(
    ([layer]) => !folded.some(({ targetLayer }) => targetLayer === layer),
  )?.[1];
  // Lando 3 built one recipe from every file, so a file below the one that names it runs its database too.
  const lastRecipe = folded.findLast(({ recipe }) => recipe !== undefined)?.recipe;
  const elsewhere = new Map(
    folded
      .flatMap((view) => {
        const doc = mapping(mergedToPlain(view.merged));
        return [recipeAt(view), ...[...facts.values()].filter(({ hasRecipe }) => hasRecipe)].flatMap(
          (recipe) => [...nginxCompanions(doc, recipe, () => {}).companions],
        );
      })
      .toReversed(),
  );
  for (const view of folded) {
    const legacy = mergedToPlain(view.merged);
    const fallbackSourceId = view.sourceIds.at(-1);
    if (!hasPlainObjectPrototype(legacy) || fallbackSourceId === undefined) continue;
    const doc = withoutUnsetSections(legacy);
    const provenance: DocumentLoweringContext = {
      fallbackSourceId,
      occurrenceAt: (relative) => occurrencesAt(view.merged, relative).at(-1),
    };
    const top = lowerTopLevel(doc, provenance);
    diagnostics.push(...top.diagnostics);
    let topLevel = top.fragment;
    const report = makeReport(provenance, diagnostics);
    const entries = ["tooling", "proxy", "events"].flatMap((key) =>
      Object.hasOwn(doc, key) ? [[key, doc[key]]] : [],
    );
    const sections = new ClaimCursor(Object.fromEntries(entries), { ...provenance, keyPath: [] });
    const reporting = claimReporter(sections, report);
    const inherited = facts.get(view.targetLayer);
    const recipe = recipeAt(view);
    const { companions, missing } = nginxCompanions(doc, recipe, report, elsewhere);
    const appserver = renamedAppserver(doc, recipe, report);
    const renames = new Map([...companions, ...appserver]);
    const tooling = lowerTooling(
      doc.tooling,
      claimReporter(sections, (kind, path, ...text) => {
        if (kind !== "generated" || !isLando3Default(provenance.occurrenceAt(path)))
          report(kind, path, ...text);
      }),
      recipe?.runnableTasks,
    );
    const tasks: Record<string, V4Wire | false> = Object.fromEntries(
      Object.entries(renameTasks(tooling.tooling, renames)).map(([name, task]) => [
        name,
        task === false
          ? task
          : { ...task, ...replacedTaskFields(task, recipe?.taskFields.get(name) ?? new Set()) },
      ]),
    );
    const authored = hasPlainObjectPrototype(doc.services) ? doc.services : {};
    /** Set what a move changes on inherited tasks, under what the author set. */
    const underTasks = (moved: V4Wire) => {
      for (const [task, settings] of Object.entries(moved)) {
        const authoredTask = tasks[task];
        const env = { ...mapping(mapping(settings).env), ...mapping(mapping(authoredTask).env) };
        if (authoredTask !== false)
          tasks[task] = {
            ...mapping(settings),
            ...authoredTask,
            ...(Object.keys(env).length === 0 ? {} : { env }),
          };
      }
    };
    const primaryClaims = legacyPrimaryClaims(authored);
    unbracketed = [];
    const eventInput: EventLoweringInput = {
      services: authored,
      primary: primaryClaims[0] ?? (inherited?.hasRecipe === false ? inherited.primary : undefined),
      recipeServices: inherited?.hasRecipe === true ? [...inherited.services.keys()] : [],
      tasks: tooling.tasks,
      inheritedTools: inherited?.tools ?? new Set(),
      below: inherited?.establishedEvents ?? {},
    };
    const loweredEvents = lowerEvents(doc.events, eventInput, reporting, makeReport(provenance, unbracketed));
    const events = renameEvents(loweredEvents, renames);
    reportCompanions(doc, events, renames, (kind, path, ...text) => {
      if (!isLando3Default(provenance.occurrenceAt(path))) report(kind, path, ...text);
    });
    const unknownKeys = decodeLando3Landofile(doc).ignoredKeys;
    const appSlug = slugifyAppName(typeof doc.name === "string" ? doc.name : "app");
    const services = new Map<string, V4Wire>();
    const frontendMounts: FrontendMounts[] = [];
    const webroots = new Map<string, unknown>();
    // A companion's overrides apply to the nginx service the PHP service generates, so they go last.
    const authoredServices = Object.entries(authored).sort(
      ([left], [right]) => Number(companions.has(left)) - Number(companions.has(right)),
    );
    for (const [legacyName, entry] of authoredServices) {
      if (entry === false || entry === null || entry === undefined || missing.has(legacyName)) continue;
      if (Array.isArray(entry) && entry.length === 0) continue;
      const serviceName = appserver.get(legacyName) ?? legacyName;
      if (serviceName !== legacyName && Object.hasOwn(authored, serviceName)) continue;
      const companion = companions.get(legacyName);
      const authoredService =
        companion !== undefined && hasPlainObjectPrototype(entry) && !isLegacyTagged(entry)
          ? companionOverrides(serviceName, entry, companion, report)
          : entry;
      const inheritedFromRecipe =
        inherited?.establishedServices.has(serviceName) !== true &&
        recipe?.recipeServices.has(serviceName) === true &&
        hasPlainObjectPrototype(authoredService) &&
        authoredService.type === undefined;
      const source = inheritedFromRecipe
        ? recipe
        : [inherited, recipe].find((facts) => facts?.establishedServices.has(serviceName));
      const inheritedService =
        companion === undefined
          ? source?.services.get(serviceName)
          : (recipe?.services.get(companion) ?? { type: "nginx" });
      const frontends =
        inheritedService?.via === "fpm" ? (source?.nginxFrontends.get(serviceName) ?? []) : [];
      const frontend = frontends.length === 1 ? frontends[0] : undefined;
      const service =
        frontends.length === 0
          ? authoredService
          : withoutFrontendVia(["services", legacyName], authoredService, frontends, report);
      const location: ServiceLoweringContext = {
        serviceFacts,
        serviceName,
        ...(inheritedService === undefined ? {} : { inherited: inheritedService }),
        ...(inheritedFromRecipe ? { inheritedFromRecipe } : {}),
        ...(frontend === undefined ? {} : { inheritedNginxFrontend: frontend }),
        routedPorts: routedPorts(mapping(doc.proxy)[legacyName], [
          inheritedService?.routes,
          inherited?.proxy[serviceName],
        ]),
        isUsedByOthers: isUsedByOthers(legacyName, authored),
        appSlug,
        keyPath: ["services", legacyName],
        fallbackSourceId,
        occurrenceAt: (relative) => occurrencesAt(view.merged, ["services", legacyName, ...relative]).at(-1),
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
      const lowered = withHomeIntent(withoutBuiltImageName(lowerService(service, ctx), ctx), service, ctx);
      diagnostics.push(...lowered.diagnostics);
      const unknownRoots = unknownKeys.flatMap(([section, name, ...rest]) =>
        section === "services" && name === legacyName ? [rest] : [],
      );
      diagnostics.push(...cursor.residuals(lowered.diagnostics, unknownRoots));
      expectations.delete(serviceName);
      for (const expectation of lowered.expectations ?? []) expectations.set(serviceName, expectation);
      if (lowered.blocked === true) continue;
      const known = source ?? recipe;
      const masked =
        service.api === 4 ? lowered.patch : lowerCatalogAppMountMasks(lowered.patch, top, serviceFacts);
      // Lando 4 keeps the version and the packages in one setting, so packages alone would replace the version.
      const version = known?.services.get(serviceName)?.composer;
      const patch =
        hasPlainObjectPrototype(masked.composer) && typeof version === "string"
          ? {
              ...masked,
              composer: {
                version: version === "{{ recipe.composer }}" ? known?.composerVersion : version,
                ...masked.composer,
              },
            }
          : masked;
      if (source?.establishedServices.has(serviceName) === true && inheritedService !== undefined)
        diagnostics.push(...staleSettings(inheritedService, patch, ctx));
      if (
        service.app_mount !== undefined &&
        (frontends.length > 0 || lowered.companions !== undefined) &&
        keepsAppInContainer(service, inheritedService, asList(patch.volumes))
      )
        diagnostics.push(
          needsReviewServiceKey({
            ctx,
            relative: ["app_mount"],
            message: `PHP runs here without the app mounted, behind nginx in another container. Lando 3's nginx passed every .php request on; Lando 4's answers 404 when it can't find the file itself, so pages that exist only in ${serviceName} are not served.`,
            remediation:
              "Mount one named volume at /app in both services, or serve the app from the PHP service with via: apache.",
          }),
        );
      const composerTasks =
        patch.composer === false
          ? [...(recipe?.tasks ?? [])].filter(([, task]) => isAppserverComposerTask(task))
          : [];
      if (serviceName === "appserver" && composerTasks.length > 0)
        diagnostics.push(
          needsReviewServiceKey({
            ctx,
            relative: ["composer_version"],
            message: `This turns Composer off, but the recipe file still has tasks that run it: ${composerTasks.map(([task]) => task).join(", ")}.`,
            remediation: "Remove those tasks from that file, or set each one to false under tooling.",
          }),
        );
      services.set(
        companion ?? serviceName,
        renameServiceReferences(
          companion === undefined ? patch : mergeService(services.get(companion), patch),
          renames,
        ),
      );
      const [webServer, ...others] = known?.nginxFrontends.get(serviceName) ?? [];
      if (
        patch.webroot !== undefined &&
        webServer !== undefined &&
        others.length === 0 &&
        !definesService(authored[webServer]) &&
        equal(known?.services.get(webServer)?.webroot, known?.services.get(serviceName)?.webroot)
      )
        webroots.set(webServer, patch.webroot);
      frontendMounts.push(...(lowered.frontendMounts ?? []));
      topLevel = mergeLandofiles([topLevel, lowered.topLevel ?? {}]);
      for (const [name, generated] of Object.entries(lowered.companions ?? {})) {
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
          const moved = moveToFrontend(serviceName, name, known);
          // A merge would apply the removals here, so they sit beside what the author set.
          const { environment, ...own } = services.get(serviceName) ?? {};
          services.set(serviceName, {
            ...moved.removed,
            ...own,
            ...mergeService(moved.service, environment === undefined ? {} : { environment }),
          });
          services.set(name, mergeService(mergeService(moved.frontend, services.get(name) ?? {}), generated));
          underTasks(moved.tasks);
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
    for (const [service, webroot] of webroots) services.set(service, { webroot, ...services.get(service) });
    const below = (name: string) => inherited?.services.get(name) ?? recipe?.services.get(name) ?? {};
    for (const [name, patch] of services) {
      const webroot = unmountedWebroot(patch, below(name));
      if (webroot !== undefined) services.set(name, { ...patch, webroot });
    }
    for (const [name, patch] of services) {
      const started = withStartedBackend(patch, below(name), (backend) => {
        const known = { ...below(backend), ...services.get(backend) };
        return Object.keys(known).length === 0 ? undefined : known;
      });
      if (started !== undefined) services.set(name, started);
      const plain = withoutApacheSettings(patch, below(name));
      if (plain === undefined) continue;
      services.set(name, plain);
      const written = [
        ["overrides", "image"],
        ["overrides", "build"],
        ["overrides", "command"],
        ["overrides", "entrypoint"],
        ["image"],
        ["command"],
        ["entrypoint"],
      ].find((path) => provenance.occurrenceAt(["services", name, ...path]) !== undefined);
      report(
        "needs-review",
        ["services", name, ...(written ?? [])],
        "Lando 3 set up Apache here even with your own image or command: the web root, .htaccess files, and the rewrite module. Lando 4 leaves all of that to your image.",
        "If the app needs them, set them up in the image, or remove this setting and use the PHP image and command Lando 4 ships.",
      );
    }
    // A companion the current options leave out is still nginx when it comes back.
    const external = new Map<string, V4Wire>([
      ...[...companions.values()].map((name) => [name, { type: "nginx" }] as const),
      ...(inherited?.services ?? []),
    ]);
    const unroutable = unroutablePort({ authored: services, external, serviceFacts });
    const lowered = renameRoutes(
      lowerProxy(doc.proxy, reporting, (name) => unroutable(renames.get(name) ?? name)).fragment,
      renames,
    );
    const converted = new Map(
      [...(recipe?.services.keys() ?? []), ...(inherited?.services.keys() ?? []), ...services.keys()].map(
        (name) => [name, { ...below(name), ...services.get(name) }],
      ),
    );
    const proxy = routesToFrontend(mapping(lowered.proxy), {
      services: converted,
      established: establishedBelow,
      onMove: (from, target) =>
        report(
          "rewritten",
          ["proxy", from],
          `${target} answers HTTP for ${from} in Lando 4, so these routes go there.`,
          `Add new routes to ${target}, not ${from}.`,
        ),
    });
    const routing = Object.keys(proxy).length === 0 ? lowered : { ...lowered, proxy };
    if (entries.length > 0) diagnostics.push(...sections.residuals([], unknownKeys));
    const movedRoute = movedDefaultRoute(mapping(routing.proxy), appSlug, recipe, services);
    if (movedRoute !== undefined) {
      const { from, to: target } = movedRoute;
      const { environment, routes: generated, ...own } = services.get(from) ?? {};
      const merged = { ...movedRoute.environment, ...mapping(environment) };
      services.set(from, {
        ...(generated === undefined ? { routes: reset() } : {}),
        ...own,
        ...(Object.keys(merged).length === 0 ? {} : { environment: merged }),
      });
      underTasks(movedRoute.tasks);
      if (generated !== undefined) {
        // What moved to the generated service reads its URL.
        for (const [name, service] of services) {
          const followed = followUrl(service.environment, from, target);
          if (Object.keys(followed).length > 0)
            services.set(name, { ...service, environment: { ...mapping(service.environment), ...followed } });
        }
        for (const [name, task] of Object.entries(tasks))
          if (task !== false) tasks[name] = { ...task, ...followUrl(task, from, target) };
      }
      report(
        "needs-review",
        ["proxy", target],
        `${target} now answers the app's default address. The recipe gave it to ${from} too, and Lando 4 sends an address to one service.`,
        `To send it to ${from} instead, give ${target} another hostname under proxy.`,
      );
    }
    declareHttpListeners(routing, services, report, { external, serviceFacts });
    bindPortlessRouteDefaults(routing, services, report, { serviceFacts, external });
    const recipeAbove = view.recipe ?? lastRecipe;
    const recipeName = mergedToPlain(recipeAbove);
    const defaultService = defaultEventService(eventInput);
    const runsIn = commandServices({
      tasks: Object.keys(mapping(doc.tooling)).flatMap((key) => {
        const task = tasks[key.split(/\s/u)[0] ?? key];
        return !task || isLando3Default(provenance.occurrenceAt(["tooling", key])) ? [] : [task];
      }),
      events,
      taskService: (task) => mapping(tasks[task]).service ?? (inherited ?? recipe)?.tasks.get(task)?.service,
      fallback: renames.get(defaultService) ?? defaultService,
      all: [...converted.keys()],
    });
    for (const name of new Set([
      ...services.keys(),
      ...[...converted.keys()].filter((name) => runsIn.includes(name)),
      ...LANDO3_RECIPE_SERVICES.filter(
        (name) =>
          recipe?.recipeServices.has(name) === true || inherited?.establishedServices.has(name) === true,
      ),
    ])) {
      if (!services.has(name) && Object.hasOwn(authored, name)) continue;
      const patch = services.get(name) ?? {};
      const withDefaults = withLando3Defaults(name, patch, {
        recipe: typeof recipeName === "string" ? recipeName : undefined,
        effective: (service) => ({ ...below(service), ...services.get(service) }),
        established: (service) =>
          inherited?.establishedServices.has(service) === true
            ? (establishedBelow?.services.get(service) ?? {})
            : undefined,
        runsCommands: (service) => runsIn.includes(service),
        setsPortforward: (service) => mapping(authored[service]).portforward !== undefined,
        listenerPort: (type) => serviceFacts[type]?.listener?.port,
        report: (kind, ...text) => {
          // Files above the one that sets the service up repeat it.
          const said = `${name} ${text[0]}`;
          if (defaultNotes.has(said)) return;
          defaultNotes.add(said);
          const own = [
            ["services", name, "creds"],
            ["services", name],
          ].find((path) => provenance.occurrenceAt(path));
          const occurrence = own === undefined ? occurrencesAt(recipeAbove, []).at(-1) : undefined;
          if (occurrence === undefined) report(kind, own ?? ["recipe"], ...text);
          else {
            const [message, remediation] = text;
            diagnostics.push(recipeSetting({ kind, message, remediation, occurrence }));
          }
        },
      });
      if (withDefaults !== patch) services.set(name, withDefaults);
    }
    for (const [name, service] of services) {
      const inbox = mailpitSenders(name, service);
      if (inbox !== undefined) inboxes.set(name, inbox);
    }
    for (const [inbox, { senders, environment }] of inboxes)
      for (const sender of senders) {
        const own = services.get(sender) ?? {};
        const { environment: set, type } = { ...below(sender), ...own };
        const isKnown = type !== undefined && (services.has(inbox) || services.has(sender));
        if (!isKnown || mapping(set).MAIL_HOST !== undefined) continue;
        services.set(sender, { ...own, environment: { ...environment, ...mapping(own.environment) } });
      }
    const primary = lowerPrimary(primaryClaims, services, report);
    prefixes.push({
      targetLayer: view.targetLayer,
      sourceIds: view.sourceIds,
      legacyNames: new Map(
        [...renames].map(([legacy, name]) => [
          name,
          companions.has(legacy) ? [legacy, legacy.replace(/_nginx$/u, "")] : [legacy],
        ]),
      ),
      fragment: withoutServices(
        {
          ...(services.size === 0 ? {} : { services: Object.fromEntries(services) }),
          ...(Object.keys(tasks).length === 0 ? {} : { tooling: tasks }),
          ...(Object.keys(events).length === 0 ? {} : { events }),
          ...routing,
          ...topLevel,
          ...(primary === undefined ? {} : { primary }),
        },
        missing,
      ),
    });
  }
  return {
    prefixes,
    diagnostics: dedupeDiagnostics([...diagnostics, ...unbracketed]),
    expectations: [...expectations.values()],
  };
};
