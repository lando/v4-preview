import { lstat, realpath } from "node:fs/promises";
import { dirname, posix, relative, resolve } from "node:path";
import { type ProjectHostItem, inventoryProjectHostAccess } from "@lando/landofile/project-host-inventory";
import { emptyProvenance, provenanceOf } from "@lando/landofile/provenance";
import { isPathWithin } from "@lando/paths";
import { HostApprovalRequiredError, LandofileValidationError, isErrnoCode } from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isPlainRecord, withValueOrigins } from "@lando/sdk/landofile";
import {
  type AppPlanBase,
  type BindMountPlan,
  type BuildSecretPlan,
  type GlobalConfig,
  type LoadScopedLandofile,
  type SecretFilePlan,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
  type ValidationIssuePath,
  clonedServiceParent,
  effectiveReadiness,
  parseShortVolume,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { compileBuildSecrets } from "../planner/authored-build-secrets.ts";
import { bindSource } from "../planner/authored-mount-entry.ts";
import { compileAuthoredMounts } from "../planner/authored-mounts.ts";
import { compileSecretFiles } from "../planner/authored-secret-files.ts";
import { derivedServiceSource } from "../planner/derived-source.ts";
import { resolveGpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { gpgAgentEligibleServices } from "../subsystems/gpg-agent/overlay.ts";
import { resolveSshAgentIntent } from "../subsystems/ssh/intent.ts";
import { sshAgentEligibleServices } from "../subsystems/ssh-agent/overlay.ts";
import type { RootPin } from "./authorize.ts";
import { generatedGlobalService } from "./global-defaults.ts";
import { verifiedScratchInfrastructure } from "./scratch-infrastructure.ts";
import { coveredContentDigest } from "./store.ts";

export interface Exposure {
  readonly kind: string;
  readonly file: string;
  readonly path: ValidationIssuePath;
  readonly scope: string;
  readonly content: unknown;
  readonly unresolved?: true;
  readonly verifyUnchanged?: Effect.Effect<void, HostApprovalRequiredError>;
}
export interface ExposureInput {
  readonly landofile: LoadScopedLandofile;
  readonly plan?: AppPlanBase;
  readonly scratchOwner?: { readonly id: string; readonly owner: RootPin; readonly project: RootPin };
  readonly globalConfig?: GlobalConfig;
  readonly explicit?: true;
  readonly agent?: "ssh" | "gpg";
}

export const refused = (appRoot: string, [first, ...rest]: HostApprovalRequiredError["items"]) => {
  const location = ({ kind, file, path }: HostApprovalRequiredError["items"][number]) => ({
    kind,
    file,
    path,
  });
  return new HostApprovalRequiredError({
    appRoot,
    items: [location(first), ...rest.map(location)],
    message: "Lando could not verify project approval for the listed host access.",
    remediation:
      "Review the listed settings and any link targets, then approve the current project configuration.",
  });
};

/** Preserve normal missing in-project bind sources while refusing ambiguous dangling links. */
export const physicalBind = async (source: string): Promise<string> => {
  let candidate = source;
  while (true) {
    try {
      const observed = await lstat(candidate);
      if (candidate !== source && !observed.isDirectory() && !observed.isSymbolicLink())
        throw new Error("The nearest bind ancestor is not a directory.");
      return resolve(await realpath(candidate), relative(candidate, source));
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      // An existing symlink whose target is absent cannot prove containment.
      const dangling = await lstat(candidate).catch((cause: unknown) => {
        if (!isErrnoCode(cause, "ENOENT")) throw cause;
        return undefined;
      });
      if (dangling !== undefined) throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
};

const bindExposure = Effect.fnUntraced(function* (
  root: string,
  file: string,
  service: string,
  mount: { readonly source: string; readonly target: string; readonly readOnly: boolean },
  path: ValidationIssuePath,
) {
  const item = { kind: "bind-mount", file, path };
  const failure = () => refused(root, [item]);
  const physical = Effect.tryPromise({ try: () => physicalBind(mount.source), catch: failure });
  const source = yield* physical;
  if (isPathWithin(root, source)) return undefined;
  return {
    ...item,
    scope: `bind:${service}:${mount.target}`,
    content: [mount.target, source, mount.readOnly],
    verifyUnchanged: Effect.flatMap(physical, (current) =>
      current === source ? Effect.void : Effect.fail(failure()),
    ),
  } satisfies Exposure;
});

const plannedSecretSources = (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  root: string,
): readonly (SecretFilePlan | BuildSecretPlan)[] => {
  if (input.plan !== undefined)
    return Object.values(input.plan.services).flatMap((service) => [
      ...(service.secretFiles ?? []),
      ...(service.buildSecrets ?? []),
    ]);
  if (!("landofile" in input)) return [];
  const { services, secrets } = input.landofile.document;
  return Object.entries(services ?? {}).flatMap(([serviceName, service]) => {
    const files = compileSecretFiles({ appRoot: root, serviceName }, secrets, service.secrets);
    const buildSecrets = compileBuildSecrets({ appRoot: root, serviceName }, secrets, service.build);
    return [
      ...(files instanceof LandofileValidationError ? [] : files.map(({ plan }) => plan)),
      ...(buildSecrets instanceof LandofileValidationError ? [] : buildSecrets),
    ];
  });
};

/**
 * The host files secrets are read from: the physical path of each one, and an exposure for each one
 * outside every project root. A file inside the project needs no review; its container could read it.
 * The review is of the secret, not of each service that gets it: a plan adds jobs and copies of a
 * service that no Landofile names, and the approval already covers the whole Landofile.
 */
export const collectSecretFileExposures = Effect.fnUntraced(function* (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  roots: readonly string[],
  file: string,
) {
  const [root = ""] = roots;
  const exposures: Exposure[] = [];
  const paths = new Set<string>();
  const seen = new Set<string>();
  for (const { name, source } of plannedSecretSources(input, root)) {
    if (source.kind !== "file") continue;
    const key = JSON.stringify([name, source.path]);
    if (seen.has(key)) continue;
    seen.add(key);
    const item = { kind: "secret-file", file, path: ["secrets", name, "file"] };
    const failure = () => refused(root, [item]);
    const physical = Effect.tryPromise({ try: () => physicalBind(source.path), catch: failure });
    const reviewed = yield* physical;
    paths.add(reviewed);
    if (roots.some((candidate) => isPathWithin(candidate, reviewed))) continue;
    exposures.push({
      ...item,
      scope: `secret-file:${name}`,
      content: [reviewed],
      verifyUnchanged: Effect.flatMap(physical, (current) =>
        current === reviewed ? Effect.void : Effect.fail(failure()),
      ),
    });
  }
  return { exposures, paths };
});

const atPath = (document: unknown, path: ValidationIssuePath): unknown =>
  path.reduce<unknown>(
    (value, part) => (typeof value === "object" && value !== null ? Reflect.get(value, part) : undefined),
    document,
  );

/** The values behind an item: its own, then each one it refers to, such as the file of a mounted config. */
export const exposedValues = (document: unknown, { path, related = [] }: ProjectHostItem) =>
  [path, ...related.map((location) => location.path)].map((at) => atPath(document, at));

/** The source of a bind or secret file the inventory reported. An include that reopens a shadowed path has none. */
const authoredBindSource = (document: unknown, { path, related }: ProjectHostItem): string | undefined => {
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
 * Whether an authored bind source is inside the project, following links that exist now. A source that
 * only a run can resolve does not count as inside.
 */
export const sourceStaysInProject = (root: string, source: unknown) =>
  Effect.tryPromise(
    async () =>
      typeof source === "string" &&
      !containsExpressionOpener(source) &&
      isPathWithin(await physicalBind(root), await physicalBind(bindSource(source, root))),
  ).pipe(Effect.orElseSucceed(() => false));

/** Whether a bind the inventory reported mounts something inside the project. */
export const bindStaysInProject = (root: string, document: unknown, item: ProjectHostItem) =>
  sourceStaysInProject(root, authoredBindSource(document, item));

export const effectiveComposeSecurity = (plan: AppPlanBase, file: string): readonly Exposure[] => {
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
  }).items.flatMap(({ kind, path, status }) =>
    kind === "container-security"
      ? [
          {
            kind,
            path,
            file,
            scope: `effective-compose-security:${JSON.stringify(path)}`,
            content: [atPath(document, path)],
            ...(status === "unresolved" ? { unresolved: true as const } : {}),
          },
        ]
      : [],
  );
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
  return { items: inventory.items, provenance, document, ssh, gpg };
};

export const collectConfigurationExposures = (input: ExposureInput, file: string): readonly Exposure[] => {
  const { items, document, ssh, gpg } = projectInventory(input, file);
  const authored = items.flatMap((item) => {
    const { kind, status, path, source } = item;
    if (input.agent !== undefined && (kind !== "agent-forwarding" || path[0] !== `${input.agent}Agent`))
      return [];
    if (
      kind !== "container-security" &&
      kind !== "router-bind" &&
      kind !== "agent-forwarding" &&
      kind !== "readiness-command"
    )
      return [];
    if (
      kind === "readiness-command" &&
      input.plan !== undefined &&
      typeof path[1] === "string" &&
      !Object.hasOwn(input.plan.services, path[1])
    )
      return [];
    // Bind selection is verified separately on the actual mount list. Disabled or
    // unselected grants do not become active merely because they have a declaration.
    if (status === "declared" && kind !== "router-bind") return [];
    if (status === "unresolved" && input.plan === undefined) return [];
    return [
      {
        kind,
        file: "file" in source ? (source.file ?? file) : file,
        path: source.path,
        scope: `${kind}:${JSON.stringify(path)}`,
        ...(status === "unresolved" ? { unresolved: true as const } : {}),
        content: [
          ...exposedValues(document, item),
          ...(kind === "agent-forwarding" ? [path[0] === "sshAgent" ? ssh : gpg] : []),
        ],
      },
    ];
  });
  const requiresApproval = authored.filter(({ kind, file, path }) => {
    if (kind !== "container-security" || path[0] !== "services" || typeof path[1] !== "string") return true;
    return generatedGlobalService(input.landofile, path[1])?.file !== file;
  });
  if (input.plan === undefined || input.agent !== undefined) return requiresApproval;
  const materialized = effectiveComposeSecurity(input.plan, file).filter((exposure) => {
    const authoredScope = `container-security:${JSON.stringify(exposure.path)}`;
    const covered = authored.find(({ scope }) => scope === authoredScope);
    return (
      covered === undefined ||
      coveredContentDigest("compose-value", covered.content) !==
        coveredContentDigest("compose-value", exposure.content)
    );
  });
  const hostReadiness = Object.entries(input.plan.services).flatMap(([name, service]) => {
    const probe = effectiveReadiness(service);
    if (
      probe?.kind !== "command" ||
      probe.executionTarget !== "host" ||
      (service.readiness !== undefined && service.readinessSource === "contributed")
    )
      return [];
    const path = ["services", name, service.readiness === undefined ? "healthcheck" : "readiness", "command"];
    const authoredHostProbe = items.some(
      (item) =>
        item.kind === "readiness-command" &&
        item.status === "effective" &&
        Bun.deepEquals(item.path, path, true),
    );
    if (authoredHostProbe && Bun.deepEquals(probe.command, atPath(document, path), true)) return [];
    return [
      {
        kind: "readiness-command",
        file,
        path,
        scope: `readiness-command-effective:${JSON.stringify(path)}`,
        ...(!authoredHostProbe ? { unresolved: true as const } : {}),
        content: [probe.executionTarget, probe.command],
      },
    ];
  });
  return [...requiresApproval, ...materialized, ...hostReadiness];
};

/** The mounts one service of the loaded Landofile authors, which is what a project approval reviews. */
const landofileMounts = (
  document: LoadScopedLandofile["document"],
  root: string,
  serviceName: string,
  service: ServiceConfig,
) =>
  compileAuthoredMounts(
    {
      appRoot: root,
      appSlug: document.name ?? "project",
      serviceName,
      ...(document.configs === undefined ? {} : { configs: document.configs }),
    },
    service,
    service.storage,
  );

/**
 * The service whose review covers a planned mount. A job Lando adds and a `from:` service copy the
 * mounts of a service in the Landofile, so its approval covers the copies. A mount that service does
 * not have is reviewed for the service that has it.
 */
const mountReviewService = (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  name: string,
  service: ServicePlan,
  mount: BindMountPlan,
): string => {
  const parent = clonedServiceParent(service) ?? derivedServiceSource(service);
  if (parent === undefined || input.plan === undefined || !("landofile" in input)) return name;
  const { document } = input.landofile;
  const source = document.services?.[ServiceName.make(parent)]?.from ?? ServiceName.make(parent);
  const config = document.services?.[source];
  const mounts =
    config === undefined ? undefined : landofileMounts(document, input.plan.root, source, config);
  if (mounts === undefined || mounts instanceof LandofileValidationError) return name;
  const reviewed = (entry: BindMountPlan) => [
    entry.source,
    entry.target,
    entry.readOnly,
    entry.origin,
    entry.includes ?? [],
  ];
  return mounts.mounts.some(
    (entry) => entry.type === "bind" && Bun.deepEquals(reviewed(entry), reviewed(mount), true),
  )
    ? source
    : name;
};

export const collectBindExposures = Effect.fnUntraced(function* (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  root: string,
  file: string,
) {
  const bindings: Exposure[] = [];
  const infrastructure =
    input.plan === undefined ? undefined : yield* verifiedScratchInfrastructure(input.plan);
  const collect = (exposure: Exposure | undefined) => {
    if (exposure === undefined) return;
    const { scope, content } = exposure;
    if (!bindings.some((entry) => entry.scope === scope && Bun.deepEquals(entry.content, content, true)))
      bindings.push(exposure);
  };
  const add = Effect.fnUntraced(function* (name: string, mount: BindMountPlan) {
    if (infrastructure?.some((entry) => entry.service === name && Bun.deepEquals(entry.mount, mount, true)))
      return;
    const path = ["services", name, "mounts"];
    if (mount.origin === "authored") {
      const exposure = yield* bindExposure(root, file, name, mount, path);
      collect(exposure);
    }
    if (mount.origin !== "authored" && mount.role !== "app") return;
    for (const [index, include] of (mount.includes ?? []).entries()) {
      const exposure = yield* bindExposure(
        root,
        file,
        name,
        {
          source: resolve(mount.source, include),
          target: posix.resolve(mount.target, include),
          readOnly: mount.readOnly,
        },
        [...path, "includes", index],
      );
      collect(exposure);
    }
  });
  const containers = input.plan?.services;
  if (containers !== undefined) {
    for (const [name, service] of Object.entries(containers)) {
      const generated = "landofile" in input ? generatedGlobalService(input.landofile, name) : undefined;
      const defaults =
        generated === undefined
          ? undefined
          : compileAuthoredMounts(
              { appRoot: root, appSlug: input.plan?.slug ?? "global", serviceName: name },
              generated.config,
              generated.config.storage,
            );
      if (defaults instanceof LandofileValidationError) return yield* defaults;
      for (const mount of service.mounts) {
        if (mount.type === "bind" && !defaults?.mounts.some((entry) => Bun.deepEquals(entry, mount, true)))
          yield* add(mountReviewService(input, name, service, mount), mount);
      }
    }
  } else if ("landofile" in input) {
    const document = input.landofile.document;
    for (const [name, service] of Object.entries(document.services ?? {})) {
      const mounts = landofileMounts(document, root, name, service);
      if (mounts instanceof LandofileValidationError) return yield* mounts;
      for (const mount of mounts.mounts) {
        if (mount.type === "bind") yield* add(name, mount);
      }
    }
  }
  return bindings;
});

export const exposureGrant = (root: string, input: ExposureInput, { scope, content, file }: Exposure) => ({
  canonicalRoot: root,
  scope,
  digest: coveredContentDigest("exposure", [
    content,
    provenanceOf(input.landofile)
      ?.documents.filter((document) => document.file === file)
      .map(({ digest }) => digest),
  ]),
});
