import {
  isLegacyTagged,
  isMergeDirective,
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
import { typeId } from "./catalog.ts";
import { followChangedServices } from "./changed-services.ts";
import { ClaimCursor, claimReporter } from "./claims.ts";
import { mergeMixedComposeDependencies } from "./compose-dependencies.ts";
import { lowerComposeFields } from "./compose-fields.ts";
import { isAppserverComposerTask } from "./composer-version.ts";
import { withoutServices } from "./conditional-settings.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { dedupeDiagnostics, recipeSetting } from "./diagnostics.ts";
import { reviewEarlierFiles } from "./earlier-files.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { withoutUnsetSections } from "./empty-sections.ts";
import {
  DEFAULT_HOSTNAME,
  addressesOf,
  followUrl,
  moveToFrontend,
  movedDefaultRoute,
  routesToFrontend,
  sharedAddress,
} from "./frontend-move.ts";
import {
  LANDO3_RECIPE_SERVICES,
  type Lando3World,
  commandServices,
  isMailServer,
  isMysql,
  leftBehind,
  recipeServices,
  spelledRecipe,
  withLando3Defaults,
} from "./lando3-defaults.ts";
import { equal } from "./layer-delta-values.ts";
import { mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import { lowerApi4Service } from "./lower-api4.ts";
import { lowerCatalogService } from "./lower-catalog-service.ts";
import { type EventLoweringInput, defaultEventService, lowerEvents } from "./lower-events.ts";
import { isPortNote, isUsedByOthers, lando3ReachedPort } from "./lower-listen-port.ts";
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
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  asList,
  definesService,
  hasPlainObjectPrototype,
  mergePatches,
} from "./lowering-contract.ts";
import {
  type DocumentLoweringContext,
  type Report,
  isLando3Default,
  list,
  makeReport,
} from "./lowering-report.ts";
import { withoutMailHogProgram } from "./mailhog.ts";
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
import {
  withOwnApacheSite,
  withoutApacheSettings,
  withoutPhpImageSettings,
  withoutUnusedSetting,
} from "./recipe-conflicts.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { type RecipePrefixFacts, isDefaultRoute } from "./recipe-prefix-facts.ts";
import { phpSettingsMount, replacesImage } from "./service-config-mount.ts";
import { droppedServiceKey, needsReviewServiceKey, unsupportedServiceKey } from "./service-diagnostics.ts";
import { lando4Text } from "./source-text.ts";
import { absoluteWebroot, keepsAppInContainer, refusesWebroot, unmountedWebroot } from "./unmounted-app.ts";
import { withRoutes, withoutCliRoutes } from "./written-routes.ts";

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
  readonly convertedServices: ReadonlyMap<string, V4Wire>;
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

/**
 * Lando 3 added the commands of each file to a list an earlier file started, in either spelling. Only a task
 * that ran more than one thing converted to a list.
 */
const withEarlierSteps = (task: V4Wire, earlier: V4Wire | undefined): V4Wire => {
  const steps = asList(earlier?.cmds);
  if (task.cmd === undefined && task.cmds === undefined) return task;
  if (steps.length < 2 && mapping(steps[0]).service === undefined) return task;
  const { cmd, cmds = [cmd], wrapper: _wrapper, ...rest } = task;
  const all = [...steps, ...asList(cmds)];
  return {
    ...rest,
    cmds: all.filter((step, index) => all.findIndex((other) => equal(other, step)) === index),
  };
};

/** Lists that conversion settles elsewhere, or that say one thing as a whole. */
const WHOLE_LISTS: ReadonlySet<string> = new Set([
  "command",
  "cores",
  "entrypoint",
  "mailFrom",
  "ports",
  "routes",
]);

/** Lando 3 joined the lists of every file. A list in a later Lando 4 file replaces the one below it. */
const withEarlierLists = (
  patch: V4Wire,
  earlier: V4Wire | undefined,
  /** Whether an earlier file's `hosts` is its author's. Without a MySQL database, conversion writes one. */
  { isHostWritten }: { readonly isHostWritten: boolean },
): V4Wire => {
  const isDefaultHost = equal(earlier?.hosts, ["database"]) && !isHostWritten;
  const joinedLists = Object.entries(patch).flatMap<readonly [string, unknown]>(([key, value]) => {
    const held = earlier?.[key];
    if (key === "depends_on") {
      const dependencies = mergeMixedComposeDependencies(held, value);
      if (dependencies !== undefined) return [[key, dependencies]];
    }
    if (
      !Array.isArray(value) ||
      !Array.isArray(held) ||
      WHOLE_LISTS.has(key) ||
      (key === "hosts" && isDefaultHost)
    )
      return [];
    const added: readonly unknown[] = value;
    const stays = held.filter((entry) => {
      const { target } = mapping(entry);
      return !added.some(
        (other) => !equal(other, entry) && target !== undefined && mapping(other).target === target,
      );
    });
    const own = added.filter((entry) => !stays.some((other) => equal(other, entry)));
    return stays.length === 0 ? [] : [[key, [...stays, ...own]] as const];
  });
  const [own, held] = [mapping(patch.build), mapping(earlier?.build)];
  const joined = ["artifact", "prepare", "app"].flatMap((phase) => {
    const steps = [...asList(held[phase]), ...asList(own[phase])];
    return asList(own[phase]).length === 0 || asList(held[phase]).length === 0
      ? []
      : [[phase, steps.filter((step, index) => steps.findIndex((other) => equal(other, step)) === index)]];
  });
  return {
    ...patch,
    ...Object.fromEntries(joinedLists),
    ...(joined.length === 0 ? {} : { build: { ...own, ...Object.fromEntries(joined) } }),
  };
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
  const { prepare } = mapping(established.build);
  // The command conversion writes for a MEAN app without one.
  const installsPackages = asList(established.command).some((word) =>
    /^(?::node-install-run$|npm install && )/u.test(String(word)),
  );
  return [
    ...(established.command !== undefined &&
    !installsPackages &&
    patch.command !== undefined &&
    !equal(established.command, patch.command) &&
    ctx.occurrenceAt(["command"])?.keyPath[0] === "services" &&
    ctx.occurrenceAt(["overrides", "command"]) === undefined
      ? [
          needsReviewServiceKey({
            ctx,
            relative: ["command"],
            message: `This replaces the command of ${ctx.serviceName} in an earlier file. If that one was under overrides, it won over this in Lando 3. An earlier file already in Lando 4 form doesn't show whether it was.`,
            remediation: `Then remove services.${ctx.serviceName}.command from this converted file.`,
          }),
        ]
      : []),
    ...(patch.appMount === false &&
    established.appMount !== false &&
    Array.isArray(prepare) &&
    prepare.length > 0 &&
    keepsAppInContainer({ app_mount: false }, established, asList(patch.volumes))
      ? [
          needsReviewServiceKey({
            ctx,
            relative: ["app_mount"],
            message: `An earlier file runs steps under services.${ctx.serviceName}.build.prepare. Without the app mounted, what they write to /app is lost.`,
            remediation: `Move them to services.${ctx.serviceName}.build.app, which runs in the service's own container.`,
          }),
        ]
      : []),
    ...(patch.command !== undefined &&
    !/\b(?:npm|yarn|pnpm|bun)\b/u.test(JSON.stringify([patch.build, established.build])) &&
    installsPackages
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
  if (!isBuilt) return lowered;
  const unset = ctx.inherited?.image === undefined ? {} : { image: reset() };
  if (typeof image !== "string")
    return ctx.inherited?.image === undefined ? lowered : { ...lowered, patch: { ...patch, ...unset } };
  const relative = [
    ["overrides", "image"],
    ["services", "image"],
  ].find((path) => ctx.occurrenceAt(path) !== undefined) ?? ["image"];
  return {
    ...lowered,
    patch: { ...patch, ...unset },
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
  const raw =
    service.api !== 4 &&
    (service.type === "lando" ||
      service.type === "compose" ||
      (service.type === undefined &&
        ctx.inherited?.type === "compose" &&
        Object.hasOwn(service, "services")));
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

/** The name of a mean app's server, which Lando 3 called appserver. */
const RENAMED_APPSERVER = "api";

export const lowerServiceViews = (
  folded: ReadonlyArray<LegacyPrefixView>,
  serviceFacts: Lando3TranslatorPorts["serviceFacts"],
  /** What the recipe and the established files define at each layer. */
  facts: ReadonlyMap<LandofileLayer, RecipePrefixFacts> = new Map(),
): LoweredServices => {
  const prefixes: LoweredServicePrefix[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const expectations = new Map<string, ConfigTranslateExpectation>();
  let convertedServices: ReadonlyMap<string, V4Wire> = new Map();
  const finalView = folded.at(-1);
  const defaultNotes = new Set<string>();
  // A later file can add the task an event brackets, or a route to another port, so the last view decides.
  let undecided: ConfigTranslateDiagnostic[] = [];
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
  const removedBelow = new Set([...facts.values()].flatMap(({ services }) => [...services.keys()]));
  for (const name of establishedBelow?.services.keys() ?? []) removedBelow.delete(name);
  // A later file can replace the image, so only the last view decides.
  const finalServices = mapping(mapping(mergedToPlain(finalView?.merged)).services);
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
    const { companions, missing } = nginxCompanions(
      doc,
      recipe,
      report,
      elsewhere,
      (path) => provenance.occurrenceAt(path)?.sourceId === fallbackSourceId,
    );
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
    const recipeAbove = view.recipe ?? lastRecipe;
    const recipeName = mergedToPlain(recipeAbove);
    const renamesAppserver = recipeName === "mean" && establishedBelow?.recipeId === undefined;
    // An earlier file can use the names of a recipe that only this one brings.
    const newNames = new Map([
      ...(renamesAppserver ? [["appserver", RENAMED_APPSERVER] as const] : []),
      ...(establishedBelow === undefined || establishedBelow.recipeId !== undefined
        ? []
        : [...(recipe?.nginxFrontends ?? [])].flatMap(([php, [frontend]]) =>
            frontend === undefined ||
            establishedBelow.services.has(`${php}_nginx`) ||
            definesService(mapping(mapping(doc.services)[`${php}_nginx`]))
              ? []
              : [[`${php}_nginx`, frontend] as const],
          )),
    ]);
    const earlierTasks = Object.fromEntries(newNames.size === 0 ? [] : (establishedBelow?.tasks ?? []));
    const renamedTasks = Object.entries(renameTasks(earlierTasks, newNames)).flatMap(([name, task]) =>
      task === false || equal(task, earlierTasks[name]) ? [] : [[name, task] as const],
    );
    const movedTasks = new Map(renamedTasks);
    const tasks: Record<string, V4Wire | false> = Object.fromEntries(
      Object.entries(renameTasks(tooling.tooling, renames)).map(([name, written]) => {
        if (written === false) return [name, written];
        const task = withEarlierSteps(written, movedTasks.get(name) ?? establishedBelow?.tasks.get(name));
        const flags = Object.keys(mapping(establishedBelow?.tasks.get(name)?.flags));
        const replaced = replacedTaskFields(task, recipe?.taskFields.get(name) ?? new Set());
        if (flags.length > 0 && replaced.flags !== undefined)
          report(
            "needs-review",
            ["tooling", name],
            `This replaces tooling.${name} from an earlier file, with the flags it declared: ${flags.join(", ")}.`,
            `If the command still takes them, list them under tooling.${name}.flags here.`,
          );
        return [name, { ...task, ...replaced }];
      }),
    );
    for (const [name, { service, flags, cmds }] of renamedTasks) {
      if (tasks[name] === false) continue;
      tasks[name] = {
        ...(service === undefined ? {} : { service }),
        ...(flags === undefined ? {} : { flags }),
        ...(cmds === undefined ? {} : { cmds }),
        ...tasks[name],
      };
    }
    if (
      provenance.occurrenceAt(["recipe"])?.sourceId === fallbackSourceId &&
      establishedBelow?.recipeId === undefined
    )
      for (const [name, earlier] of establishedBelow?.tasks ?? []) {
        const fields = recipe?.taskFields.get(name);
        if (recipe?.recipeTasks.has(name) !== true || fields === undefined || tasks[name] === false) continue;
        const task = { ...earlier, ...tasks[name] };
        tasks[name] = { ...task, ...replacedTaskFields(task, fields) };
      }
    if (
      renamesAppserver &&
      [
        establishedBelow?.services.has("appserver"),
        establishedBelow?.ownRoutes.appserver !== undefined,
      ].includes(true)
    )
      report(
        "unsupported",
        ["recipe"],
        `An earlier file already in Lando 4 form sets up appserver, which this recipe calls ${RENAMED_APPSERVER} in Lando 4.`,
        `Rename appserver to ${RENAMED_APPSERVER} in that file, then convert again.`,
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
    undecided = [];
    const eventInput: EventLoweringInput = {
      services: authored,
      primary: primaryClaims[0] ?? (inherited?.hasRecipe === false ? inherited.primary : undefined),
      recipeServices: inherited?.hasRecipe === true ? [...inherited.services.keys()] : [],
      tasks: tooling.tasks,
      inheritedTools: inherited?.tools ?? new Set(),
      below: inherited?.establishedEvents ?? {},
    };
    const loweredEvents = lowerEvents(doc.events, eventInput, reporting, makeReport(provenance, undecided));
    const earlierEvents = newNames.size === 0 ? {} : (establishedBelow?.establishedEvents ?? {});
    const movedEvents = Object.entries(renameEvents(earlierEvents, newNames)).filter(
      ([event, steps]) => !equal(steps, earlierEvents[event]),
    );
    const ownEvents = renameEvents(loweredEvents, renames);
    // Lowered events start with the steps of the files below.
    const events: Record<string, unknown> = { ...Object.fromEntries(movedEvents), ...ownEvents };
    reportCompanions(doc, events, renames, (kind, path, ...text) => {
      if (!isLando3Default(provenance.occurrenceAt(path))) report(kind, path, ...text);
    });
    const unknownKeys = decodeLando3Landofile(doc).ignoredKeys;
    const appSlug = slugifyAppName(typeof doc.name === "string" ? doc.name : "app");
    const services = new Map<string, V4Wire>();
    const webroots = new Map<string, unknown>();
    // A companion's overrides apply to the nginx service the PHP service generates, so they go last.
    const authoredServices = Object.entries(authored).sort(
      ([left], [right]) => Number(companions.has(left)) - Number(companions.has(right)),
    );
    const isReachedBelow = (name: string) => {
      const service = establishedBelow?.services.get(name);
      const routed = routedPorts(undefined, [service?.routes, establishedBelow?.ownRoutes[name]]);
      // A route that names its port says nothing about the others.
      if (routed.size > 0) return routed.has(undefined);
      return (
        service !== undefined &&
        lando3ReachedPort(
          {},
          {
            routed,
            catalogPort: serviceFacts[typeId(service.type)]?.listener?.port,
            established: service,
          },
        ).isUsed
      );
    };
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
      const held = source?.services.get(serviceName);
      // Lando 3 put the recipe under every file, also one that set the service up before the recipe came.
      const ownType =
        establishedBelow?.recipeId === undefined
          ? establishedBelow?.services.get(serviceName)?.type
          : undefined;
      const inheritedService =
        companion === undefined
          ? held === undefined || ownType === undefined
            ? held
            : { ...held, type: ownType }
          : (recipe?.services.get(companion) ?? { type: "nginx" });
      const frontends =
        (inheritedService ?? recipe?.services.get(serviceName))?.via === "fpm" &&
        (typeId(mapping(authoredService).type) || "php") === "php"
          ? ((source ?? recipe)?.nginxFrontends.get(serviceName) ?? [])
          : [];
      const frontend = frontends.length === 1 ? frontends[0] : undefined;
      const written =
        frontends.length === 0
          ? authoredService
          : withoutFrontendVia(["services", legacyName], authoredService, frontends, report);
      const location: ServiceLoweringContext = {
        serviceFacts,
        serviceName,
        ...(inheritedService === undefined ? {} : { inherited: inheritedService }),
        recipeOptions: source?.options ?? {},
        ...(inheritedFromRecipe ? { inheritedFromRecipe } : {}),
        ...(frontend === undefined ? {} : { inheritedNginxFrontend: frontend }),
        routedPorts: routedPorts(mapping(doc.proxy)[legacyName], [
          (inheritedService ?? recipe?.services.get(serviceName))?.routes,
          inherited?.ownRoutes[serviceName],
        ]),
        isReachedBelow: isReachedBelow(serviceName),
        isUsedByOthers: isUsedByOthers(legacyName, authored),
        hasOwnImage: replacesImage(finalServices[legacyName], inheritedService),
        appSlug,
        keyPath: ["services", legacyName],
        fallbackSourceId,
        occurrenceAt: (relative) => occurrencesAt(view.merged, ["services", legacyName, ...relative]).at(-1),
      };
      const { service, diagnostics: textNotes } = lando4Text(
        withoutMailHogProgram(written, location, diagnostics),
        location,
      );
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
      for (const note of [...textNotes, ...lowered.diagnostics])
        (isPortNote(note) ? undecided : diagnostics).push(note);
      const unknownRoots = unknownKeys.flatMap(([section, name, ...rest]) =>
        section === "services" && name === legacyName ? [rest] : [],
      );
      diagnostics.push(...cursor.residuals(lowered.diagnostics, unknownRoots));
      expectations.delete(serviceName);
      for (const expectation of lowered.expectations ?? []) expectations.set(serviceName, expectation);
      if (lowered.blocked === true) continue;
      const known = source ?? recipe;
      // Lando 4 keeps the version and the packages in one setting, so packages alone would replace the version.
      const version = known?.services.get(serviceName)?.composer;
      const patch =
        hasPlainObjectPrototype(lowered.patch.composer) && typeof version === "string"
          ? {
              ...lowered.patch,
              composer: {
                version: version === "{{ recipe.composer }}" ? known?.composerVersion : version,
                ...lowered.patch.composer,
              },
            }
          : lowered.patch;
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
            message: `This turns Composer off, but the recipe file still has tasks that run it: ${composerTasks.map(([task]) => `tooling.${task}`).join(", ")}.`,
            remediation: "Remove those tasks from that file, or set each one to false under tooling.",
          }),
        );
      services.set(
        companion ?? serviceName,
        renameServiceReferences(
          companion === undefined
            ? withEarlierLists(patch, establishedBelow?.services.get(serviceName), {
                isHostWritten: [...(establishedBelow?.services.values() ?? [])].some(isMysql),
              })
            : mergeService(services.get(companion), patch),
          renames,
        ),
      );
      // PHP without the app mount holds the full path, and its nginx a relative one.
      const isSameFolder = (left: unknown, right: unknown) =>
        absoluteWebroot(String(left ?? ".")) === absoluteWebroot(String(right ?? "."));
      const [webServer, ...others] = known?.nginxFrontends.get(serviceName) ?? [];
      if (
        patch.webroot !== undefined &&
        webServer !== undefined &&
        others.length === 0 &&
        !definesService(authored[webServer]) &&
        isSameFolder(known?.services.get(webServer)?.webroot, known?.services.get(serviceName)?.webroot)
      )
        webroots.set(webServer, patch.webroot);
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
          if (
            moved.frontend.uploadDirs === undefined &&
            [...facts].some(
              ([layer, { services }]) =>
                landofileLayerRank(layer) < landofileLayerRank(view.targetLayer) &&
                services.get(serviceName)?.uploadDirs !== undefined,
            )
          )
            report(
              "needs-review",
              ["services", legacyName, "via"],
              `The earlier upload directories of ${serviceName} were cleared before nginx was added. They were not moved to services.${name}.uploadDirs.`,
              `If nginx should serve those directories, set services.${name}.uploadDirs.`,
            );
          const priorType = establishedBelow?.services.get(serviceName)?.type;
          if (priorType !== undefined && typeId(priorType) !== "php" && Object.keys(moved.tasks).length > 0)
            report(
              "needs-review",
              ["services", legacyName, "via"],
              `Now that ${serviceName} runs PHP behind nginx, these tasks read the new frontend: ${Object.keys(
                moved.tasks,
              )
                .map((task) => `tooling.${task}`)
                .join(", ")}.`,
              "Check whether the tasks should be enabled and that they use the address nginx serves.",
            );
        }
      }
    }
    for (const [service, webroot] of webroots) services.set(service, { webroot, ...services.get(service) });
    const below = (name: string) => inherited?.services.get(name) ?? recipe?.services.get(name) ?? {};
    const established = new Map(
      [...(establishedBelow?.services ?? [])].filter(
        ([name]) => inherited?.establishedServices.has(name) === true,
      ),
    );
    // Lando 3 put the recipe under every file, so a service an earlier file set up stays what it is.
    const kept = new Set<string>();
    for (const [name, { type }] of established) {
      const { type: recipeType } = below(name);
      if (establishedBelow?.recipeId !== undefined) break;
      if (type === undefined) continue;
      if (type !== recipeType && services.get(name)?.type === undefined)
        services.set(name, { type, ...services.get(name) });
      if (typeId(type) !== typeId(recipeType)) {
        kept.add(name);
        if (typeId(type) === "compose" && below(name).framework !== undefined)
          report(
            "needs-review",
            ["recipe"],
            `The earlier file made ${name} a Compose service, which does not use the recipe's services.${name}.framework setting.`,
            `If this is the recipe's PHP service with a custom image, set a PHP type and restore services.${name}.framework in the converted recipe layer.`,
          );
      } else {
        const held = established.get(name) ?? {};
        const own = Object.fromEntries(
          ["command", "composer", "port", "via", "webroot"].flatMap((key) =>
            held[key] === undefined || equal(held[key], recipe?.services.get(name)?.[key])
              ? []
              : [[key, held[key]]],
          ),
        );
        if (Object.keys(own).length > 0) services.set(name, { ...own, ...services.get(name) });
      }
      const [frontend, ...others] = establishedBelow?.nginxFrontends.get(name) ?? [];
      if (frontend === undefined || others.length > 0 || established.get(name)?.via !== "fpm") continue;
      // What the recipe gives the web server goes to the nginx that already answers for this one.
      const moved = moveToFrontend(name, frontend, recipe);
      services.set(name, { ...moved.removed, ...mergeService(moved.service, services.get(name) ?? {}) });
      services.set(frontend, mergeService(moved.frontend, services.get(frontend) ?? {}));
      underTasks(moved.tasks);
    }
    /** What an earlier file already decided about a service that this file's recipe also sets up. */
    const heldBelow = (name: string): V4Wire => {
      const { appMount, build, command, entrypoint, image } =
        (establishedBelow?.recipeId === undefined ? established.get(name) : undefined) ?? {};
      return Object.fromEntries(
        Object.entries({ appMount, build, command, entrypoint, image }).filter(
          ([, value]) => value !== undefined,
        ),
      );
    };
    const affected = () =>
      [...new Set([...services.keys(), ...established.keys()])].map(
        (name) => [name, services.get(name) ?? {}, heldBelow(name)] as const,
      );
    for (const [name, patch, held] of affected()) {
      if (refusesWebroot({ ...below(name), ...held, ...patch })) {
        const { webroot, ...rest } = patch;
        services.set(name, {
          ...rest,
          ...(below(name).webroot === undefined ? {} : { webroot: reset() }),
        });
        if (webroot !== undefined && provenance.occurrenceAt(["services", name, "webroot"]) !== undefined)
          report(
            "dropped",
            ["services", name, "webroot"],
            `The app isn't mounted in ${name} and it runs an image of your own, so nothing reads webroot there.`,
            "Set the web root in the image.",
          );
        continue;
      }
      const { appMount: _inherited, ...under } = below(name);
      const webroot = unmountedWebroot(
        { ...held, ...patch },
        held.appMount === undefined ? below(name) : under,
      );
      if (webroot !== undefined) services.set(name, { ...patch, webroot });
    }
    for (const [name, patch] of services) {
      const settled = withoutUnusedSetting(patch, below(name));
      if (settled === undefined) continue;
      services.set(name, settled.patch);
      report(
        "needs-review",
        [
          ["services", name, settled.key],
          ["services", name],
        ].find((path) => provenance.occurrenceAt(path) !== undefined) ?? ["recipe"],
        settled.message,
        settled.remediation,
      );
    }
    /** Services whose own command could answer at the recipe's address, which via: cli has no place for. */
    const withoutAddress = new Set<string>();
    for (const [name, patch, held] of affected()) {
      const inherited = { ...below(name), ...held };
      const { php } = mapping(established.get(name)?.configFiles);
      const written = [name, "config", "php"];
      // Beside an image of the app's own both are mounts, so nothing else compares them.
      if (
        php !== undefined &&
        asList(patch.mounts).some((mount) => {
          const { source, target } = mapping(mount);
          return target === phpSettingsMount(String(php)).target && source !== php;
        }) &&
        provenance.occurrenceAt(["services", ...written])?.keyPath[0] === "config"
      )
        report(
          "needs-review",
          ["services", ...written],
          `An earlier file already sets services.${name}.configFiles.php, and this value now replaces it. Lando 3 kept the earlier value unless it came from config too.`,
          `If the earlier value should win, use ${php} as the source of this mount in services.${name}.mounts.`,
        );
      for (const settle of [withoutPhpImageSettings, withOwnApacheSite]) {
        const settled = settle(services.get(name) ?? patch, inherited);
        if (settled !== undefined) services.set(name, settled);
      }
    }
    for (const [name, patch, held] of affected()) {
      const plain = withoutApacheSettings({ ...held, ...patch }, below(name));
      if (plain === undefined) continue;
      services.set(name, {
        ...Object.fromEntries(Object.entries(plain).filter(([key]) => !Object.hasOwn(held, key))),
        ...patch,
      });
      if ((patch.via ?? below(name).via) === "cli") {
        if (patch.command !== undefined && plain.routes !== undefined) withoutAddress.add(name);
        continue;
      }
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
    const proxy = lowerProxy(doc.proxy, reporting, (name) => unroutable(renames.get(name) ?? name));
    const converted = new Map(
      [...(recipe?.services.keys() ?? []), ...(inherited?.services.keys() ?? []), ...services.keys()].map(
        (name) => [name, { ...below(name), ...services.get(name) }],
      ),
    );
    /** For the routes of a service, whichever name the app's `proxy` has them under. */
    const reportRoutes: Report = (kind, path, ...text) => {
      const [section, name = ""] = path;
      const { backend = name } = converted.get(String(name)) ?? {};
      const names = [name, String(backend)].flatMap((known) => [
        known,
        ...[...renames].flatMap(([legacy, target]) => (target === known ? [legacy] : [])),
      ]);
      const place = names
        .map((known) => ["proxy", known])
        .find((known) => section === "proxy" && provenance.occurrenceAt(known) !== undefined);
      report(kind, place ?? path, ...text);
    };
    const routed = routesToFrontend(renameRoutes(proxy.routes, renames), {
      services: converted,
      established: establishedBelow,
      onReplaced: (name, routes) =>
        reportRoutes("needs-review", ["proxy", name], ...sharedAddress(name, routes)),
      onMove: (from, target) =>
        reportRoutes(
          "rewritten",
          ["proxy", from],
          `${target} answers HTTP for ${from} in Lando 4, so these routes go there.`,
          `Add new routes to ${target}, not ${from}.`,
        ),
    });
    if (entries.length > 0) diagnostics.push(...sections.residuals([], unknownKeys));
    const movedRoute = movedDefaultRoute(routed, appSlug, inherited ?? recipe, services);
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
      // Other services can read its URL by name.
      for (const name of converted.keys()) {
        if (name === from) continue;
        const service = services.get(name) ?? {};
        const environment = { ...mapping(below(name).environment), ...mapping(service.environment) };
        const followed = followUrl(environment, from, target, { isOther: true });
        if (Object.keys(followed).length > 0)
          services.set(name, { ...service, environment: { ...mapping(service.environment), ...followed } });
      }
      if (generated !== undefined) {
        for (const [name, task] of Object.entries(tasks))
          if (task !== false) tasks[name] = { ...task, ...followUrl(task, from, target) };
      }
      reportRoutes(
        "needs-review",
        ["proxy", target],
        `${target} now answers the app's default address. The recipe gave it to ${from} too, and Lando 4 sends an address to one service.`,
        `To send it to ${from} instead, give ${target} another hostname under services.${target}.routes.`,
      );
    }
    const defaultService = defaultEventService(eventInput);
    // An event that only a later file's task gives a meaning runs its commands here too.
    const droppedEvents = Object.fromEntries(
      Object.entries(mapping(doc.events)).map(([event, steps]) => [
        event,
        asList(steps).flatMap((step) => {
          const [service] = Object.keys(mapping(step));
          return service === undefined ? [] : [{ service: renames.get(service) ?? service }];
        }),
      ]),
    );
    const runsIn = commandServices({
      tasks: Object.keys(mapping(doc.tooling)).flatMap((key) => {
        const task = tasks[key.split(/\s/u)[0] ?? key];
        return !task || isLando3Default(provenance.occurrenceAt(["tooling", key])) ? [] : [task];
      }),
      events: { ...droppedEvents, ...events },
      taskService: (task) => mapping(tasks[task]).service ?? (inherited ?? recipe)?.tasks.get(task)?.service,
      fallback: renames.get(defaultService) ?? defaultService,
      all: [...converted.keys()],
    });
    const recipeNames = recipe?.recipeServices ?? new Set<string>();
    const listenerPort: Lando3World["listenerPort"] = (type) =>
      serviceFacts[type]?.listener?.port ?? serviceFacts[type]?.httpPort;
    const versionsOf: Lando3World["versionsOf"] = (type) => serviceFacts[type]?.versions ?? [];
    const recipeBelow = spelledRecipe(establishedBelow?.recipeId, established.get("database") ?? {});
    /**
     * A mail server with every service it tells. Lando 3 told appserver by default. A converted file lists only
     * the PHP services, and the others have the address.
     */
    const withSenders = ([name, service]: readonly [string, V4Wire], own?: V4Wire): [string, V4Wire] => {
      const mailFrom = own?.mailFrom ?? service.mailFrom;
      if (!isMailServer(service) || own?.mailFrom === false) return [name, service];
      const listed = asList(mailFrom ?? ["appserver"]).map((sender) => {
        const written = String(sender);
        return renames.get(written) ?? written;
      });
      // Lando 3 joined the lists of an app's files, and a list replaced its default.
      const told =
        own?.mailFrom !== undefined && established.get(name)?.mailFrom === undefined
          ? []
          : [...established].flatMap(([sender, { environment }]) =>
              mapping(environment).MAIL_HOST === name ? [sender] : [],
            );
      return [name, { ...service, mailFrom: [...new Set([...listed, ...told])] }];
    };
    const worldBelow: Lando3World = {
      recipe: recipeBelow,
      services: new Map([...established].map((entry) => withSenders(entry))),
      // Only what conversion wrote shows that something ran here.
      runsCommands: (service) => mapping(established.get(service)?.environment).PATH !== undefined,
      setsPortforward: () => false,
      listenerPort,
      versionsOf,
    };
    const legacyOf = (service: string) =>
      [...appserver].find(([, renamed]) => renamed === service)?.[0] ?? service;
    const runsOwnCommand = ({ build, command }: V4Wire = {}) => {
      const { app, artifact, prepare } = mapping(build);
      return command !== undefined || [app, artifact, prepare].some((steps) => asList(steps).length > 0);
    };
    /** Whether the files below had no reason to give the service a PATH, because its type gets none. */
    const hadNoPath = (service: string) => {
      const { type } = established.get(service) ?? {};
      return type !== undefined && !["php", "node"].includes(typeId(type));
    };
    const isRecipeName = (name: string) =>
      recipeNames.has(name) ||
      recipeServices(typeof recipeName === "string" ? recipeName : establishedBelow?.recipeId).includes(name);
    const isAuthoredAway = (name: string) => {
      const legacy = authored[legacyOf(name)];
      return Object.hasOwn(authored, legacyOf(name)) && (legacy === null || legacy === false);
    };
    const ranBelow = (service: string) =>
      runsOwnCommand(established.get(service)) ||
      commandServices({
        tasks: [...(establishedBelow?.tasks.values() ?? []), ...renamedTasks.map(([, task]) => task)],
        events: renameEvents(establishedBelow?.establishedEvents ?? {}, newNames),
        taskService: (task) => establishedBelow?.tasks.get(task)?.service,
        fallback: defaultService,
        all: [service],
      }).includes(service);
    for (const [name, patch] of affected()) {
      const oldType = kept.has(name) ? below(name).type : (established.get(name)?.type ?? below(name).type);
      const removed = leftBehind(
        { ...below(name), type: oldType },
        {
          type: patch.type ?? below(name).type,
          configFiles: patch.configFiles,
          listenerPort: listenerPort(typeId(oldType)),
        },
      );
      if (Object.keys(removed).length > 0) {
        const { configFiles = patch.configFiles } = removed;
        services.set(name, { ...removed, ...patch, ...(configFiles === undefined ? {} : { configFiles }) });
      }
    }
    const world: Lando3World = {
      recipe: typeof recipeName === "string" ? recipeName : recipeBelow,
      services: new Map(
        [...new Set([...converted.keys(), ...services.keys()])].flatMap((name) =>
          isAuthoredAway(name) && !isRecipeName(name)
            ? []
            : [withSenders([name, mergeService(below(name), services.get(name) ?? {})], services.get(name))],
        ),
      ),
      runsCommands: (service) =>
        runsIn.includes(service) ||
        runsOwnCommand(services.get(service)) ||
        worldBelow.runsCommands(service) ||
        ((!established.has(service) || hadNoPath(service)) && ranBelow(service)),
      setsPortforward: (service) => mapping(authored[legacyOf(service)]).portforward !== undefined,
      listenerPort,
      versionsOf,
    };
    for (const name of new Set([
      ...services.keys(),
      ...established.keys(),
      ...[...converted.keys()].filter((name) => runsIn.includes(name) || ranBelow(name)),
      ...LANDO3_RECIPE_SERVICES.filter((name) => recipe?.recipeServices.has(name) === true),
      ...[...world.services.values()]
        .filter((server) => isMailServer(server))
        .flatMap(({ mailFrom }) => asList(mailFrom).map(String))
        .filter((name) => converted.has(name)),
    ])) {
      if (!services.has(name) && isAuthoredAway(name) && !isRecipeName(name)) continue;
      const patch = services.get(name) ?? {};
      const withDefaults = withLando3Defaults(name, patch, {
        established: worldBelow,
        inherited: below(name),
        effective: world,
        report: (kind, about, ...text) => {
          // Files above the one that sets the service up repeat it.
          const said = `${name} ${text[0]}`;
          if (defaultNotes.has(said)) return;
          defaultNotes.add(said);
          const own = [
            ["services", legacyOf(name), "overrides", about],
            ["services", legacyOf(name), about],
            ["services", legacyOf(name)],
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
    for (const [name, { mailFrom }] of services) {
      const isAdded =
        Array.isArray(mailFrom) &&
        !mailFrom.map((sender) => renames.get(String(sender)) ?? sender).includes("appserver") &&
        asList(world.services.get(name)?.mailFrom).includes("appserver");
      if (isAdded)
        report(
          "needs-review",
          ["services", legacyOf(name)],
          `An earlier file sends the mail of services.appserver to ${name}, as Lando 3 did when no file listed anything. If no earlier file lists appserver under mailFrom, Lando 3 told only the services listed here.`,
          `Then take appserver out of services.${name}.mailFrom, and MAIL_HOST and MAIL_PORT out of services.appserver.environment.`,
        );
    }
    const mailServers = [...world.services].filter(([, server]) => isMailServer(server));
    for (const [name, patch] of services) {
      if (!removedBelow.has(name) || established.has(name) || patch.type === undefined) continue;
      const mail = [...facts.values()]
        .map(({ services }) => mapping(services.get(name)?.environment))
        .findLast(({ MAIL_HOST, MAIL_PORT }) => MAIL_HOST !== undefined && MAIL_PORT !== undefined);
      if (
        mail === undefined ||
        !mailServers.some(
          ([server, { mailFrom }]) => server === mail.MAIL_HOST && !asList(mailFrom).includes(name),
        )
      )
        continue;
      report(
        "needs-review",
        ["services", legacyOf(name), "type"],
        `The earlier removal of ${name} also cleared services.${name}.environment.MAIL_HOST and MAIL_PORT. Defining it again does not restore them.`,
        `If ${name} should still send to ${mail.MAIL_HOST}, set MAIL_HOST and MAIL_PORT: ${mail.MAIL_PORT} in its environment.`,
      );
    }
    for (const [name, server] of established) {
      const [other] = mailServers.filter(([held]) => held !== name).at(-1) ?? [];
      if (!isMailServer(server) || other === undefined) continue;
      const senders = [...established].flatMap(([sender, { environment }]) =>
        mapping(environment).MAIL_HOST === name &&
        world.services.has(sender) &&
        !mailServers.some(([, { mailFrom }]) => asList(mailFrom).includes(sender))
          ? [sender]
          : [],
      );
      if (senders.length > 0)
        report(
          "needs-review",
          ["services", legacyOf(name)],
          `${name} no longer catches the mail of ${list(senders.map((sender) => `services.${sender}`))}. An earlier file doesn't show whether another mail server listed ${senders.length === 1 ? "it" : "them"} too.`,
          `If so, add ${list(senders)} to services.${other}.mailFrom.`,
        );
    }
    // Lando 4 only tells PHP services. The others got the address from the step above.
    const told = new Set<string>();
    for (const [name, server] of [...world.services].toReversed()) {
      const { mailFrom } = server;
      const patch = services.get(name) ?? {};
      const held = patch.mailFrom ?? below(name).mailFrom;
      if (!isMailServer(server) || patch.mailFrom === false) continue;
      const taken = asList(mailFrom)
        .map(String)
        .filter((sender) => told.has(sender));
      for (const sender of asList(mailFrom)) told.add(String(sender));
      if (taken.length > 0)
        report(
          "needs-review",
          ["services", legacyOf(name)],
          `Two mail servers catch the mail of ${taken.join(" and ")}. It went to the last one in Lando 3, and does here, so ${name} no longer does.`,
          `To use ${name} instead, list ${taken.join(" and ")} under services.${name}.mailFrom, and not on the other one.`,
        );
      const php = asList(mailFrom).filter((sender) => {
        if (taken.includes(String(sender))) return false;
        // Mailpit can only set up PHP in an image Lando made.
        const { build, image, type } = world.services.get(String(sender)) ?? {};
        return typeId(type) === "php" && image === undefined && mapping(build).context === undefined;
      });
      for (const sender of patch.mailFrom === undefined ? [] : asList(mailFrom).map(String))
        if (!world.services.has(sender))
          makeReport(provenance, undecided)(
            "needs-review",
            ["services", legacyOf(name)],
            `${name} should catch the mail of ${sender}, and no file converted so far has a service by that name.`,
            `If another file adds it, set MAIL_HOST: ${name} and MAIL_PORT under services.${sender}.environment there.`,
          );
      const listed = php.length === 0 ? false : php;
      const isDefault =
        held === undefined &&
        ![...world.services].some(([sender, { type }]) => typeId(type) === "php" && !php.includes(sender));
      if (isDefault) continue;
      if (patch.mailFrom === undefined)
        for (const [sender, { type: before }] of established) {
          const isNewPhp = typeId(before) !== "php" && typeId(world.services.get(sender)?.type) === "php";
          if (isNewPhp && !php.includes(sender))
            report(
              "needs-review",
              ["services", legacyOf(sender), "type"],
              `${sender} runs PHP now, and ${name} is not set up to catch its mail.`,
              `If it should be, add ${sender} to services.${name}.mailFrom.`,
            );
        }
      if (JSON.stringify(listed) !== JSON.stringify(held)) services.set(name, { ...patch, mailFrom: listed });
    }
    // An earlier file turned Composer off, and only this one brings the recipe's tasks that run it.
    if (
      establishedBelow?.recipeId === undefined &&
      established.get("appserver")?.composer === false &&
      (services.get("appserver")?.composer ?? false) === false
    )
      for (const [task, settings] of recipe?.tasks ?? [])
        if (tasks[task] === undefined && isAppserverComposerTask(settings)) tasks[task] = false;
    const followed = followChangedServices({
      services,
      tasks,
      routes: routed,
      events,
      eventsBelow: renameEvents(establishedBelow?.establishedEvents ?? {}, newNames),
      names: [...converted.keys()],
      effective: (name) => {
        const service = mergeService(below(name), services.get(name) ?? {});
        return Object.keys(service).length === 0 ? undefined : service;
      },
      isRemoved: (name) => {
        const legacy = authored[legacyOf(name)];
        return (legacy === null || legacy === false) && !isRecipeName(name);
      },
      isNamedHere: (name) => isUsedByOthers(legacyOf(name), authored),
      isConverted: (name) => established.has(name),
      isRemovedBelow: (name) =>
        !converted.has(name) &&
        (missing.has(name) || removedBelow.has(name) || establishedBelow?.services.has(name) === true),
      isReachedBelow,
      tasksBelow: new Map([...(recipe?.tasks ?? []), ...(inherited?.tasks ?? [])]),
      routesBelow: establishedBelow?.ownRoutes ?? {},
      slug: appSlug,
      serviceFacts,
      report: reportRoutes,
      reportUnsettled: makeReport(provenance, undecided),
      settingOf: (name, ...keys) => {
        const written = [...companions].find(([, companion]) => companion === name)?.[0] ?? legacyOf(name);
        return (
          [["services", written, ...keys], ["services", written], ["config"], ["recipe"]].find(
            (path) => provenance.occurrenceAt(path) !== undefined,
          ) ?? ["services", written]
        );
      },
    });
    reviewEarlierFiles({
      authored,
      config: mapping(doc.config),
      established: establishedBelow,
      frontends: [...(recipe?.nginxFrontends.get("appserver") ?? [])],
      services,
      removed: followed.removed,
      isRecipeName,
      isWritten: (path) => provenance.occurrenceAt(path) !== undefined,
      newName: (legacy) => renames.get(legacy) ?? legacy,
      report,
    });
    // Both read the ports that joining the files' settings left on a service.
    declareHttpListeners(followed.routes, services, reportRoutes, { external, serviceFacts });
    bindPortlessRouteDefaults(followed.routes, services, reportRoutes, { serviceFacts, external });
    const ownRoutes = new Map(Object.entries(followed.routes));
    for (const name of new Set([...ownRoutes.keys(), ...services.keys()])) {
      const addresses = asList(below(name).routes).filter(isDefaultRoute);
      const hasAddressElsewhere = [...converted.keys()].some(
        (other) =>
          other !== name &&
          !followed.removed.has(other) &&
          asList(mergeService(below(other), services.get(other) ?? {}).routes).some(isDefaultRoute),
      );
      // With via: cli an earlier file has no place for the recipe's address, and it went with the recipe's nginx.
      const isMissing =
        name === "appserver" &&
        (recipe?.hasRecipe === true || inherited?.hasRecipe === true) &&
        addresses.length === 0 &&
        !hasAddressElsewhere;
      const settled = withoutCliRoutes(name, mergeService(below(name), services.get(name) ?? {}), {
        below: inherited?.ownRoutes[name],
        own: ownRoutes.get(name),
        recipeAddress: isMissing || addresses.length > 0 ? `${appSlug}.lndo.site` : undefined,
      });
      if (settled === undefined) continue;
      if (settled.patch === undefined)
        ownRoutes.set(name, inherited?.ownRoutes[name] === undefined ? undefined : reset());
      else {
        const { routes, ...own } = services.get(name) ?? {};
        // Lando 3 sent the recipe's address to the command too. The app can have the same one of its own.
        const kept = !settled.keepsRecipeAddress
          ? routes
          : isMissing
            ? [{ hostname: DEFAULT_HOSTNAME }]
            : undefined;
        services.set(name, { ...own, ...settled.patch, ...(kept === undefined ? {} : { routes: kept }) });
        withoutAddress.delete(name);
      }
      report(
        "needs-review",
        [
          ["services", legacyOf(name), "via"],
          ["services", legacyOf(name)],
          ["proxy", legacyOf(name)],
        ].find((path) => provenance.occurrenceAt(path) !== undefined) ?? ["recipe"],
        settled.message,
        settled.remediation,
      );
    }
    for (const name of withoutAddress)
      makeReport(provenance, undecided)(
        "needs-review",
        ["services", name, "via"],
        `Lando 4 gives ${name} no address with via: cli, so the recipe's was removed.`,
        `If the command serves pages, set services.${name}.via to apache and services.${name}.port to its port, and add the address to services.${name}.routes.`,
      );
    const primary = lowerPrimary(primaryClaims, services, report);
    // A recipe may supply the service, so a routed name need not be written here.
    for (const name of new Set([...ownRoutes.keys(), ...services.keys()])) {
      const routes = ownRoutes.get(name);
      // A changed default address replaces the whole list, so it takes the routes from the files below along.
      if (routes === undefined && !isMergeDirective(services.get(name)?.routes)) continue;
      if (missing.has(name) || followed.removed.has(name)) continue;
      const known =
        services.has(name) || inherited?.services.has(name) === true || recipe?.services.has(name);
      if (known === true)
        services.set(
          name,
          withRoutes(services.get(name) ?? {}, routes, below(name), inherited?.ownRoutes[name]),
        );
      // An authored service that could not convert already has its own diagnostic.
      else if (!Object.hasOwn(authored, legacyOf(name)) || isAuthoredAway(name))
        makeReport(provenance, undecided)(
          legacyOf(name) === "appserver" ? "needs-review" : "dropped",
          ["proxy", legacyOf(name)],
          `proxy.${legacyOf(name)} names a service this app does not define, so its routes lead nowhere: ${addressesOf(asList(routes))}.`,
          legacyOf(name) === "appserver"
            ? `If a later MEAN recipe supplies the server, add the routes to services.${RENAMED_APPSERVER}.routes and check services.${RENAMED_APPSERVER}.port. Otherwise add the routes to the service that serves them.`
            : "If the app needs these routes, add them to the routes of the service that serves them.",
        );
    }
    if (view === finalView && serviceFacts.php?.phpExtensions !== undefined) convertedServices = services;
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
          ...(services.size + followed.removed.size === 0
            ? {}
            : {
                services: {
                  ...Object.fromEntries(services),
                  ...Object.fromEntries([...followed.removed].map((name) => [name, reset()])),
                },
              }),
          ...(Object.keys(tasks).length === 0 ? {} : { tooling: tasks }),
          ...(Object.keys(events).length === 0 ? {} : { events }),
          ...proxy.fragment,
          ...topLevel,
          ...(primary === undefined ? {} : { primary }),
        },
        missing,
      ),
    });
  }
  return {
    prefixes,
    diagnostics: dedupeDiagnostics([...diagnostics, ...undecided]),
    expectations: [...expectations.values()],
    convertedServices,
  };
};
