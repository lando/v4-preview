import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { withAppRootProvenance } from "@lando/landofile/provenance";
import type { LandofileFinalizeOverrides } from "@lando/landofile/service";
import { mapFailures } from "@lando/sdk/command-result";
import {
  GlobalAppError,
  GlobalServiceCapabilityError,
  GlobalServiceCollisionError,
  type StateStoreError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type LoadScopedLandofile,
  type ParsedPendingSite,
  type PluginManifest,
  ProviderCapabilities,
  ProviderId,
  type ServiceConfig,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  FileSystem,
  type GlobalAppPaths,
  GlobalAppService,
  PathsService,
  PluginRegistry,
  StateStore,
} from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { Cause, Context, Effect, Option, Result, Schema } from "effect";

import { ExcludedGlobalPrimaryTargets } from "../planner/primary-service.ts";
import { GlobalPluginManifests } from "../plugins/global-manifests.ts";
import { hostProviderId } from "../providers/host-provider.ts";
import {
  type GlobalServiceModuleLoader,
  type PendingGlobalServiceContribution,
  bundledFirstGlobalServiceLoader,
  defaultGlobalServiceModuleLoader,
} from "../services/bundled-global-service-loader.ts";
import { acquireLandofileReplacement, loadLandofileLayers } from "../services/landofile-live.ts";
import { resolveGlobalPlacement, selectGlobalCreateProvider, withGlobalMutation } from "./placement.ts";
import { renderGlobalDist } from "./service.ts";

export {
  type GlobalServiceModuleLoader,
  type PendingGlobalServiceContribution,
  defaultGlobalServiceModuleLoader,
};

const ContributionPolicy = Schema.Struct({
  defaultEnabled: Schema.Boolean,
  enabled: Schema.optionalKey(Schema.Boolean),
});
const PluginPolicy = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  contributions: Schema.Record(Schema.String, ContributionPolicy),
});
export const GlobalPolicy = Schema.Struct({
  revision: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  plugins: Schema.Record(Schema.String, PluginPolicy),
});
export type GlobalPolicy = typeof GlobalPolicy.Type;
export interface GlobalPolicyChange {
  readonly selectors: ReadonlyArray<string>;
  readonly all?: boolean;
  readonly enabled: boolean;
}
export const GLOBAL_POLICY_VERSION = 1;
export const emptyGlobalPolicy = (): GlobalPolicy => ({ revision: 0, plugins: {} });

const policyError = (cause: StateStoreError) =>
  new GlobalAppError({
    operation: "policy",
    message: "Unable to read or update global service policy.",
    remediation: storeErrorRemediation(
      cause,
      `Repair the policy document or permissions at ${cause.path ?? "global.config.yml"}, then retry.`,
    ),
    cause,
  });

const selectionError = (message: string) =>
  new GlobalAppError({
    operation: "policy",
    message,
    remediation:
      "Run `lando global:list` and select an exact contribution id or plugin package, or use --all.",
  });

export const globalPolicyBucket = Effect.fn("GlobalApp.policyBucket")(function* () {
  return yield* (yield* StateStore)
    .open({
      root: "userConf",
      key: "global.config.yml",
      schema: GlobalPolicy,
      version: GLOBAL_POLICY_VERSION,
      codec: {
        encode: (policy) => Bun.YAML.stringify(policy),
        decode: (raw) =>
          Schema.decodeUnknownSync(GlobalPolicy, { onExcessProperty: "error" })(
            Bun.YAML.parse(new TextDecoder().decode(raw)),
          ),
      },
      lock: "advisory",
      onCorrupt: "fail",
      default: emptyGlobalPolicy(),
    })
    .pipe(mapFailures(policyError));
});

export const readGlobalPolicy = Effect.fn("GlobalApp.readPolicy")(function* () {
  const bucket = yield* globalPolicyBucket();
  return (yield* bucket.exists.pipe(mapFailures(policyError)))
    ? ((yield* bucket.get.pipe(mapFailures(policyError))) ?? emptyGlobalPolicy())
    : emptyGlobalPolicy();
});

export const writeGlobalPolicy = Effect.fn("GlobalApp.writePolicy")(function* (
  next: GlobalPolicy,
  expectedRevision?: number,
) {
  const bucket = yield* globalPolicyBucket();
  return yield* bucket
    .mutate((current) => {
      const actualRevision = current?.revision ?? 0;
      if (expectedRevision !== undefined && actualRevision !== expectedRevision) {
        return Effect.fail(
          new GlobalAppError({
            operation: "policy",
            message: `Global policy changed concurrently (expected revision ${expectedRevision}, found ${actualRevision}).`,
            remediation: "Retry the command so it applies against the current global policy.",
          }),
        );
      }
      return Effect.succeed({ _tag: "Set" as const, value: next, result: next });
    })
    .pipe(mapFailures((cause) => (cause instanceof GlobalAppError ? cause : policyError(cause))));
});

