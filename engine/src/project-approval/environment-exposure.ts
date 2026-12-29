import { environmentApproval, secretReferenceApproval } from "@lando/landofile/approval-text";
import { sitesUnder } from "@lando/landofile/compiled-sites";
import {
  type EnvironmentRead,
  expressionEnvironmentNames,
  projectEnvironmentReads,
} from "@lando/landofile/environment-dependencies";
import { provenanceOf } from "@lando/landofile/provenance";
import { expressionScopeMembers } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  hasConfiguredProxy,
  parseProxyUrl,
  proxyEnvironmentNames,
  proxyUrlWithHost,
  proxyVariables,
} from "@lando/sdk/network-trust";
import {
  type AppPlan,
  type AppPlanBase,
  LandofileLayer,
  type LandofileShape,
  type LoadScopedLandofile,
  type SecretFileSource,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { effectiveToolingForPlan } from "../planner/effective-tooling.ts";
import { invocationAuthorityForPlan } from "../planner/invocation-authority.ts";
import { HOST_INTERNAL_ALIAS } from "../subsystems/networking.ts";
import { type DeclaredExposure, type ExposureInput, atPath, declaredAt } from "./exposure-facts.ts";

export const isHostOnlyTask = (task: NonNullable<LandofileShape["tooling"]>[string], fallback?: string) => {
  const service = task.service ?? fallback;
  return (
    (task.cmd === undefined || service === ":host") &&
    (task.cmds ?? []).every(
      (step) => (typeof step === "string" ? service : (step.service ?? service)) === ":host",
    ) &&
    Object.values(task.vars ?? {}).every(
      (variable) =>
        typeof variable !== "object" || !("sh" in variable) || (variable.service ?? service) === ":host",
    )
  );
};

/**
 * Whether the project's containers may get what stands at `path`. The approval of a host-only task or step
 * covers its text, and a default or a secret counts only once something gets it.
 */
const readsOutsideHostCode = (
  { landofile: { document }, plan, tasks = plan && effectiveToolingForPlan(plan) }: ExposureInput,
  path: ValidationIssuePath,
): boolean => {
  const [section, id, index] = path;
  const { service } = document.toolingDefaults ?? {};
  if (section === "secrets") return grantedSecrets(document).has(id);
  if (section === "toolingDefaults")
    return Object.entries(tasks ?? document.tooling ?? {}).some(
      ([name, task]) =>
        !isHostOnlyTask(task, service) && atPath(document.tooling?.[name], path.slice(1, 3)) === undefined,
    );
  if (section === "tooling" && typeof id === "string") {
    const task = document.tooling?.[id];
    if (task !== undefined && isHostOnlyTask(task, service)) return false;
  }
  if (section === "events" && typeof id === "string" && typeof index === "number") {
    const step = Object.entries(document.events ?? {}).find(([name]) => name === id)?.[1][index];
    if (typeof step === "object" && "service" in step && step.service === ":host") return false;
  }
  return true;
};

export const environmentExposure = ({ name, source }: EnvironmentRead): DeclaredExposure => ({
  ...environmentApproval({ name, source }),
  layer: source.layer,
  composedPath: source.path,
  scope: `environment:${name}`,
  parts: [{ content: name }],
});

/** The names of the top-level secrets that a service or its image build is given. */
const grantedSecrets = ({ services }: LandofileShape): ReadonlySet<unknown> =>
  new Set(
    Object.values(services ?? {})
      .flatMap(({ secrets = [], build }) => [
        ...secrets,
        ...(typeof build === "object" ? (build.secrets ?? []) : []),
      ])
      .map((grant) => (typeof grant === "object" && "source" in grant ? grant.source : grant)),
  );

const secretReads = (input: ExposureInput | { readonly plan: AppPlanBase }, file: string) => {
  const variables =
    "landofile" in input
      ? Object.entries(input.landofile.document.secrets ?? {}).flatMap(([name, { environment }]) =>
          environment !== undefined && grantedSecrets(input.landofile.document).has(name)
            ? [{ name, variable: environment }]
            : [],
        )
      : Object.values(input.plan.services).flatMap(({ secretFiles = [], buildSecrets = [] }) =>
          [...secretFiles, ...buildSecrets].flatMap(({ name, source }) =>
            source.kind === "environment" ? [{ name, variable: source.variable }] : [],
          ),
        );
  return variables.map(({ name, variable }) => ({
    name: variable,
    source: declaredAt(input, file, ["secrets", name, "environment"]),
  }));
};

interface SecretUse {
  readonly reference: string;
  readonly path: ValidationIssuePath;
}

/** Every secret reference that a resolved value holds, and where. */
export const referencesIn = (value: unknown, path: ValidationIssuePath = []): readonly SecretUse[] => {
  if (Array.isArray(value)) return value.flatMap((entry, index) => referencesIn(entry, [...path, index]));
  if (!isPlainRecord(value)) return [];
  if (value._tag === "SecretRef" && typeof value.reference === "string")
    return [{ reference: value.reference, path }];
  if (value._tag === "BoundText" && Array.isArray(value.parts))
    return value.parts.flatMap((part) =>
      isPlainRecord(part) && typeof part.reference === "string" ? [{ reference: part.reference, path }] : [],
    );
  return Object.entries(value).flatMap(([key, entry]) => referencesIn(entry, [...path, key]));
};

type SecretPlace = ReturnType<typeof declaredAt>;

const secretReferenceExposures = (
  uses: readonly { readonly reference: string; readonly at: SecretPlace }[],
): readonly DeclaredExposure[] =>
  uses
    .filter(({ reference }, index) => uses.findIndex((use) => use.reference === reference) === index)
    .map(({ reference, at }) => ({
      ...secretReferenceApproval(reference, at),
      ...at,
      scope: `secret-reference:${reference}`,
      parts: [{ content: reference }],
    }));

/** Every secret reference in a project's configuration, whether or not anything uses it. */
export const secretUses = ({ document, pendingSites }: LoadScopedLandofile): readonly SecretUse[] => [
  ...referencesIn(document),
  ...pendingSites.flatMap(({ path, template }) =>
    [
      ...template.segments.flatMap((part) => (part.kind === "SecretRefSegment" ? [part.name] : [])),
      ...expressionScopeMembers(template, "secrets").members,
    ].map((reference): SecretUse => ({ reference, path })),
  ),
];

const usedSecretReferences = (input: ExposureInput, file: string) =>
  secretReferenceExposures(
    secretUses(input.landofile)
      .filter(({ path }) => readsOutsideHostCode(input, path))
      .map(({ reference, path }) => ({ reference, at: declaredAt(input, file, path) })),
  );

/** A recorded plan still names the secrets of its services and of the tasks and steps it can run. */
const recordedSecretReferences = (
  plan: AppPlanBase & { readonly events?: AppPlan["events"] },
  file: string,
) => {
  const values = (grants: readonly { readonly source: SecretFileSource }[] = []) =>
    grants.map(({ source }) => (source.kind === "value" ? source.value : undefined));
  const services = Object.fromEntries(
    Object.entries(plan.services).map(([name, { secretFiles, buildSecrets, ...service }]) => [
      name,
      { ...service, secrets: values(secretFiles), build: { secrets: values(buildSecrets) } },
    ]),
  );
  const tooling = Object.fromEntries(
    Object.entries(effectiveToolingForPlan(plan) ?? {}).filter(([, task]) => !isHostOnlyTask(task)),
  );
  const steps = Object.entries(plan.events ?? {}).flatMap(([event, planned]) =>
    planned.flatMap(({ source, sourceIndex, step }) =>
      source === "host" || (typeof step === "object" && "service" in step && step.service === ":host")
        ? []
        : [{ path: ["events", event, sourceIndex], step }],
    ),
  );
  const runs = [...Object.keys(tooling).map((name) => ["tooling", name]), ...steps.map(({ path }) => path)];
  const sites = invocationAuthorityForPlan(plan)?.sites ?? [];
  return secretReferenceExposures(
    [
      ...referencesIn({ services, tooling }),
      ...steps.flatMap(({ path, step }) => referencesIn(step, path)),
      ...runs.flatMap((path) =>
        sitesUnder(sites, path).flatMap(({ captures }) =>
          referencesIn(captures).map(({ reference }) => ({ reference, path })),
        ),
      ),
    ].map(({ reference, path }) => ({ reference, at: declaredAt({ plan }, file, path) })),
  );
};

const proxyReads = (input: ExposureInput, file: string): readonly EnvironmentRead[] => {
  if (hasConfiguredProxy(input.globalConfig?.outboundProxy)) return [];
  const { context, document } = input.landofile;
  const env = context.env ?? {};
  return Object.entries(proxyEnvironmentNames(env)).flatMap(([scheme, name]) => {
    const value = name === undefined ? undefined : env[name];
    if (name === undefined || value === undefined || parseProxyUrl(value)?.hasCredentials !== true) return [];
    const rewritten = proxyUrlWithHost(value, HOST_INTERNAL_ALIAS);
    for (const [service, authored] of Object.entries(document.services ?? {})) {
      const own = authored.outboundProxy?.inherit;
      const inherited =
        authored.type === "compose" ? undefined : document.serviceDefaults?.outboundProxy?.inherit;
      if ((own ?? inherited) !== true) continue;
      if (input.plan !== undefined) {
        const delivered = Object.entries(input.plan.services).find(([key]) => key === service)?.[1]
          .environment;
        if (
          ![delivered?.[`${scheme}_proxy`], delivered?.[`${scheme.toUpperCase()}_PROXY`]].some(
            (candidate) => candidate === value || candidate === rewritten,
          )
        )
          continue;
      } else {
        const names = Object.keys(authored.environment ?? {});
        if (proxyVariables({ [scheme]: value, noProxy: [] }, names)[`${scheme}_proxy`] === undefined)
          continue;
      }
      const path =
        own === true
          ? ["services", service, "outboundProxy", "inherit"]
          : ["serviceDefaults", "outboundProxy", "inherit"];
      return [{ name, source: declaredAt(input, file, path) }];
    }
    return [];
  });
};

/** The values in a project's configuration that hold something of the user's, and the templates that read it. */
export const projectReads = (landofile: LoadScopedLandofile) => {
  const env = landofile.context.env ?? {};
  const provenance = provenanceOf(landofile);
  // Approving a TypeScript layer covers what its code reads, but not a host variable that a setting names.
  const typescript = new Set(
    provenance?.documents.filter(({ form }) => form === "typescript").map(({ file }) => file),
  );
  const isLayer = Schema.is(LandofileLayer);
  const loaded = (provenance?.environmentLoadReads ?? []).filter(
    ({ source }) => !typescript.has(source.file),
  );
  return {
    loaded,
    templates: new Set(
      loaded.flatMap((read) =>
        read.source.path[0] === "template" && projectEnvironmentReads(env, [read]).length > 0
          ? [read.source.file]
          : [],
      ),
    ),
    authored: (provenance?.environmentSites ?? []).flatMap((site) => {
      const { layer } = site.source;
      const file = "file" in site.source ? site.source.file : undefined;
      if (file === undefined || !isLayer(layer) || typescript.has(file)) return [];
      const reads = projectEnvironmentReads(
        env,
        expressionEnvironmentNames(site.template).map(
          (name): EnvironmentRead => ({ name, source: { file, layer, path: site.source.path } }),
        ),
      );
      return reads.length === 0 ? [] : [{ site, reads }];
    }),
  };
};

export const collectEnvironmentExposures = (input: ExposureInput, file: string) => {
  const { context } = input.landofile;
  const { loaded, authored } = projectReads(input.landofile);
  const reads = projectEnvironmentReads(context.env ?? {}, [
    ...loaded,
    ...authored.flatMap(({ site, reads }) => (readsOutsideHostCode(input, site.path) ? reads : [])),
    ...secretReads(input, file),
    ...proxyReads(input, file),
  ]);
  return [...reads.map(environmentExposure), ...usedSecretReferences(input, file)];
};

/** A recorded plan has its interpolated values already, but its secrets are still read from the host. */
export const recordedEnvironmentExposures = (
  plan: AppPlanBase,
  file: string,
  env: Readonly<Record<string, string | undefined>>,
) => [
  ...projectEnvironmentReads(env, secretReads({ plan }, file)).map(environmentExposure),
  ...recordedSecretReferences(plan, file),
];
