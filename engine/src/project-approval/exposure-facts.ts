import { stat } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve } from "node:path";
import type { PendingApproval } from "@lando/landofile/approval-text";
import { type InvocationProgram, compileShownSites, sitesUnder } from "@lando/landofile/compiled-sites";
import {
  type ProjectHostItem,
  grantedCapabilities,
  inventoryProjectHostAccess,
  mayLoosen,
} from "@lando/landofile/project-host-inventory";
import { emptyProvenance, provenanceOf } from "@lando/landofile/provenance";
import { isPathWithin } from "@lando/paths";
import { HostApprovalRequiredError, LandofileValidationError } from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isPlainRecord, valueOriginAt, withValueOrigins } from "@lando/sdk/landofile";
import {
  AbsolutePath,
  type AppPlanBase,
  type BindMountPlan,
  type BuildSecretPlan,
  type GlobalConfig,
  type LandofileLayer,
  type LoadScopedLandofile,
  PortablePath,
  type SecretFilePlan,
  type ServiceConfig,
  ServiceName,
  type ValidationIssuePath,
  clonedServiceParent,
  effectiveReadiness,
  parseShortVolume,
} from "@lando/sdk/schema";
import { Array as Arr, Effect } from "effect";
import { compileBuildSecrets } from "../planner/authored-build-secrets.ts";
import { bindSource } from "../planner/authored-mount-entry.ts";
import { canonicalBind, compileAuthoredMounts } from "../planner/authored-mounts.ts";
import { compileSecretFiles } from "../planner/authored-secret-files.ts";
import { derivedServiceSource } from "../planner/derived-source.ts";
import type { ReadEnvFile } from "../planner/env-files.ts";
import { type ServiceCredsScope, loadedScopeContext } from "../planner/landofile-scopes.ts";
import { coveredAuthoredOptions, coveredPlannedOptions } from "../planner/seccomp-profiles.ts";
import type { EffectiveTooling } from "../planner/tooling-composition.ts";
import { resolveGpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { gpgAgentEligibleServices } from "../subsystems/gpg-agent/overlay.ts";
import { resolveSshAgentIntent } from "../subsystems/ssh/intent.ts";
import { sshAgentEligibleServices } from "../subsystems/ssh-agent/overlay.ts";
import type { ApprovalGrant, RootPin } from "./authorize.ts";
import {
  type MountFacts,
  type SecuritySettings,
  agentDetail,
  containerSecurityDetail,
  mountDetail,
  readinessDetail,
  secretFileDetail,
} from "./exposure-text.ts";
import { generatedGlobalService } from "./global-defaults.ts";
import { physicalBind } from "./host-files.ts";
import { type ReportApprovals, reportApprovals } from "./masking.ts";
import type { OutsideApproval } from "./outside-files.ts";
import type { ScratchApproval } from "./scratch-approval.ts";
import { verifiedScratchInfrastructure } from "./scratch-infrastructure.ts";
import { coveredContentDigest, exposureDigest } from "./store.ts";

/** Something that an approval covers. */
interface CoveredPart {
  readonly content: unknown;
  /** Host paths in `content` that may be links. Where they lead is covered too. */
  readonly hostPaths?: readonly string[];
}

type CoveredParts = Arr.NonEmptyReadonlyArray<CoveredPart>;

export interface Exposure extends PendingApproval {
  readonly scope: string;
  /**
   * All an approval covers, so everything that can widen the access has to be in one of these. Each part is
   * approved for itself, so that nobody is asked again when a project only takes one away.
   */
  readonly parts: CoveredParts;
  readonly unresolved?: true;
  readonly verifyUnchanged?: Effect.Effect<void, HostApprovalRequiredError>;
}
/** An exposure read from the composed Landofile, for lint to place. */
export type DeclaredExposure = Exposure & {
  readonly layer: LandofileLayer;
  readonly composedPath: ValidationIssuePath;
};
export interface ExposureInput {
  readonly landofile: LoadScopedLandofile;
  readonly plan?: AppPlanBase;
  /** The tasks of a project without a plan, with those that its service types add. */
  readonly tasks?: EffectiveTooling;
  /** Why the project has no plan, when Lando tried to make one. */
  readonly unplanned?: string;
  /** The paths whose expressions planning left as they are, once it filled in the others. */
  readonly unfilled?: readonly ValidationIssuePath[];
  readonly scratchOwner?: { readonly id: string; readonly owner: RootPin; readonly project: RootPin };
  /** What the services of a project without a plan would have, for text only. */
  readonly services?: ServiceCredsScope;
  /** The env files a plan has values from, which planning reads before anyone can approve them. */
  readonly envFiles?: readonly ReadEnvFile[];
  readonly globalConfig?: GlobalConfig;
  readonly agent?: "ssh" | "gpg";
  /** Set when the plan is a scratch app made from a recipe or a source app. */
  readonly scratch?: ScratchApproval;
}

/** What an exposure tells whoever approves it, without the facts that only the approval keeps. */
export const exposureItem = ({ kind, file, path, describe, outside }: Exposure): PendingApproval => ({
  kind,
  file,
  path,
  describe,
  ...(outside === undefined ? {} : { outside }),
});

/** The listed settings can use the host, and no approval of them could be confirmed. */
export const refused = (appRoot: string, items: HostApprovalRequiredError["items"]) =>
  new HostApprovalRequiredError({
    appRoot,
    items,
    message: "The listed settings can use the host, and Lando could not confirm that you approved them.",
    remediation:
      "Review the listed settings and any link targets, then run the command again so that Lando reads the project and asks for approval.",
  });

/** A path can't be followed to its end, so nobody can say what it reaches. */
export const unfollowable = (appRoot: string, items: HostApprovalRequiredError["items"]) =>
  new HostApprovalRequiredError({
    appRoot,
    items,
    message: "Lando can't tell where the path in the listed setting leads.",
    remediation:
      "Fix the path if it goes through a broken link, a file, or a folder you can't read, then run the command again.",
  });

/** `reviewed` is where the path led when its approval was checked. */
export const verifyLeadsTo = <E>(
  physical: Effect.Effect<string, E>,
  reviewed: string,
  appRoot: string,
  items: () => HostApprovalRequiredError["items"],
) =>
  Effect.flatMap(physical, (current) =>
    current === reviewed
      ? Effect.void
      : Effect.fail(
          new HostApprovalRequiredError({
            appRoot,
            items: items(),
            message: "The path in the listed setting leads somewhere else than when Lando checked it.",
            remediation: "Check where the path leads now, then run the command again.",
          }),
        ),
  );

/** Where the composed Landofile's value at `path` was written. `file` stands in when that is unknown. */
export const declaredAt = (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  file: string,
  path: ValidationIssuePath,
) => {
  const provenance = "landofile" in input ? provenanceOf(input.landofile) : undefined;
  const source = provenance && valueOriginAt(provenance.origins, path).source;
  return {
    file: source?.file ?? file,
    path: source?.path ?? path,
    layer: source?.layer ?? ("canonical" as const),
    composedPath: path,
  };
};
type DeclaredAt = ReturnType<typeof declaredAt>;

/** The path is given from the project's root when it starts inside the project. */
export const outsidePath = (root: string, source: string, target: string): OutsideApproval => ({
  path: isPathWithin(root, source) ? relative(root, source) || "." : source,
  leadsTo: { kind: "path", target },
});

const bindExposure = Effect.fnUntraced(function* (
  roots: readonly string[],
  service: string,
  mount: MountFacts,
  declared: DeclaredAt,
  report: ReportApprovals,
) {
  const [root = ""] = roots;
  const item: PendingApproval = {
    kind: "bind-mount",
    file: declared.file,
    path: declared.path,
    describe: (text) => mountDetail(text, service, mount),
  };
  const physical = Effect.tryPromise({
    try: () => physicalBind(mount.source),
    catch: () => unfollowable(root, report([item])),
  });
  const source = yield* physical;
  if (roots.some((candidate) => isPathWithin(candidate, source))) return undefined;
  const outside = outsidePath(root, mount.source, source);
  const access = (kind: "read" | "write") => ({
    content: [kind, mount.target, source, mount.excludes ?? []],
  });
  const isSocket = yield* Effect.promise(() =>
    stat(source).then(
      (found) => found.isSocket(),
      () => false,
    ),
  );
  return {
    ...item,
    ...declared,
    describe: (text) => mountDetail(text, service, mount, outside, isSocket),
    outside: [outside],
    scope: `bind:${service}:${mount.target}`,
    parts: mount.readOnly ? [access("read")] : [access("read"), access("write")],
    verifyUnchanged: verifyLeadsTo(physical, source, root, () => report([item])),
  } satisfies DeclaredExposure;
});

/**
 * Every secret a service of the Landofile is given, by service. A `from:` service gets its parent's. A plan
 * has those services too, and jobs that Lando adds.
 */
export const authoredSecretGrants = (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  root: string,
): readonly (readonly [service: string, SecretFilePlan | BuildSecretPlan])[] => {
  if (!("landofile" in input))
    return Object.entries(input.plan.services)
      .filter(([, service]) => clonedServiceParent(service) === undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .flatMap(([name, { secretFiles = [], buildSecrets = [] }]) =>
        [...secretFiles, ...buildSecrets].map((grant) => [name, grant] as const),
      );
  const { services, secrets } = input.landofile.document;
  return Object.entries(services ?? {})
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .flatMap(([serviceName, authored]) => {
      const service = authored.from === undefined ? authored : (services?.[authored.from] ?? authored);
      const files = compileSecretFiles({ appRoot: root, serviceName }, secrets, service.secrets);
      const buildSecrets = compileBuildSecrets({ appRoot: root, serviceName }, secrets, service.build);
      return [
        ...(files instanceof LandofileValidationError ? [] : files.map(({ plan }) => plan)),
        ...(buildSecrets instanceof LandofileValidationError ? [] : buildSecrets),
      ].map((grant) => [serviceName, grant] as const);
    });
};

/**
 * The host files secrets are read from: the physical path of each one, and an exposure for each one
 * outside every project root. A file inside the project needs no review; its container could read it.
 * There is one review per secret, and it covers the grants the Landofile gives when it is approved: a
 * later grant to another service, path, owner, or mode is a new question. The jobs that Lando adds to a
 * plan are not among the grants, because no Landofile names them.
 */
export const collectSecretFileExposures = Effect.fnUntraced(function* (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  roots: readonly string[],
  file: string,
) {
  const [root = ""] = roots;
  const report = yield* reportApprovals;
  const exposures: DeclaredExposure[] = [];
  const paths = new Set<string>();
  const seen = new Set<string>();
  const authored = authoredSecretGrants(input, root);
  const granted =
    input.plan === undefined
      ? authored.map(([, grant]) => grant)
      : Object.values(input.plan.services).flatMap((service) => [
          ...(service.secretFiles ?? []),
          ...(service.buildSecrets ?? []),
        ]);
  for (const { name, source } of granted) {
    if (source.kind !== "file") continue;
    const key = JSON.stringify([name, source.path]);
    if (seen.has(key)) continue;
    seen.add(key);
    const declared = declaredAt(input, file, ["secrets", name, "file"]);
    const grants = authored.filter(([, grant]) => grant.source.kind === "file" && grant.name === name);
    const item: PendingApproval = {
      kind: "secret-file",
      file: declared.file,
      path: declared.path,
      describe: (text) => secretFileDetail(text, source.path, grants),
    };
    const physical = Effect.tryPromise({
      try: () => physicalBind(source.path),
      catch: () => unfollowable(root, report([item])),
    });
    const reviewed = yield* physical;
    // Full forks lower outside secrets to absolute paths. A copied secret cannot borrow the
    // source-root exemption if a link replaces it after planning.
    if ("landofile" in input && input.scratch?.full === true && source.relativeTo === "app")
      yield* verifyLeadsTo(Effect.succeed(reviewed), source.path, root, () => [
        { kind: "plan-exposure", file: declared.file, path: declared.path },
      ]);
    paths.add(reviewed);
    if (roots.some((candidate) => isPathWithin(candidate, reviewed))) continue;
    const outside = outsidePath(root, source.path, reviewed);
    exposures.push({
      ...item,
      ...declared,
      describe: (text) => secretFileDetail(text, source.path, grants, outside),
      outside: [outside],
      scope: `secret-file:${name}`,
      parts: Arr.isReadonlyArrayNonEmpty(grants)
        ? Arr.map(grants, ([service, { uid, gid, mode, ...grant }]) => ({
            content: [
              reviewed,
              service,
              "target" in grant ? ["file", grant.target] : ["build", grant.id],
              uid,
              gid,
              mode,
            ],
          }))
        : [{ content: [reviewed] }],
      verifyUnchanged: verifyLeadsTo(physical, reviewed, root, () => report([item])),
    });
  }
  return { exposures, paths };
});

export const atPath = (document: unknown, path: ValidationIssuePath): unknown =>
  path.reduce<unknown>(
    (value, part) => (typeof value === "object" && value !== null ? Reflect.get(value, part) : undefined),
    document,
  );

const devicePaths = (device: unknown): readonly string[] => {
  const source =
    typeof device === "string" ? device.split(":")[0] : isPlainRecord(device) ? device.source : undefined;
  return typeof source === "string" && isAbsolute(source) ? [source] : [];
};

const optionName = (option: unknown) =>
  Array.isArray(option) ? option[0] : String(option).split(/[:=]/u, 1)[0];

/** What an approval of a container setting covers: its value, and the one that limits it. */
const securityParts = (path: ValidationIssuePath, [value, limit]: readonly unknown[]): CoveredParts => {
  const entries = (): readonly CoveredPart[] => {
    if (!Array.isArray(value)) return [];
    switch (path[2]) {
      case "cap_add":
        return grantedCapabilities(value, limit).map((content) => ({ content }));
      case "security_opt":
        // The last of two `seccomp` options is the one that counts, so their order does too.
        return [...Map.groupBy(value.filter(mayLoosen), optionName).values()].map((content) => ({ content }));
      default:
        return value.map((content) => ({ content, hostPaths: devicePaths(content) }));
    }
  };
  const parts = entries();
  return Arr.isReadonlyArrayNonEmpty(parts) ? parts : [{ content: value }];
};

/** Whether an approval of `reviewed` covers all of `parts`. */
const coversParts = (reviewed: readonly CoveredPart[], parts: readonly CoveredPart[]) => {
  const digest = ({ content }: CoveredPart) => coveredContentDigest("compose-value", content);
  const approved = new Set(reviewed.map(digest));
  return parts.every((part) => approved.has(digest(part)));
};

type ReviewedSetting = Pick<ProjectHostItem, "path" | "related">;

/** The values behind an item: its own, then each one it refers to, such as the file of a mounted config. */
export const exposedValues = (document: unknown, { path, related = [] }: ProjectHostItem) =>
  [path, ...related.map((location) => location.path)].map((at) => atPath(document, at));

/** The host path of an item the inventory reported. An include that reopens a shadowed path has none. */
const authoredHostPath = (
  document: unknown,
  { kind, path, related }: ProjectHostItem,
): string | undefined => {
  if (kind === "env-file" || kind === "build-context") {
    const named = atPath(document, path);
    return typeof named === "string" ? named : undefined;
  }
  const at =
    path[2] === "configs" || path[2] === "secrets" || path[2] === "build"
      ? related?.[0]?.path
      : path.length === 4
        ? path
        : undefined;
  if (at === undefined) return undefined;
  const entry = atPath(document, at);
  const source = typeof entry === "string" && at === path ? parseShortVolume(entry).source : entry;
  if (typeof source === "string") return source;
  return isPlainRecord(entry) && typeof entry.source === "string" ? entry.source : undefined;
};

/**
 * Whether an authored host path is inside the project, following links that exist now. One that only a run
 * can resolve does not count as inside.
 */
export const sourceStaysInProject = (root: string, source: unknown) =>
  Effect.tryPromise(
    async () =>
      typeof source === "string" &&
      !containsExpressionOpener(source) &&
      isPathWithin(await physicalBind(root), await physicalBind(bindSource(source, root))),
  ).pipe(Effect.orElseSucceed(() => false));

/** Whether an item the inventory reported gives a container only something inside the project. */
export const itemStaysInProject = (root: string, document: unknown, item: ProjectHostItem) =>
  sourceStaysInProject(root, authoredHostPath(document, item));

/** The settings an item is about, with the value that `document` gives each. */
const securitySettings = (document: unknown, { path, related = [] }: ReviewedSetting): SecuritySettings => {
  const setting = (at: ValidationIssuePath) => ({ path: at, value: atPath(document, at) });
  return [setting(path), ...related.map((location) => setting(location.path))];
};

/**
 * What a plan runs with holds the user's own environment values. `written` gives the sites that show them
 * as the project wrote them.
 */
export const effectiveComposeSecurity = (
  plan: AppPlanBase,
  file: string,
  written: (path: ValidationIssuePath) => InvocationProgram = () => [],
): readonly Exposure[] => {
  const compose = Object.fromEntries(
    Object.entries(plan.services).flatMap(([name, service]) =>
      isPlainRecord(service.extensions.compose) ? [[name, service.extensions.compose]] : [],
    ),
  );
  if (Object.keys(compose).length === 0) return [];
  const document = { services: compose };
  const identity = crypto.randomUUID();
  return inventoryProjectHostAccess({
    identity,
    document: {
      value: document,
      provenance: emptyProvenance(
        withValueOrigins(document, (path) => ({ file, layer: "canonical" as const, path })).origins,
      ),
    },
    layers: [],
    scripts: [],
    outsideFiles: new Map(),
    unavailable: [],
    evidence: { identity, acquisition: "complete", validation: "complete" },
  }).items.flatMap((item) => {
    const { kind, path, status } = item;
    if (kind !== "container-security") return [];
    const settings = securitySettings(document, item);
    return [
      {
        kind,
        path,
        file,
        scope: `container-security:${JSON.stringify(path)}`,
        parts: securityParts(
          path,
          settings.map(({ value }) => (path[2] === "security_opt" ? coveredPlannedOptions(value) : value)),
        ),
        describe: (text) =>
          containerSecurityDetail(
            text,
            settings,
            settings.flatMap((setting) => written(setting.path)),
          ),
        ...(status === "unresolved" ? { unresolved: true as const } : {}),
      },
    ];
  });
};

export const projectInventory = (input: ExposureInput, file: string) => {
  const document = input.landofile.document;
  const provenance =
    provenanceOf(input.landofile) ??
    emptyProvenance(
      withValueOrigins(document, (path) => ({ file, path, layer: "canonical" as const })).origins,
    );
  const snapshots = new Map<string, "host" | "service">();
  for (const [service, plan] of Object.entries(input.plan?.services ?? {})) {
    snapshots.set(service, plan.readiness?.executionTarget ?? "service");
  }
  const ssh = resolveSshAgentIntent({ landofile: document, globalConfig: input.globalConfig });
  const gpg = resolveGpgAgentIntent({ landofile: document, globalConfig: input.globalConfig });
  const identity = crypto.randomUUID();
  const inventory = inventoryProjectHostAccess({
    identity,
    document: { value: document, provenance },
    layers: [],
    scripts: [],
    // No caller reads the tooling and event items: `projectHostCodeGrants` owns those.
    outsideFiles: new Map(),
    unavailable: [],
    evidence: {
      identity,
      acquisition: "complete",
      validation: "complete",
      readinessTargets: snapshots,
      agentForwarding: {
        ssh:
          ssh.mode === "host" && (input.plan === undefined || sshAgentEligibleServices(input.plan).length > 0)
            ? "effective"
            : "inactive",
        gpg:
          gpg.forward && (input.plan === undefined || gpgAgentEligibleServices(input.plan).length > 0)
            ? "effective"
            : "inactive",
      },
    },
  });
  const context = loadedScopeContext(input.landofile, input);
  const sites = compileShownSites(provenance, context, input.landofile.pendingSites);
  return { items: inventory.items, provenance, document, ssh, gpg, sites };
};

/**
 * The Landofile service that a planned service copies. A project approval reviews what the Landofile
 * declares, so approving a setting of that service covers an identical one on the copy: a job Lando
 * adds, or a `from:` service. A setting that differs is reviewed for the service that has it.
 */
const copiedService = (
  input: { readonly plan?: AppPlanBase } | ExposureInput,
  name: string,
): ServiceName | undefined => {
  const service = input.plan?.services[ServiceName.make(name)];
  if (service === undefined) return undefined;
  const parent = clonedServiceParent(service) ?? derivedServiceSource(service);
  if (parent === undefined) return undefined;
  const source = ServiceName.make(parent);
  if ("landofile" in input) return input.landofile.document.services?.[source]?.from ?? source;
  const copied = derivedServiceSource(input.plan?.services[source] ?? {});
  return copied === undefined ? source : ServiceName.make(copied);
};

/** What a setting of the composed Landofile allows. */
export const configurationDetail = (
  kind: "container-security" | "agent-forwarding" | "readiness-command",
  item: ReviewedSetting,
  {
    document,
    ssh,
    gpg,
    sites,
  }: Pick<ReturnType<typeof projectInventory>, "document" | "ssh" | "gpg" | "sites">,
): PendingApproval["describe"] => {
  const { path } = item;
  switch (kind) {
    case "container-security":
      return (text) => containerSecurityDetail(text, securitySettings(document, item), sites);
    case "readiness-command":
      return (text) => readinessDetail(text, String(path[1]), atPath(document, path), path, sites);
    case "agent-forwarding":
      return path[0] === "sshAgent"
        ? (text) => agentDetail(text, "ssh", ssh.socket)
        : (text) => agentDetail(text, "gpg", gpg.socket);
    default:
      return kind satisfies never;
  }
};

/** The readiness commands that a plan runs on the host, except for those its service types add. */
const effectiveHostReadiness = (
  plan: AppPlanBase,
  file: string,
  written: (path: ValidationIssuePath) => InvocationProgram = () => [],
): readonly Exposure[] =>
  Object.entries(plan.services).flatMap(([name, service]) => {
    const probe = effectiveReadiness(service);
    if (
      probe?.kind !== "command" ||
      probe.executionTarget !== "host" ||
      (service.readiness !== undefined && service.readinessSource === "contributed")
    )
      return [];
    const path = ["services", name, service.readiness === undefined ? "healthcheck" : "readiness", "command"];
    return [
      {
        kind: "readiness-command",
        file,
        path,
        scope: `readiness-command:${JSON.stringify(path)}`,
        parts: [{ content: probe.command }],
        describe: (text) => readinessDetail(text, name, probe.command, path, written(path)),
      },
    ];
  });

/** The settings of a plan whose Landofile is not at hand, under the approvals that cover them. */
export const recordedConfigurationExposures = (plan: AppPlanBase, file: string): readonly Exposure[] => {
  const settings = effectiveComposeSecurity(plan, file);
  const own = settings.filter(({ path: [section, name, ...setting], parts }) => {
    const path = [section, copiedService({ plan }, String(name)), ...setting];
    return !settings.some(
      (source) => Bun.deepEquals(source.path, path, true) && coversParts(source.parts, parts),
    );
  });
  return [...own, ...effectiveHostReadiness(plan, file)];
};

export const collectConfigurationExposures = Effect.fnUntraced(function* (
  input: ExposureInput,
  file: string,
): Effect.fn.Return<readonly Exposure[]> {
  const inventory = projectInventory(input, file);
  const { items, document, ssh, gpg } = inventory;
  /** What an approval of container settings covers, or undefined when Lando can't tell. */
  const coveredSecurity = Effect.fnUntraced(function* (item: ProjectHostItem) {
    const [, service, setting] = item.path;
    if (setting !== "security_opt") return exposedValues(document, item);
    const planned = input.plan?.services[ServiceName.make(String(service))]?.extensions.compose;
    const options = yield* coveredAuthoredOptions(
      input.landofile.context.appRoot,
      atPath(document, item.path),
      isPlainRecord(planned) ? planned.security_opt : undefined,
    );
    return options === undefined ? undefined : [options];
  });
  const authored: Exposure[] = [];
  for (const item of items) {
    const { kind, status, path, source } = item;
    if (input.agent !== undefined && (kind !== "agent-forwarding" || path[0] !== `${input.agent}Agent`))
      continue;
    const declaringFile = "file" in source ? (source.file ?? file) : file;
    switch (kind) {
      case "container-security":
      case "agent-forwarding":
      case "readiness-command": {
        if (
          kind === "readiness-command" &&
          input.plan !== undefined &&
          typeof path[1] === "string" &&
          !Object.hasOwn(input.plan.services, path[1])
        )
          break;
        // Bind selection is verified separately on the actual mount list. Disabled or
        // unselected grants do not become active merely because they have a declaration.
        if (status === "declared") break;
        if (status === "unresolved" && input.plan === undefined) break;
        const agent = kind !== "agent-forwarding" ? undefined : path[0] === "sshAgent" ? ssh : gpg;
        const projectSocket =
          agent && (path[0] === "sshAgent" ? document.sshAgent : document.gpgAgent)?.socket;
        // A plan that a provider recorded has the values themselves, so they are all that is covered.
        const values = kind === "container-security" ? yield* coveredSecurity(item) : undefined;
        authored.push({
          kind,
          file: declaringFile,
          path: source.path,
          describe: configurationDetail(kind, item, inventory),
          scope: `${kind}:${JSON.stringify(path)}`,
          ...(status === "unresolved" || (kind === "container-security" && values === undefined)
            ? { unresolved: true as const }
            : {}),
          parts:
            values !== undefined
              ? securityParts(path, values)
              : agent === undefined
                ? [{ content: atPath(document, path) }]
                : [
                    {
                      content: [...exposedValues(document, item), agent],
                      hostPaths: projectSocket === undefined ? [] : [projectSocket],
                    },
                  ],
        });
        break;
      }
      // No approval of a sandbox covers what it may use, so none can be given.
      case "agent-sandbox":
        authored.push({
          kind: "container-security",
          file: declaringFile,
          path: source.path,
          describe: (text) => [`Run the agent sandbox ${text.quoted(String(path[2]))}`],
          scope: `${kind}:${JSON.stringify(path)}`,
          parts: [{ content: undefined }],
          unresolved: true,
        });
        break;
      // Their paths are followed, by `collectBindExposures`, `collectSecretFileExposures`, and
      // `collectInputExposures`.
      case "bind-mount":
      case "secret-file":
      case "env-file":
      case "build-context":
        break;
      // `projectHostCodeGrants`, script approvals and TypeScript approvals own what runs on the host.
      case "event-command":
      case "tooling-command":
      case "tooling-var":
      case "script":
      case "typescript":
      case "unavailable-authority":
        break;
      default:
        kind satisfies never;
    }
  }
  const requiresApproval = authored.filter(({ kind, file, path }) => {
    if (kind !== "container-security" || path[0] !== "services" || typeof path[1] !== "string") return true;
    return generatedGlobalService(input.landofile, path[1])?.file !== file;
  });
  if (input.plan === undefined || input.agent !== undefined) return requiresApproval;
  /** A service that copies another one is written where the original is. */
  const written = (path: ValidationIssuePath): InvocationProgram => {
    const [section = "", name, ...setting] = path;
    const source = copiedService(input, String(name));
    const from =
      source === undefined || atPath(document, path) !== undefined ? path : [section, source, ...setting];
    return sitesUnder(inventory.sites, from).map((site) => ({
      ...site,
      path: [...path, ...site.path],
    }));
  };
  const materialized = effectiveComposeSecurity(input.plan, file, written).filter((exposure) => {
    const [section, name, ...setting] = exposure.path;
    const reviewed = [name, copiedService(input, String(name))];
    return !reviewed.some((service) => {
      if (service === undefined) return false;
      const scope = `container-security:${JSON.stringify([section, service, ...setting])}`;
      const covered = authored.find((item) => item.scope === scope);
      return covered !== undefined && coversParts(covered.parts, exposure.parts);
    });
  });
  const hostReadiness = effectiveHostReadiness(input.plan, file, written).flatMap((exposure) => {
    const authoredHostProbe = items.some(
      (item) =>
        item.kind === "readiness-command" &&
        item.status === "effective" &&
        Bun.deepEquals(item.path, exposure.path, true),
    );
    if (!authoredHostProbe) return [{ ...exposure, unresolved: true as const }];
    return Bun.deepEquals(exposure.parts, [{ content: atPath(document, exposure.path) }], true)
      ? []
      : [exposure];
  });
  return [...requiresApproval, ...materialized, ...hostReadiness];
});

/** The binds one service of the loaded Landofile authors, which is what a project approval reviews. */
const landofileBinds = (
  document: LoadScopedLandofile["document"],
  root: string,
  serviceName: string,
  service: ServiceConfig,
):
  | readonly { readonly mount: BindMountPlan; readonly path: ValidationIssuePath }[]
  | LandofileValidationError => {
  const compiled = compileAuthoredMounts(
    {
      appRoot: root,
      appSlug: document.name,
      serviceName,
      ...(document.configs === undefined ? {} : { configs: document.configs }),
    },
    service,
    service.storage,
  );
  if (compiled instanceof LandofileValidationError) return compiled;
  const binds = compiled.mounts.flatMap((mount) => {
    const path = compiled.pathByTarget.get(mount.target);
    if (mount.type !== "bind" || path === undefined) return [];
    // A granted config names its host file where the config is defined.
    const [, , field, index] = path;
    const config = field === "configs" ? service.configs?.[Number(index)]?.source : undefined;
    return [{ mount: canonicalBind(mount), path: config === undefined ? path : ["configs", config, "file"] }];
  });
  const { appMount } = service;
  if (typeof appMount !== "object" || appMount.includes === undefined) return binds;
  return [
    ...binds,
    {
      mount: canonicalBind({
        type: "bind",
        origin: "service",
        role: "app",
        source: AbsolutePath.make(root),
        target: PortablePath.make(appMount.target),
        readOnly: appMount.readOnly ?? false,
        realization: "passthrough",
        ...(appMount.excludes && { excludes: appMount.excludes }),
        includes: appMount.includes,
      }),
      path: ["services", serviceName, "appMount"],
    },
  ];
};

const sameExposure = (left: Exposure) => (right: Exposure) =>
  left.scope === right.scope && Bun.deepEquals(left.parts, right.parts, true);

/**
 * Whether a project picked what a mount reaches. A service type can mount a file that the project names:
 * planning keeps it inside, but a container that can write the project could put a link there later.
 */
export const pickedByProject = (roots: readonly string[], mount: BindMountPlan) =>
  mount.origin === "authored" ||
  mount.includes !== undefined ||
  (mount.role !== "app" && roots.some((root) => isPathWithin(root, mount.source)));

/** What `mount` reaches outside every project root, for the service that a review of it names. */
const mountExposures = Effect.fnUntraced(function* (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  roots: readonly string[],
  file: string,
  service: string,
  mount: BindMountPlan,
  path?: ValidationIssuePath,
) {
  if (!pickedByProject(roots, mount)) return [];
  // A mount the Landofile doesn't write, such as one a type adds, has no place of its own to report.
  const undeclared = { file, layer: "canonical" as const };
  const at = (nested: ValidationIssuePath) => {
    if (path !== undefined) return declaredAt(input, file, [...path, ...nested]);
    const composedPath = ["services", service, mount.role === "app" ? "appMount" : "mounts", ...nested];
    return { ...undeclared, path: composedPath, composedPath };
  };
  const report = yield* reportApprovals;
  const own =
    mount.origin === "authored" || mount.role !== "app"
      ? yield* bindExposure(roots, service, mount, at([]), report)
      : undefined;
  const authored =
    "landofile" in input
      ? input.landofile.document.services?.[ServiceName.make(service)]?.appMount
      : undefined;
  // A type can make its app mount read-only when the Landofile does not say so. The review, which
  // sees only the Landofile, then covers a writable mount. A plan alone can't tell the two apart.
  const readOnly =
    mount.readOnly &&
    (mount.role !== "app" ||
      !("landofile" in input) ||
      (typeof authored === "object" && authored.readOnly === true));
  const includes = yield* Effect.forEach(mount.includes ?? [], (include, index) =>
    bindExposure(
      roots,
      service,
      {
        source: resolve(mount.source, include),
        target: posix.resolve(mount.target, include),
        readOnly,
        excludes: mount.excludes?.filter((path) =>
          isPathWithin(resolve(mount.source, include), resolve(mount.source, path)),
        ),
      },
      at(["includes", index]),
      report,
    ),
  );
  return [own, ...includes].filter((exposure) => exposure !== undefined);
});

export const collectBindExposures = Effect.fnUntraced(function* (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  roots: readonly string[],
  file: string,
) {
  const [root = ""] = roots;
  const bindings: DeclaredExposure[] = [];
  const collect = (exposures: readonly DeclaredExposure[]) => {
    for (const exposure of exposures) if (!bindings.some(sameExposure(exposure))) bindings.push(exposure);
  };
  const bindsOf = (name: ServiceName) => {
    if (!("landofile" in input))
      return (input.plan.services[name]?.mounts ?? []).flatMap((mount) =>
        mount.type === "bind" ? [{ mount, path: undefined }] : [],
      );
    const { document } = input.landofile;
    const service = document.services?.[name];
    return service === undefined ? [] : landofileBinds(document, root, name, service);
  };
  const reviewedFor = Effect.fnUntraced(function* (name: ServiceName) {
    const binds = bindsOf(name);
    if (binds instanceof LandofileValidationError) return yield* binds;
    return (yield* Effect.forEach(binds, ({ mount, path }) =>
      mountExposures(input, roots, file, name, mount, path),
    )).flat();
  });
  if (input.plan !== undefined) {
    const infrastructure = yield* verifiedScratchInfrastructure(input.plan);
    for (const [name, service] of Object.entries(input.plan.services)) {
      const generated = "landofile" in input ? generatedGlobalService(input.landofile, name) : undefined;
      const defaults =
        generated === undefined
          ? undefined
          : compileAuthoredMounts(
              { appRoot: root, appSlug: input.plan.slug, serviceName: name },
              generated.config,
              generated.config.storage,
            );
      if (defaults instanceof LandofileValidationError) return yield* defaults;
      const source = copiedService(input, name);
      const binds = bindsOf(ServiceName.make(name));
      const declared = binds instanceof LandofileValidationError ? [] : binds;
      for (const mount of service.mounts) {
        if (mount.type !== "bind") continue;
        if (defaults?.mounts.some((entry) => Bun.deepEquals(entry, mount, true))) continue;
        if (
          infrastructure?.some((entry) => entry.service === name && Bun.deepEquals(entry.mount, mount, true))
        )
          continue;
        const path = declared.find((bind) => bind.mount.target === mount.target)?.path;
        const own = yield* mountExposures(input, roots, file, name, mount, path);
        if (own.length === 0 || source === undefined) {
          collect(own);
          continue;
        }
        const reviewed = yield* reviewedFor(source);
        const copied = yield* mountExposures(input, roots, file, source, mount);
        collect(
          own.map((exposure, index) => reviewed.find(sameExposure(copied[index] ?? exposure)) ?? exposure),
        );
      }
    }
  } else if ("landofile" in input) {
    for (const name of Object.keys(input.landofile.document.services ?? {}))
      collect(yield* reviewedFor(ServiceName.make(name)));
  }
  return bindings;
});

/** Where each host path leads that is a link, with the path. */
const followLinks = (paths: readonly string[] = []) =>
  Effect.map(
    Effect.forEach(paths, (path) =>
      Effect.promise(async () => [path, await physicalBind(path).catch(() => path)] as const),
    ),
    (followed) => followed.filter(([path, target]) => target !== path),
  );

export const exposureGrant = Effect.fnUntraced(function* (
  exposure: Exposure,
): Effect.fn.Return<ApprovalGrant> {
  const { scope, verifyUnchanged } = exposure;
  const item = exposureItem(exposure);
  const parts = yield* Effect.forEach(exposure.parts, ({ content, hostPaths }) =>
    Effect.map(followLinks(hostPaths), (links) => ({ content, links })),
  );
  return {
    scope,
    digests: Arr.map(parts, ({ content, links }) => exposureDigest(content, links)),
    items: [
      {
        ...item,
        describe: (text) => [
          ...item.describe(text),
          ...parts.flatMap(({ links }) =>
            links.map(([path, target]) => `  ${text.quoted(path)} leads to ${text.quoted(target)}.`),
          ),
        ],
      },
    ],
    ...(verifyUnchanged === undefined ? {} : { verifyUnchanged }),
  };
});