export const globalContributionPolicy = (
  entry: PendingGlobalServiceContribution,
  policy: GlobalPolicy,
): { readonly enabled: boolean; readonly source: "default" | "plugin" | "contribution" } => {
  const owner = Object.hasOwn(policy.plugins, entry.plugin) ? policy.plugins[entry.plugin] : undefined;
  const item =
    owner && Object.hasOwn(owner.contributions, entry.contribution.id)
      ? owner.contributions[entry.contribution.id]
      : undefined;
  if (item?.enabled !== undefined) return { enabled: item.enabled, source: "contribution" };
  if (owner?.enabled !== undefined) return { enabled: owner.enabled, source: "plugin" };
  return {
    enabled: item?.defaultEnabled ?? entry.contribution.enabledByDefault !== false,
    source: "default",
  };
};

const sortedRecord = <A>(entries: Iterable<readonly [string, A]>): Record<string, A> =>
  Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b)));

const normalizePlugins = (plugins: GlobalPolicy["plugins"]): GlobalPolicy["plugins"] =>
  sortedRecord(
    Object.entries(plugins).map(
      ([plugin, v]) =>
        [
          plugin,
          {
            ...(v.enabled === undefined ? {} : { enabled: v.enabled }),
            contributions: sortedRecord(Object.entries(v.contributions)),
          },
        ] as const,
    ),
  );

export const prepareGlobalPolicy = Effect.fnUntraced(function* (
  policy: GlobalPolicy,
  contributions: ReadonlyArray<PendingGlobalServiceContribution>,
  change?: GlobalPolicyChange,
) {
  const plugins = new Map(
    Object.entries(policy.plugins).map(([p, v]) => [
      p,
      {
        ...(v.enabled === undefined ? {} : { enabled: v.enabled }),
        contributions: new Map(Object.entries(v.contributions)),
      },
    ]),
  );
  for (const { plugin, contribution } of contributions) {
    const owner = plugins.get(plugin) ?? { contributions: new Map() };
    if (!owner.contributions.has(contribution.id)) {
      owner.contributions.set(contribution.id, { defaultEnabled: contribution.enabledByDefault !== false });
    }
    plugins.set(plugin, owner);
  }
  const selectedPlugins = new Set<string>();
  const selectedEntries = new Map<string, { readonly plugin: string; readonly id: string }>();
  const keyOf = (e: { readonly plugin: string; readonly id: string }) => `${e.plugin}\0${e.id}`;
  const entriesFor = (p: string) =>
    [...(plugins.get(p)?.contributions.keys() ?? [])].map((id) => ({ plugin: p, id }));

  if (change !== undefined) {
    const selectors = [...new Set(change.selectors)];
    if ((change.all === true) === selectors.length > 0)
      return yield* Effect.fail(
        selectionError("Choose contribution/plugin selectors or --all, but not both."),
      );
    if (change.all) {
      for (const p of plugins.keys()) selectedPlugins.add(p);
    } else {
      for (const selector of selectors) {
        if (selector.trim() === "")
          return yield* Effect.fail(selectionError("A global service selector cannot be empty."));
        const byId = [...plugins.keys()].flatMap(entriesFor).filter((e) => e.id === selector);
        if (byId.length > 1)
          return yield* Effect.fail(
            selectionError(
              `Contribution id ${selector} has retained policies under multiple plugins; select its owning package.`,
            ),
          );
        if (plugins.has(selector)) {
          const pkg = entriesFor(selector);
          if (
            byId.length > 0 &&
            (pkg.length !== byId.length || pkg.some((e) => !byId.some((c) => keyOf(e) === keyOf(c))))
          )
            return yield* Effect.fail(
              selectionError(`Global selection ${selector} matches a plugin and a different contribution.`),
            );
          selectedPlugins.add(selector);
        } else if (byId[0] !== undefined) {
          selectedEntries.set(keyOf(byId[0]), byId[0]);
        } else {
          return yield* Effect.fail(
            selectionError(`No current contribution or retained plugin policy matches ${selector}.`),
          );
        }
      }
    }
    for (const plugin of selectedPlugins) {
      const owner = plugins.get(plugin);
      if (!owner) continue;
      owner.enabled = change.enabled;
      for (const [id, v] of owner.contributions) {
        owner.contributions.set(id, { defaultEnabled: v.defaultEnabled });
        selectedEntries.set(keyOf({ plugin, id }), { plugin, id });
      }
    }
    for (const entry of selectedEntries.values()) {
      if (selectedPlugins.has(entry.plugin)) continue;
      const owner = plugins.get(entry.plugin);
      const prev = owner?.contributions.get(entry.id);
      if (owner && prev) owner.contributions.set(entry.id, { ...prev, enabled: change.enabled });
    }
  }
  const nextPlugins = normalizePlugins(
    Object.fromEntries(
      [...plugins].map(([p, v]) => [
        p,
        {
          ...(v.enabled === undefined ? {} : { enabled: v.enabled }),
          contributions: Object.fromEntries(v.contributions),
        },
      ]),
    ),
  );
  const changed = JSON.stringify(nextPlugins) !== JSON.stringify(normalizePlugins(policy.plugins));
  if (changed && policy.revision === Number.MAX_SAFE_INTEGER) {
    return yield* Effect.fail(
      new GlobalAppError({
        operation: "policy",
        message: "Global service policy revision is exhausted.",
        remediation: "Repair the policy revision before applying another policy change.",
      }),
    );
  }
  return {
    policy: { revision: policy.revision + (changed ? 1 : 0), plugins: nextPlugins } satisfies GlobalPolicy,
    ids: [
      ...new Set(
        contributions
          .filter((e) => selectedEntries.has(keyOf({ plugin: e.plugin, id: e.contribution.id })))
          .map((e) => e.contribution.id),
      ),
    ].sort(),
    selections: [...selectedEntries.values()].sort(
      (a, b) => a.plugin.localeCompare(b.plugin) || a.id.localeCompare(b.id),
    ),
    plugins: [...selectedPlugins].sort(),
    changed,
  };
});

