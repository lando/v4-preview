import { lstat, realpath } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { inventoryProjectHostAccess } from "@lando/landofile/project-host-inventory";
import { emptyProvenance, provenanceOf } from "@lando/landofile/provenance";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError, LandofileValidationError, isErrnoCode } from "@lando/sdk/errors";
import { isPlainRecord, withValueOrigins } from "@lando/sdk/landofile";
import type {
  AppPlanBase,
  BindMountPlan,
  ConfigLintViolation,
  GlobalConfig,
  LoadScopedLandofile,
  ValidationIssuePath,
} from "@lando/sdk/schema";
import { ConfigService, GlobalAppService, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Context, Effect, Layer, Option } from "effect";
import { compileAuthoredMounts } from "../planner/authored-mounts.ts";
import { resolveGpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { gpgAgentEligibleServices } from "../subsystems/gpg-agent/overlay.ts";
import { resolveSshAgentIntent } from "../subsystems/ssh/intent.ts";
import { sshAgentEligibleServices } from "../subsystems/ssh-agent/overlay.ts";
import {
  type DecideProjectApproval,
  confirmProjectHostApproval,
  requireProjectApproval,
} from "./authorize.ts";
import { PendingProjectApprovals, coveredContentDigest, makeHostApprovalStore } from "./store.ts";

interface Exposure {
  readonly kind: string;
  readonly file: string;
  readonly path: ValidationIssuePath;
  readonly scope: string;
  readonly content: unknown;
  readonly unresolved?: true;
  readonly verifyUnchanged?: Effect.Effect<void, HostApprovalRequiredError>;
}
interface ExposureInput {
  readonly landofile: LoadScopedLandofile;
  readonly plan?: AppPlanBase;
  readonly globalConfig?: GlobalConfig;
  readonly explicit?: true;
  readonly agent?: "ssh" | "gpg";
}

type PlanExposureApproval = (
  input: ExposureInput,
) => Effect.Effect<void, HostApprovalRequiredError | LandofileValidationError>;

export const requireProjectExposure = Context.Reference<PlanExposureApproval | undefined>(
  "@lando/engine/requireProjectExposure",
  { defaultValue: () => undefined },
);

const refused = (appRoot: string, [first, ...rest]: HostApprovalRequiredError["items"]) => {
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
const physicalBind = async (source: string): Promise<string> => {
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

const atPath = (document: unknown, path: ValidationIssuePath): unknown =>
  path.reduce<unknown>(
    (value, part) => (typeof value === "object" && value !== null ? Reflect.get(value, part) : undefined),
    document,
  );

const effectiveComposeSecurity = (plan: AppPlanBase, file: string): readonly Exposure[] => {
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

const projectInventory = (input: ExposureInput, file: string) => {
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

const collectConfigurationExposures = (input: ExposureInput, file: string): readonly Exposure[] => {
  const { items, document, ssh, gpg } = projectInventory(input, file);
  const authored = items.flatMap((item) => {
    const { kind, status, path, source, related } = item;
    if (input.agent !== undefined && (kind !== "agent-forwarding" || path[0] !== `${input.agent}Agent`))
      return [];
    if (
      kind !== "container-security" &&
      kind !== "router-bind" &&
      kind !== "agent-forwarding" &&
      kind !== "readiness-command"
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
          atPath(document, path),
          ...(related ?? []).map((location) => atPath(document, location.path)),
          ...(kind === "agent-forwarding" ? [path[0] === "sshAgent" ? ssh : gpg] : []),
        ],
      },
    ];
  });
  if (input.plan === undefined || input.agent !== undefined) return authored;
  const materialized = effectiveComposeSecurity(input.plan, file).filter((exposure) => {
    const authoredScope = `container-security:${JSON.stringify(exposure.path)}`;
    const covered = authored.find(({ scope }) => scope === authoredScope);
    return (
      covered === undefined ||
      coveredContentDigest("compose-value", covered.content) !==
        coveredContentDigest("compose-value", exposure.content)
    );
  });
  return [...authored, ...materialized];
};

const collectBindExposures = Effect.fnUntraced(function* (
  input: { readonly plan: AppPlanBase } | ExposureInput,
  root: string,
  file: string,
) {
  const bindings: Exposure[] = [];
  const add = Effect.fnUntraced(function* (name: string, mount: BindMountPlan) {
    const path = ["services", name, "mounts"];
    if (mount.origin === "authored") {
      const exposure = yield* bindExposure(root, file, name, mount, path);
      if (exposure !== undefined) bindings.push(exposure);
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
      if (exposure !== undefined) bindings.push(exposure);
    }
  });
  const containers = input.plan?.services;
  if (containers !== undefined) {
    for (const [name, service] of Object.entries(containers)) {
      for (const mount of service.mounts) {
        if (mount.type === "bind") yield* add(name, mount);
      }
    }
  } else if ("landofile" in input) {
    const document = input.landofile.document;
    for (const [name, service] of Object.entries(document.services ?? {})) {
      const mounts = compileAuthoredMounts(
        {
          appRoot: root,
          appSlug: document.name ?? "project",
          serviceName: name,
          ...(document.configs === undefined ? {} : { configs: document.configs }),
        },
        service,
        service.storage,
      );
      if (mounts instanceof LandofileValidationError) return yield* mounts;
      for (const mount of mounts.mounts) {
        if (mount.type === "bind") yield* add(name, mount);
      }
    }
  }
  return bindings;
});

const approvePlan = Effect.fnUntraced(function* (
  stateStore: StateStoreShape | undefined,
  input: ExposureInput,
  explicitRoot?: string,
  decide: DecideProjectApproval = confirmProjectHostApproval,
) {
  const appRoot = input.landofile.context.appRoot;
  const file = provenanceOf(input.landofile)?.landofilePath ?? join(appRoot, ".lando.yml");
  const root = yield* Effect.tryPromise({
    try: () => realpath(appRoot),
    catch: () => refused(appRoot, [{ kind: "project-root", file, path: [] }]),
  });
  const verifyRoot = Effect.tryPromise({
    try: async () => {
      if (
        (await realpath(appRoot)) !== root ||
        (input.plan !== undefined && (await realpath(input.plan.root)) !== root)
      ) {
        throw new Error("Project root changed");
      }
    },
    catch: () => refused(root, [{ kind: "project-root", file, path: [] }]),
  });
  yield* verifyRoot;
  const items = [
    ...collectConfigurationExposures(input, file),
    ...(input.agent === undefined ? yield* collectBindExposures(input, root, file) : []),
  ];
  const [first, ...remaining] = items;
  if (first === undefined) return [];
  const location = ({ kind, file, path }: Exposure) => ({ kind, file, path });
  const locations = [location(first), ...remaining.map(location)] as const;
  if (stateStore === undefined || items.some(({ unresolved }) => unresolved === true))
    return yield* refused(root, locations);
  const store = yield* makeHostApprovalStore(stateStore).pipe(
    mapFailures(() => refused(root, [{ kind: "approval-store", file, path: [] }])),
  );
  const exposureRecord = ({ scope, content }: Exposure) => ({
    canonicalRoot: root,
    scope,
    digest: coveredContentDigest("exposure", content),
  });
  const [firstUnapproved, ...otherUnapproved] = yield* Effect.filter(items, (item) =>
    store.has(exposureRecord(item)).pipe(
      Effect.map((approved) => !approved),
      mapFailures(() => refused(root, locations)),
    ),
  );
  const reviewLocations =
    firstUnapproved === undefined
      ? locations
      : ([location(firstUnapproved), ...otherUnapproved.map(location)] as const);
  let answer: boolean | undefined;
  const decision: DecideProjectApproval =
    explicitRoot === root || input.explicit === true
      ? () => Effect.succeed(true)
      : () =>
          Effect.gen(function* () {
            answer ??= yield* decide({ appRoot: root, items: reviewLocations });
            return answer;
          });
  for (const item of items) {
    const { kind, file: sourceFile, path, verifyUnchanged } = item;
    yield* requireProjectApproval(
      store,
      {
        ...exposureRecord(item),
        items: reviewLocations,
        verifyUnchanged: verifyRoot.pipe(Effect.andThen(verifyUnchanged ?? Effect.void)),
      },
      decision,
    ).pipe(
      mapFailures((error) =>
        error._tag === "HostApprovalRequiredError"
          ? error
          : refused(root, [{ kind, file: sourceFile, path }]),
      ),
    );
  }
  return [...new Set(items.map((item) => item.file))];
});

export const projectExposureApprovalLayer = (explicitRoot?: string, decide?: DecideProjectApproval) =>
  Layer.effect(
    requireProjectExposure,
    Effect.map(
      StateStore,
      (store) => (input: ExposureInput) =>
        approvePlan(store, input, explicitRoot, decide).pipe(Effect.asVoid),
    ),
  );

export const admitProjectExposures = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const config = yield* Effect.serviceOption(ConfigService);
  const globalConfig = Option.isSome(config) ? yield* config.value.load : undefined;
  return yield* approvePlan(yield* StateStore, {
    landofile,
    explicit: true,
    ...(globalConfig === undefined ? {} : { globalConfig }),
  });
});

const reviewedPlans = new WeakMap<AppPlanBase["metadata"], ExposureInput>();

/** Keep the materialized inputs with in-process plan projections used by lifecycle operations. */
export const rememberProjectExposure = (plan: AppPlanBase, input: ExposureInput): void => {
  reviewedPlans.set(plan.metadata, input);
};

export const recheckProjectExposure = Effect.fnUntraced(function* (plan: AppPlanBase, mode?: "lookup-only") {
  const authorize = yield* requireProjectExposure;
  if (mode !== "lookup-only" && plan.id === "global") {
    const installation = yield* Effect.serviceOption(GlobalAppService);
    if (Option.isSome(installation)) {
      const insideInstallation = yield* installation.value.root.pipe(
        Effect.flatMap((root) =>
          Effect.tryPromise(async () => (await realpath(root)) === (await realpath(plan.root))),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (insideInstallation) return;
    }
  }
  const input = reviewedPlans.get(plan.metadata);
  const file = plan.metadata.source;
  if (input !== undefined) {
    if (mode === "lookup-only" && provenanceOf(input.landofile) === undefined)
      return yield* refused(plan.root, [{ kind: "plan-exposure", file, path: [] }]);
    const store = yield* Effect.serviceOption(StateStore);
    const scoped = { ...input, plan };
    const check =
      mode === "lookup-only"
        ? Option.isNone(store)
          ? Effect.fail(refused(plan.root, [{ kind: "approval-store", file, path: [] }]))
          : approvePlan(store.value, scoped, undefined, () => Effect.succeed(false)).pipe(
              Effect.provideService(PendingProjectApprovals, undefined),
            )
        : authorize === undefined
          ? approvePlan(undefined, scoped)
          : authorize(scoped);
    yield* check.pipe(
      Effect.catchTag("LandofileValidationError", () =>
        Effect.fail(refused(plan.root, [{ kind: "plan-exposure", file, path: [] }])),
      ),
    );
    return;
  }
  if (mode === "lookup-only") {
    return yield* refused(plan.root, [{ kind: "plan-exposure", file, path: [] }]);
  }
  const services = Object.entries(plan.services);
  const [security, ...otherSecurity] = effectiveComposeSecurity(plan, file);
  if (security !== undefined) return yield* refused(plan.root, [security, ...otherSecurity]);
  for (const [name, service] of services) {
    if (
      service.readiness?.kind === "command" &&
      service.readiness.executionTarget === "host" &&
      service.readinessSource !== "contributed"
    ) {
      return yield* refused(plan.root, [
        { kind: "readiness-command", file, path: ["services", name, "readiness"] },
      ]);
    }
  }
  const hasReviewedMounts = services.some(([, service]) =>
    service.mounts.some(
      (mount) =>
        mount.type === "bind" &&
        (mount.origin === "authored" || (mount.role === "app" && (mount.includes?.length ?? 0) > 0)),
    ),
  );
  if (!hasReviewedMounts) return;
  const root = yield* Effect.tryPromise({
    try: () => realpath(plan.root),
    catch: () => refused(plan.root, [{ kind: "project-root", file, path: [] }]),
  });
  const [first, ...rest] = yield* collectBindExposures({ plan }, root, file).pipe(
    Effect.catchTag("LandofileValidationError", () =>
      Effect.fail(refused(root, [{ kind: "plan-exposure", file, path: [] }])),
    ),
  );
  if (first !== undefined) return yield* refused(root, [first, ...rest]);
});

/** Location-only diagnostics. Lint does not grant approval or run an authored command. */
export const lintProjectHostAccess = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  file: string,
) {
  const appRoot = landofile.context.appRoot;
  const input = { landofile };
  const inventory = projectInventory(input, file);
  const mounts = yield* Effect.tryPromise(() => realpath(appRoot)).pipe(
    Effect.flatMap((root) => collectBindExposures(input, root, file)),
    Effect.orElseSucceed(() => []),
  );
  const approvals: ConfigLintViolation[] = [];
  for (const item of inventory.items) {
    if (item.kind === "bind-mount" || item.kind === "unavailable-authority") continue;
    approvals.push({
      rule: "landofile.host-access",
      severity: "info",
      reason: item.kind,
      path: item.path,
      source: item.source,
      message: "Project host access requires approval before it takes effect.",
    });
  }
  for (const mount of mounts) {
    approvals.push({
      rule: "landofile.host-access",
      severity: "info",
      reason: mount.kind,
      path: mount.path,
      source: { file: mount.file, layer: "canonical", path: mount.path },
      message: "A project bind mount resolves outside the project root.",
    });
  }
  for (const source of inventory.provenance.documents) {
    if (source.form !== "typescript") continue;
    approvals.push({
      rule: "landofile.host-access",
      severity: "info",
      reason: "typescript",
      path: [],
      source: { file: source.file, layer: source.layer, path: [] },
      message: "A TypeScript Landofile layer requires approval before evaluation.",
    });
  }
  return approvals;
});