const CAPABILITY_KEYS = new Set(
  Object.keys(ProviderCapabilities.fields) as Array<keyof ProviderCapabilities>,
);
const capSatisfied = (caps: ProviderCapabilities, key: keyof ProviderCapabilities): boolean => {
  const v = caps[key];
  return typeof v === "boolean" ? v : typeof v === "string" ? v !== "none" : Array.isArray(v) && v.length > 0;
};
const fmtIds = (ids: ReadonlyArray<string>) => ids.map((id) => `\`${id}\``).join(", ");

export const collectGlobalServiceContributions = (
  manifests: ReadonlyArray<PluginManifest>,
): ReadonlyArray<PendingGlobalServiceContribution> =>
  manifests.flatMap((m) =>
    (m.contributes?.globalServices ?? []).map((contribution) => ({ contribution, plugin: m.name })),
  );

export const validateGlobalServiceContributions = (input: {
  readonly manifests?: ReadonlyArray<PluginManifest>;
  readonly contributions?: ReadonlyArray<PendingGlobalServiceContribution>;
  readonly providerCapabilities: ProviderCapabilities;
  readonly providerId: string;
}) => {
  const accepted: PendingGlobalServiceContribution[] = [];
  const rejected: GlobalServiceCapabilityError[] = [];
  for (const pending of input.contributions ?? collectGlobalServiceContributions(input.manifests ?? [])) {
    const missing = (pending.contribution.requires?.providerCapabilities ?? []).filter(
      (k) =>
        !CAPABILITY_KEYS.has(k as keyof ProviderCapabilities) ||
        !capSatisfied(input.providerCapabilities, k as keyof ProviderCapabilities),
    );
    if (missing.length === 0) accepted.push(pending);
    else {
      const list = fmtIds(missing);
      rejected.push(
        new GlobalServiceCapabilityError({
          message: `Global service ${pending.contribution.id} requires provider capabilities ${list} which provider ${input.providerId} does not advertise.`,
          id: pending.contribution.id,
          plugin: pending.plugin,
          missing,
          providerId: input.providerId,
          remediation: `Global service \`${pending.contribution.id}\` requires provider capabilities ${list}, but host provider \`${input.providerId}\` does not advertise them. Select a compatible host provider with \`lando setup --provider=<id>\`, or disable the contribution with \`lando global:disable ${pending.contribution.id}\` if your applications no longer require it.`,
        }),
      );
    }
  }
  return { accepted, rejected };
};

const uniqueContributions = (contributions: ReadonlyArray<PendingGlobalServiceContribution>) => {
  const byId = new Map<string, PendingGlobalServiceContribution>();
  const owners = new Map<string, Set<string>>();
  for (const entry of contributions) {
    byId.set(entry.contribution.id, entry);
    const set = owners.get(entry.contribution.id);
    if (set === undefined) owners.set(entry.contribution.id, new Set([entry.plugin]));
    else set.add(entry.plugin);
  }
  const dup = [...owners.entries()].filter(([, s]) => s.size > 1).sort(([a], [b]) => a.localeCompare(b))[0];
  if (dup !== undefined) {
    const plugins = [...dup[1]].sort((a, b) => a.localeCompare(b));
    return Effect.fail(
      new GlobalServiceCollisionError({
        message: `Global service id ${dup[0]} is contributed by multiple plugins: ${fmtIds(plugins)}.`,
        id: dup[0],
        plugins,
        remediation: `Uninstall one of ${fmtIds(plugins)} so only one plugin contributes global service ${dup[0]}.`,
      }),
    );
  }
  return Effect.succeed(
    [...byId.values()].sort((a, b) => a.contribution.id.localeCompare(b.contribution.id)),
  );
};

export const resolveGlobalServiceContributions = (manifests: ReadonlyArray<PluginManifest>) =>
  uniqueContributions(collectGlobalServiceContributions(manifests));

const ContributionFields = {
  id: Schema.String,
  plugin: Schema.String,
  source: Schema.Literals(["default", "plugin", "contribution"]),
  capabilitySource: Schema.Literals(["declared", "runtime", "unavailable"]),
  reasons: Schema.Array(Schema.String),
  requiredServices: Schema.Array(Schema.String),
  dependencyEvidence: Schema.Literals(["resolved", "unavailable"]),
  summary: Schema.optionalKey(Schema.String),
  commands: Schema.Array(Schema.String),
};
export const GlobalContributionStateSchema = Schema.Union([
  Schema.Struct({ ...ContributionFields, enabled: Schema.Literal(false), state: Schema.Literal("disabled") }),
  Schema.Struct({
    ...ContributionFields,
    enabled: Schema.Literal(true),
    state: Schema.Literals(["enabled", "blocked", "unverified"]),
  }),
]);
export type GlobalContributionState = typeof GlobalContributionStateSchema.Type;
export interface GlobalResolutionIssue {
  readonly id: string;
  readonly kind: "module" | "conflict" | "dependency" | "cycle";
  readonly cause: GlobalAppError;
}
export interface GlobalResolution {
  readonly policy: GlobalPolicy;
  readonly contributions: ReadonlyArray<PendingGlobalServiceContribution>;
  readonly entries: ReadonlyArray<GlobalContributionState>;
  readonly composableServices: Record<string, ServiceConfig>;
  readonly directlyExcludedIds: ReadonlyArray<string>;
  readonly services: Record<string, ServiceConfig>;
  readonly excludedIds: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<GlobalResolutionIssue>;
}
export interface EffectiveGlobalServices {
  readonly services: Record<string, ServiceConfig>;
  readonly excludedIds: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<GlobalResolutionIssue>;
  readonly reasons: Readonly<Record<string, ReadonlyArray<string>>>;
}

const graphErr = (message: string, remediation: string) =>
  new GlobalAppError({ operation: "resolution", message, remediation });

const isPendingDepSite = (site: ParsedPendingSite, id: string, index?: number) =>
  site.path.length === 5 &&
  site.path[0] === "services" &&
  site.path[1] === id &&
  site.path[2] === "depends_on" &&
  (index === undefined ? typeof site.path[3] === "number" : site.path[3] === index) &&
  site.path[4] === "service";

const requiredDepsOf = (id: string, cfg: ServiceConfig, pending: ReadonlyArray<ParsedPendingSite> = []) =>
  [
    ...new Set(
      (cfg.depends_on ?? [])
        .filter((d, i) => d.required !== false && !pending.some((s) => isPendingDepSite(s, id, i)))
        .map((d) => String(d.service)),
    ),
  ].sort();

const evaluateDeps = (
  services: Readonly<Record<string, ServiceConfig>>,
  unavailable: ReadonlyMap<string, boolean>,
  requireKnown: boolean,
  pending: ReadonlyArray<ParsedPendingSite> = [],
): EffectiveGlobalServices => {
  const configs = new Map(Object.entries(services));
  const req = new Map([...configs].map(([id, cfg]) => [id, requiredDepsOf(id, cfg, pending)]));
  const excluded = new Set(unavailable.keys());
  const invalid = new Set([...unavailable].filter(([, bad]) => bad).map(([id]) => id));
  const errors: GlobalResolutionIssue[] = [];
  const reasons = new Map<string, ReadonlyArray<string>>();
  const visited = new Set<string>();

  const dfs = (id: string, path: ReadonlyArray<string>): void => {
    const at = path.indexOf(id);
    if (at >= 0) {
      const cycle = path.slice(at);
      for (const m of cycle) {
        if (errors.some((e) => e.id === m && e.kind === "cycle")) continue;
        excluded.add(m);
        invalid.add(m);
        reasons.set(m, [`dependency-cycle:${cycle.join(",")}`]);
        errors.push({
          id: m,
          kind: "cycle",
          cause: graphErr(
            `Global services have a required dependency cycle: ${cycle.join(" -> ")}.`,
            "Remove the required dependency cycle from the effective service configuration.",
          ),
        });
      }
      return;
    }
    if (visited.has(id)) return;
    for (const dep of req.get(id) ?? []) if (configs.has(dep)) dfs(dep, [...path, id]);
    visited.add(id);
  };
  for (const id of configs.keys()) dfs(id, []);

  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, deps] of req) {
      const missing = deps.filter((d) => excluded.has(d) || (requireKnown && !configs.has(d)));
      if (missing.length === 0) continue;
      if (!excluded.has(id)) {
        excluded.add(id);
        reasons.set(
          id,
          missing.map((d) => `dependency-unavailable:${d}`),
        );
        changed = true;
      }
      const bad = missing.filter(
        (d) => invalid.has(d) || (requireKnown && !configs.has(d) && !unavailable.has(d)),
      );
      if (!invalid.has(id) && bad.length > 0) {
        invalid.add(id);
        errors.push({
          id,
          kind: "dependency",
          cause: graphErr(
            `Global service ${id} requires unavailable service(s): ${bad.join(", ")}.`,
            `Enable or provide the required services, change the authored dependencies, or disable ${id}.`,
          ),
        });
        changed = true;
      }
    }
  }
  return {
    services: Object.fromEntries([...configs].filter(([id]) => !excluded.has(id))),
    excludedIds: [...excluded].sort(),
    errors,
    reasons: Object.fromEntries(reasons),
  };
};

export const resolveEffectiveGlobalServices = (
  resolution: GlobalResolution,
  services: Readonly<Record<string, ServiceConfig>>,
  pending: ReadonlyArray<ParsedPendingSite> = [],
): EffectiveGlobalServices => {
  const direct = new Set(resolution.directlyExcludedIds);
  const unavailable = new Map(
    resolution.entries
      .filter((r) => direct.has(r.id))
      .map(
        (r) =>
          [
            r.id,
            r.state === "disabled" ||
              resolution.errors.some((i) => i.id === r.id && (i.kind === "module" || i.kind === "conflict")),
          ] as const,
      ),
  );
  return evaluateDeps(
    Object.fromEntries(Object.entries(services).filter(([id]) => !direct.has(id))),
    unavailable,
    true,
    pending,
  );
};

export const projectEffectiveGlobalResolution = (
  resolution: GlobalResolution,
  services: Readonly<Record<string, ServiceConfig>>,
  pending: ReadonlyArray<ParsedPendingSite> = [],
): GlobalResolution => {
  const eff = resolveEffectiveGlobalServices(resolution, services, pending);
  const direct = new Set(resolution.directlyExcludedIds);
  const admitted = new Set(Object.keys(eff.services));
  const entries = resolution.entries.map((row): GlobalContributionState => {
    if (!row.enabled || direct.has(row.id)) return row;
    const cfg = Object.hasOwn(services, row.id) ? services[row.id] : undefined;
    const hasPending = pending.some((s) => isPendingDepSite(s, row.id));
    return {
      ...row,
      state: admitted.has(row.id) ? "enabled" : "blocked",
      reasons: [
        ...(admitted.has(row.id) ? [] : (eff.reasons[row.id] ?? ["configuration-absent"])),
        ...(hasPending ? ["dependency-pending"] : []),
      ],
      requiredServices: cfg === undefined ? [] : requiredDepsOf(row.id, cfg),
      dependencyEvidence: hasPending ? "unavailable" : "resolved",
    };
  });
  return {
    ...resolution,
    entries,
    services: eff.services,
    excludedIds: [
      ...new Set([...eff.excludedIds, ...entries.filter((r) => r.state !== "enabled").map((r) => r.id)]),
    ].sort(),
    errors: [...resolution.errors.filter((i) => i.kind === "module" || i.kind === "conflict"), ...eff.errors],
  };
};

const firstMatchingIssue = (
  errors: ReadonlyArray<GlobalResolutionIssue>,
  ids?: ReadonlyArray<string>,
  directOnly = false,
) => {
  const selected = ids === undefined ? undefined : new Set(ids);
  const issue = errors.find(
    (e) =>
      (selected === undefined || selected.has(e.id)) &&
      (!directOnly || e.kind === "module" || e.kind === "conflict"),
  );
  return issue === undefined ? Effect.void : Effect.fail(issue.cause);
};

export const assertGlobalResolution = (
  resolution: GlobalResolution,
  ids?: ReadonlyArray<string>,
  options: { readonly directOnly?: boolean } = {},
) => firstMatchingIssue(resolution.errors, ids, options.directOnly === true);

export const assertEffectiveGlobalServices = (
  resolution: GlobalResolution,
  services: Readonly<Record<string, ServiceConfig>>,
  ids?: ReadonlyArray<string>,
  pending: ReadonlyArray<ParsedPendingSite> = [],
) => firstMatchingIssue(resolveEffectiveGlobalServices(resolution, services, pending).errors, ids);

export const resolveGlobalServices = Effect.fn("GlobalServices.resolve")(function* (input: {
  readonly manifests?: ReadonlyArray<PluginManifest>;
  readonly contributions?: ReadonlyArray<PendingGlobalServiceContribution>;
  readonly policy: GlobalPolicy;
  readonly providerCapabilities?: ProviderCapabilities;
  readonly capabilitySource?: "declared" | "runtime";
  readonly providerId: string;
  readonly loadServiceConfig: GlobalServiceModuleLoader["load"];
}): Effect.fn.Return<GlobalResolution, GlobalServiceCollisionError> {
  const contributions = yield* uniqueContributions(
    input.contributions ?? collectGlobalServiceContributions(input.manifests ?? []),
  );
  type MutableRow<T = GlobalContributionState> = { -readonly [K in keyof T]: T[K] };
  const rows = new Map<string, MutableRow>();
  const configs = new Map<string, ServiceConfig>();
  const errors: GlobalResolutionIssue[] = [];
  const capSrc =
    input.providerCapabilities === undefined ? "unavailable" : (input.capabilitySource ?? "runtime");

  for (const entry of contributions) {
    const pref = globalContributionPolicy(entry, input.policy);
    const row: MutableRow = {
      id: entry.contribution.id,
      plugin: entry.plugin,
      ...pref,
      ...(pref.enabled
        ? { enabled: true, state: "enabled" as const }
        : { enabled: false, state: "disabled" as const }),
      capabilitySource: capSrc,
      reasons: pref.enabled ? [] : ["policy-disabled"],
      requiredServices: [],
      dependencyEvidence: "unavailable",
      commands: [...(entry.contribution.commands ?? [])],
      ...(entry.contribution.summary === undefined ? {} : { summary: entry.contribution.summary }),
    };
    rows.set(row.id, row);
    if (!row.enabled) continue;
    const reqs = entry.contribution.requires?.providerCapabilities ?? [];
    if (reqs.length > 0 && input.providerCapabilities === undefined) {
      row.state = "unverified";
      row.reasons = reqs.map((c) => `capability-unverified:${c}`);
    } else if (input.providerCapabilities !== undefined) {
      const missing =
        validateGlobalServiceContributions({
          contributions: [entry],
          providerCapabilities: input.providerCapabilities,
          providerId: input.providerId,
        }).rejected[0]?.missing ?? [];
      if (missing.length > 0) {
        row.state = "blocked";
        row.reasons = missing.map((c) => `capability-missing:${c}`);
      }
    }
  }

  for (const entry of contributions) {
    const row = rows.get(entry.contribution.id);
    if (row?.enabled !== true) continue;
    for (const conflict of entry.contribution.conflicts ?? []) {
      const other = rows.get(conflict);
      if (other?.enabled !== true) continue;
      for (const [target, peer] of [
        [row, conflict],
        [other, row.id],
      ] as const) {
        target.state = "blocked";
        target.reasons = [...new Set([...target.reasons, `conflict:${peer}`])];
        if (!errors.some((i) => i.id === target.id && i.kind === "conflict")) {
          errors.push({
            id: target.id,
            kind: "conflict",
            cause: graphErr(
              `Global contribution ${row.id} conflicts with enabled contribution ${conflict}.`,
              `Disable ${row.id} or ${conflict} before enabling this combination.`,
            ),
          });
        }
      }
    }
  }

  for (const entry of contributions) {
    const row = rows.get(entry.contribution.id);
    if (row?.state !== "enabled") continue;
    const loaded = yield* Effect.result(Effect.suspend(() => input.loadServiceConfig(entry))).pipe(
      Effect.catchCauseIf(
        (cause) => Cause.hasDies(cause) && !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.succeed(
            Result.fail(
              new GlobalAppError({
                operation: "regenerateDist",
                message: `Global contribution ${row.id} module failed unexpectedly.`,
                remediation: `Repair the service module in ${row.plugin}, then retry.`,
                cause,
              }),
            ),
          ),
      ),
    );
    if (loaded._tag === "Failure") {
      row.state = "blocked";
      row.reasons = ["module-error"];
      errors.push({ id: row.id, kind: "module", cause: loaded.failure });
    } else {
      configs.set(row.id, loaded.success);
      row.dependencyEvidence = "resolved";
      row.requiredServices = requiredDepsOf(row.id, loaded.success);
    }
  }

  const directlyExcludedIds = [...rows.values()]
    .filter((r) => r.state !== "enabled")
    .map((r) => r.id)
    .sort();
  const composableServices = Object.fromEntries(configs);
  const graph = evaluateDeps(
    composableServices,
    new Map(
      [...rows.values()]
        .filter((r) => r.state !== "enabled")
        .map((r) => [r.id, r.state === "disabled" || errors.some((i) => i.id === r.id)] as const),
    ),
    false,
  );
  errors.push(...graph.errors);
  for (const [id, reasons] of Object.entries(graph.reasons)) {
    const row = rows.get(id);
    if (row?.enabled === true) {
      row.state = "blocked";
      row.reasons = reasons;
    }
  }
  const entries = [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    policy: input.policy,
    contributions,
    entries,
    composableServices,
    directlyExcludedIds,
    services: Object.fromEntries(
      entries.flatMap((r) => {
        if (r.state !== "enabled") return [];
        const cfg = configs.get(r.id);
        return cfg === undefined ? [] : ([[r.id, cfg]] as const);
      }),
    ),
    excludedIds: entries.filter((r) => r.state !== "enabled").map((r) => r.id),
    errors,
  };
});

export const materializeGlobalServices = Effect.fnUntraced(function* (input: {
  readonly manifests: ReadonlyArray<PluginManifest>;
  readonly providerCapabilities?: ProviderCapabilities;
  readonly providerId: string;
  readonly loadServiceConfig: GlobalServiceModuleLoader["load"];
  readonly policy?: GlobalPolicy;
}) {
  const resolution = yield* resolveGlobalServices({ ...input, policy: input.policy ?? emptyGlobalPolicy() });
  yield* assertGlobalResolution(resolution);
  return resolution.services;
});

const RuntimeGlobalCapabilities = Context.Reference<
  { readonly providerId: string; readonly capabilities: ProviderCapabilities } | undefined
>("@lando/engine/RuntimeGlobalCapabilities", { defaultValue: () => undefined });

export const withGlobalResolutionCapabilities = <A, E, R>(
  providerId: string,
  capabilities: ProviderCapabilities,
  body: Effect.Effect<A, E, R>,
) => body.pipe(Effect.provideService(RuntimeGlobalCapabilities, { providerId, capabilities }));

export const withGlobalPrimaryExclusions = <A, E, R>(
  resolution: GlobalResolution,
  body: Effect.Effect<A, E, R>,
) => {
  const absent = new Set(
    resolution.entries.filter(({ reasons }) => reasons.includes("configuration-absent")).map(({ id }) => id),
  );
  return body.pipe(
    Effect.provideService(
      ExcludedGlobalPrimaryTargets,
      resolution.excludedIds.filter((id) => !absent.has(id)),
    ),
  );
};

export const readGlobalResolution = Effect.fn("GlobalApp.readResolution")(function* (
  options: {
    readonly policy?: GlobalPolicy;
    readonly providerCapabilities?: ProviderCapabilities;
    readonly providerId?: string;
    readonly loadServiceConfig?: GlobalServiceModuleLoader["load"];
  } = {},
) {
  const registry = yield* PluginRegistry;
  const paths = yield* PathsService;
  const globalManifests = yield* Effect.serviceOption(GlobalPluginManifests);
  const manifests = Option.isSome(globalManifests) ? yield* globalManifests.value.list : yield* registry.list;
  const policy = options.policy ?? (yield* readGlobalPolicy());
  const providerId = options.providerId ?? (yield* hostProviderId);
  const runtime = yield* RuntimeGlobalCapabilities;
  const runtimeCaps =
    options.providerCapabilities ?? (runtime?.providerId === providerId ? runtime.capabilities : undefined);
  const capabilities =
    runtimeCaps ?? registry.declaredProviderCapabilities?.(ProviderId.make(providerId), paths.platform);
  return yield* resolveGlobalServices({
    manifests,
    policy,
    providerId,
    ...(capabilities === undefined
      ? {}
      : {
          providerCapabilities: capabilities,
          capabilitySource: runtimeCaps === undefined ? ("declared" as const) : ("runtime" as const),
        }),
    loadServiceConfig: options.loadServiceConfig ?? bundledFirstGlobalServiceLoader.load,
  });
});

export const globalLandofileOverrides = Effect.gen(function* () {
  const provider = yield* hostProviderId;
  const resolution = yield* readGlobalResolution({ providerId: provider });
  return {
    name: "global",
    provider,
    excludedServices: resolution.directlyExcludedIds,
  } satisfies LandofileFinalizeOverrides;
});

const admitLandofile = Effect.fnUntraced(function* (
  root: AbsolutePath,
  landofile: LoadScopedLandofile,
  resolution: GlobalResolution,
  services?: ReadonlyArray<string>,
  deferDependencyErrors = false,
) {
  const effective = projectEffectiveGlobalResolution(
    resolution,
    landofile.document.services ?? {},
    landofile.pendingSites,
  );
  const issue = effective.errors.find(
    (e) => (e.kind === "dependency" || e.kind === "cycle") && (!services?.length || services.includes(e.id)),
  );
  if (issue !== undefined && !deferDependencyErrors) return yield* Effect.fail(issue.cause);
  const excluded = new Set(effective.excludedIds);
  return {
    landofile: withAppRootProvenance(
      {
        ...landofile,
        document: { ...landofile.document, services: effective.services },
        pendingSites: landofile.pendingSites.filter(
          (s) => s.path[0] !== "services" || !excluded.has(String(s.path[1])),
        ),
      },
      root,
    ),
    resolution: effective,
    dependencyError: issue?.cause,
  };
});

export const compileGlobalCandidate = Effect.fn("GlobalApp.compileCandidate")(function* (
  resolution: GlobalResolution,
  providerId: string,
  services?: ReadonlyArray<string>,
  options: { readonly deferDependencyErrors?: boolean } = {},
) {
  const paths = yield* (yield* GlobalAppService).paths;
  const content = renderGlobalDist(resolution.composableServices);
  const replacement = yield* acquireLandofileReplacement(
    { appRoot: paths.root, targetFile: paths.distLandofile, content },
    {
      name: "global",
      provider: ProviderId.make(providerId),
      excludedServices: resolution.directlyExcludedIds,
    },
  );
  const admitted = yield* admitLandofile(
    paths.root,
    replacement.landofile,
    resolution,
    services,
    options.deferDependencyErrors === true,
  );
  return {
    paths,
    content,
    ...admitted,
    verify: replacement.verify,
    publishIncludes: replacement.publishIncludes,
  };
});

export const readGlobalLandofile = Effect.fn("GlobalApp.readLandofile")(function* (
  options: { readonly resolution?: GlobalResolution; readonly services?: ReadonlyArray<string> } = {},
) {
  const paths = yield* (yield* GlobalAppService).paths;
  if (!(yield* (yield* FileSystem).exists(paths.distLandofile)))
    return { materialized: false as const, paths };
  const resolution = options.resolution ?? (yield* readGlobalResolution());
  const landofile = yield* loadLandofileLayers(paths.root, paths.userLandofile, {
    name: "global",
    provider: yield* hostProviderId,
    excludedServices: resolution.directlyExcludedIds,
  });
  return {
    materialized: true as const,
    paths,
    ...(yield* admitLandofile(paths.root, landofile, resolution, options.services)),
  };
});

export const GlobalDistResultSchema = Schema.Struct({
  path: AbsolutePath,
  status: Schema.Literals(["created", "updated", "unchanged"]),
  serviceIds: Schema.Array(Schema.String),
});
export const GlobalInstallResultSchema = Schema.Struct({
  paths: Schema.Struct({ root: AbsolutePath, distLandofile: AbsolutePath, userLandofile: AbsolutePath }),
  dist: GlobalDistResultSchema,
  userLandofileCreated: Schema.Boolean,
});
export type GlobalInstallResult = typeof GlobalInstallResultSchema.Type;
export interface GlobalInstallOptions {
  readonly services?: ReadonlyArray<string>;
}

const planGlobalLandofile = (
  paths: GlobalAppPaths,
  landofile: LoadScopedLandofile,
  resolution: GlobalResolution,
  providerId: ProviderId,
  capabilities: ProviderCapabilities,
) =>
  Effect.flatMap(AppPlanner, (planner) =>
    withDiscoveryCwd(
      paths.root,
      withGlobalPrimaryExclusions(
        resolution,
        planner.plan(landofile, {
          kind: "global",
          capabilities: { placed: { provider: providerId, capabilities } },
        }),
      ),
    ),
  );

const installPrepared = Effect.fn("GlobalApp.installPrepared")(
  function* (options: GlobalInstallOptions = {}) {
    const globalApp = yield* GlobalAppService;
    const { providerId, provider } = yield* selectGlobalCreateProvider();
    const current = yield* readGlobalResolution({ providerId, providerCapabilities: provider.capabilities });
    const prepared = yield* prepareGlobalPolicy(current.policy, current.contributions);
    const resolved = prepared.changed ? { ...current, policy: prepared.policy } : current;
    yield* assertGlobalResolution(resolved, options.services?.length ? options.services : undefined, {
      directOnly: true,
    });
    const candidate = yield* compileGlobalCandidate(resolved, providerId, options.services);
    if (prepared.changed) yield* writeGlobalPolicy(prepared.policy, current.policy.revision);
    const dist = yield* globalApp.regenerateDist({
      services: resolved.composableServices,
      content: candidate.content,
    });
    const user = yield* globalApp.ensureUserLandofile;
    yield* candidate.publishIncludes;
    return {
      candidate,
      providerId,
      providerCapabilities: provider.capabilities,
      result: {
        paths: yield* globalApp.paths,
        dist,
        userLandofileCreated: user.created,
      } satisfies GlobalInstallResult,
    };
  },
  (effect, _options: GlobalInstallOptions = {}) => withGlobalMutation(effect),
);

export const globalInstall = Effect.fn("GlobalApp.install")((options: GlobalInstallOptions = {}) =>
  installPrepared(options).pipe(Effect.map(({ result }) => result)),
);

export const installAndLoadGlobalPlan = Effect.fn("GlobalApp.installAndLoadPlan")(
  function* (options: GlobalInstallOptions = {}) {
    const { candidate, providerId, providerCapabilities } = yield* installPrepared(options);
    const plan = yield* planGlobalLandofile(
      candidate.paths,
      candidate.landofile,
      candidate.resolution,
      providerId,
      providerCapabilities,
    );
    return { materialized: true as const, paths: candidate.paths, landofile: candidate.landofile, plan };
  },
  (effect, _options: GlobalInstallOptions = {}) => withGlobalMutation(effect),
);

export type LoadGlobalPlanResult =
  | { readonly materialized: false; readonly paths: GlobalAppPaths }
  | {
      readonly materialized: true;
      readonly paths: GlobalAppPaths;
      readonly landofile: LoadScopedLandofile;
      readonly plan: AppPlan;
    };

export const loadGlobalPlan = Effect.fnUntraced(function* (
  options: { readonly services?: ReadonlyArray<string> } = {},
) {
  const { providerId, provider } = yield* selectGlobalCreateProvider();
  const loaded = yield* withGlobalResolutionCapabilities(
    providerId,
    provider.capabilities,
    readGlobalLandofile(options),
  );
  if (!loaded.materialized) return loaded;
  const plan = yield* planGlobalLandofile(
    loaded.paths,
    loaded.landofile,
    loaded.resolution,
    providerId,
    provider.capabilities,
  );
  return { materialized: true as const, paths: loaded.paths, landofile: loaded.landofile, plan };
});

export const loadObservedGlobalPlan = Effect.fn("GlobalApp.loadObservedPlan")(function* () {
  const paths = yield* (yield* GlobalAppService).paths;
  const { plan } = yield* resolveGlobalPlacement();
  return plan !== undefined ? { materialized: true as const, paths, plan } : yield* loadGlobalPlan();
});

export type LoadGlobalPlanError = Effect.Error<ReturnType<typeof loadGlobalPlan>>;
export type LoadGlobalPlanServices = Effect.Services<ReturnType<typeof loadGlobalPlan>>;
export type LoadObservedGlobalPlanError = Effect.Error<ReturnType<typeof loadObservedGlobalPlan>>;
