import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { makeDiskBackend, makeManagedFileService } from "@lando/managed-file/service";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { HostApprovalRequiredError, type ProxyError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, type AppPlanBase, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  type AppPlanOptions,
  AppPlanner,
  type AppPlannerError,
  BuildOrchestrator,
  EventService,
  FileSystem,
  GlobalAppService,
  HostEnvironment,
  InteractionService,
  type LandoEvent,
  LandofileService,
  type LandofileServiceError,
  ManagedFileService,
  PathsService,
  type ProviderError,
  type ProviderSelectionError,
  RouterService,
  RuntimeProviderRegistry,
  SecretStore,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  type AppPlanFixtureOverrides,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRouterService,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { layerAt } from "@lando/state-store/service";
import { Effect, Exit, Layer, Scope, Stream } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { makeGlobalAppServiceForRoot } from "../../src/global-app/service.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { WORKTREE_ISOLATION_PLAN_KEY } from "../../src/planner/worktree-isolation.ts";
import { layerWith as registryLayer } from "../../src/plugins/registry.ts";
import {
  ProjectApprovalPrompt,
  ProjectApprovalRootPin,
  type RootPin,
  declinedApprovalMessage,
  declinedApprovalRemediation,
} from "../../src/project-approval/authorize.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as EnvironmentValueResolverLayer from "../../src/services/environment-value-resolver.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeEngineGitHost } from "../../src/services/git-host.ts";
import { layerDefault as landofileLayer } from "../../src/services/landofile-live.ts";
import { layer as plannerLayer } from "../../src/services/planner.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { makeEnvSecretStore } from "../../src/services/secret-store.ts";
import * as BunShellRunner from "../../src/services/shell-runner.ts";
import { layer as toolingLayer } from "../../src/services/tooling-engine.ts";
import type {
  CompletedStep,
  StepCommand,
  StepEvidence,
  WorkspaceActivationError,
  WorkspaceCapabilityError,
  WorkspaceGitCapability,
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
  WorkspaceOrigin,
  WorkspaceTargetCapabilities,
} from "../../src/workspaces/capabilities.ts";
import { id8, workspaceFolder } from "../../src/workspaces/folder.ts";
import { type WorkspaceIntent, intentDigest } from "../../src/workspaces/intent.ts";
import { type WorktreeStart, authorizeStart, performActivate } from "../../src/workspaces/local/activate.ts";
import { checkoutEvidence, performCheckout } from "../../src/workspaces/local/checkout.ts";
import { probeSource, quarantine, repository } from "../../src/workspaces/local/git.ts";
import {
  type TargetWorkspace,
  type WorkspaceStep,
  workspaceInstallationId,
} from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const GiB = 1024 ** 3;
type Result<A, E = WorkspaceCapabilityError> = Effect.Effect<A, E, Scope.Scope>;
type PlanCall = {
  readonly root: string;
  readonly options: AppPlanOptions;
  readonly promptAllowed?: boolean | undefined;
  readonly rootPin: RootPin | undefined;
};

export type LocalFixtureOptions = {
  readonly projectName?: string;
  readonly workspaceName?: string;
  readonly workspaceId?: string;
  readonly promptAllowed?: boolean;
  readonly interactive?: boolean;
  readonly landofile?: "yaml" | "ts";
  readonly services?: string;
  /** Publish routes through the test router when true; disable the router in the fixture Landofile when false. */
  readonly routes?: boolean;
  readonly onApply?: (phase: "before" | "after", plan: AppPlan) => Effect.Effect<void, ProviderError>;
  readonly beforeBringDown?: Effect.Effect<void, ProviderError>;
  readonly beforeRemoveRoutes?: Effect.Effect<void, ProxyError>;
  readonly onEvent?: (event: LandoEvent) => void;
  readonly observeServices?: (
    services: readonly ServiceRuntimeInfo[],
  ) => Effect.Effect<readonly ServiceRuntimeInfo[], ProviderError>;
  readonly inspectAppliedFileSync?: NonNullable<
    import("@lando/sdk/services").RuntimeProviderShape["inspectAppliedFileSync"]
  >;
};

const isStep = <S extends WorkspaceStep>(
  command: StepCommand<WorkspaceStep>,
  step: S,
): command is StepCommand<S> => command.entry.step === step;

const makeLocalFixture = async (options: LocalFixtureOptions) => {
  const testProvider = makeTestRuntimeProvider();
  const appliedPlans: AppPlan[] = [];
  let observeCalls = 0;
  const provider = {
    ...testProvider,
    id: ProviderId.make("test"),
    capabilities: {
      ...testProvider.capabilities,
      composeServiceFields: { supported: ["labels", "configs"] },
    },
    apply: (plan: AppPlan, applyOptions: Parameters<typeof testProvider.apply>[1]) =>
      Effect.gen(function* () {
        yield* options.onApply?.("before", plan) ?? Effect.void;
        const result = yield* testProvider.apply(plan, applyOptions);
        yield* options.onApply?.("after", plan) ?? Effect.void;
        const published = options.routes === true && plan.routes.length > 0;
        const recorded = published ? { ...plan, router: { enabled: true } } : plan;
        if (published) {
          yield* router.setup({ defaultDomain: "lndo.site" }).pipe(Effect.orDie);
          yield* router.applyRoutes(plan.routes, routeOwnerFromPlan(recorded)).pipe(Effect.orDie);
        }
        const index = appliedPlans.findIndex((item) => item.id === plan.id && item.root === plan.root);
        if (index === -1) appliedPlans.push(recorded);
        else appliedPlans[index] = recorded;
        return result;
      }),
    bringDown: (...args: Parameters<typeof testProvider.bringDown>) =>
      (options.beforeBringDown ?? Effect.void).pipe(Effect.andThen(testProvider.bringDown(...args))),
    ...(options.inspectAppliedFileSync === undefined
      ? {}
      : { inspectAppliedFileSync: options.inspectAppliedFileSync }),
  } as const;
  const router = makeTestRouterService();
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-local-")));
  const home = join(parent, "home");
  const xdg = join(home, "xdg");
  await mkdir(join(xdg, "git"), { recursive: true });
  const environment = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_NOSYSTEM: "1",
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
  };
  const git = (cwd: string, ...args: readonly string[]) => {
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd, env: environment },
    );
    if (!result.success) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trimEnd();
  };
  const projectRoot = join(parent, "shop");
  const workspaceName = options.workspaceName ?? "fix-cart";
  const workspaceId = options.workspaceId ?? "ws_3f2a9c1e-0000-4000-8000-000000000001";
  const isolationSlug = `${workspaceName}-${id8(workspaceId)}`;
  const projectName = options.projectName ?? "shop";
  const expectedWorkspaceName = `${projectName}-${isolationSlug}`;
  const workspaceRoot = workspaceFolder(projectRoot, workspaceName, workspaceId);
  await mkdir(projectRoot);
  git(projectRoot, "init", "-q", "--initial-branch=main");
  const projectFile = async (name: string, content: string) => {
    const path = join(projectRoot, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return path;
  };
  await projectFile(
    ".lando.yml",
    options.services === undefined
      ? `name: ${projectName}\n`
      : `name: ${projectName}\nprovider: test\n${options.routes === false ? "router:\n  enabled: false\n" : ""}services:\n${options.services}`,
  );
  if (options.landofile === "ts") {
    await rm(join(projectRoot, ".lando.yml"));
    await projectFile(".lando.ts", `export default { name: ${JSON.stringify(projectName)} };\n`);
  }
  git(projectRoot, "add", "-A");
  git(projectRoot, "commit", "-qm", "initial");
  const commit = git(projectRoot, "rev-parse", "HEAD");

  const paths = makeLandoPaths({
    userDataRoot: join(parent, "data"),
    userCacheRoot: join(parent, "cache"),
    userConfRoot: join(parent, "config"),
    systemPluginRoot: join(parent, "system"),
  });
  const host = await Effect.runPromise(
    makeEngineGitHost().pipe(
      Effect.provideService(HostEnvironment, environment),
      Effect.provideService(PathsService, paths),
      Effect.provide(BunProcessRunner.layer),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );
  const repositoryPin = await Effect.runPromise(repository(host, projectRoot));
  const managed = await Effect.runPromise(
    makeDiskBackend({ defaultBase: () => projectRoot, privateFileAccess: ownerOnlyFileAccess }).pipe(
      Effect.flatMap((backend) => makeManagedFileService(backend)),
    ),
  );

  const planCalls: PlanCall[] = [];
  let whilePlanningWorkspace = () => {};
  const projectOverrides: { current: AppPlanFixtureOverrides } = { current: {} };
  const workspaceOverrides: { current: AppPlanFixtureOverrides } = { current: {} };
  let appliedOverrides: AppPlanFixtureOverrides | undefined;
  let projectPlanError: AppPlannerError | ProviderSelectionError | undefined;
  let workspacePlanError: AppPlannerError | ProviderSelectionError | undefined;
  let landofileError: LandofileServiceError | undefined;
  const defaultExtensions = {
    [WORKTREE_ISOLATION_PLAN_KEY]: { slug: isolationSlug, hostnames: [], ports: [], workspace: workspaceId },
  };
  const workspacePlan = () => {
    const overrides = workspaceOverrides.current;
    const name = overrides.name ?? expectedWorkspaceName;
    return makeExecutableAppPlanFixture({
      ...overrides,
      root: AbsolutePath.make(workspaceRoot),
      name,
      slug: overrides.slug ?? name,
      extensions: overrides.extensions ?? defaultExtensions,
    });
  };
  const appliedPlan = () =>
    appliedOverrides === undefined
      ? undefined
      : makeExecutableAppPlanFixture({
          ...appliedOverrides,
          root: AbsolutePath.make(workspaceRoot),
          name: appliedOverrides.name ?? expectedWorkspaceName,
          slug: appliedOverrides.slug ?? expectedWorkspaceName,
        });
  const projectPlan = () =>
    makeExecutableAppPlanFixture({
      ...projectOverrides.current,
      root: AbsolutePath.make(projectRoot),
      name: projectOverrides.current.name ?? projectName,
      slug: projectOverrides.current.slug ?? projectName,
    });
  const interaction = {
    interactive: options.interactive ?? false,
    answer: false as boolean | ((message: string) => boolean),
    confirmCalls: [] as string[],
  };
  const interactionService: InteractionService["Service"] = {
    id: "test",
    isInteractive: Effect.sync(() => interaction.interactive),
    prompt: () => Effect.die(new Error("Unexpected interaction prompt.")),
    promptAll: () => Effect.die(new Error("Unexpected interaction prompt.")),
    select: () => Effect.die(new Error("Unexpected interaction prompt.")),
    secret: () => Effect.die(new Error("Unexpected interaction prompt.")),
    confirm: ({ message }) => {
      interaction.confirmCalls.push(message);
      return Effect.sync(() =>
        typeof interaction.answer === "function" ? interaction.answer(message) : interaction.answer,
      );
    },
  };
  const prompt = { allowed: options.promptAllowed ?? true };
  const landofileService: LandofileService["Service"] = {
    discover: Effect.flatMap(discoveryCwd(), (root) =>
      landofileError === undefined
        ? Effect.succeed(
            literalTestLandofile({ name: root === projectRoot ? projectName : workspaceName }, root),
          )
        : Effect.fail(landofileError),
    ),
  };
  const appPlanner: AppPlanner["Service"] = {
    plan: (landofile, planOptions) =>
      Effect.gen(function* () {
        const root = String(landofile.context.appRoot);
        const promptValue = yield* ProjectApprovalPrompt;
        const rootPin = yield* ProjectApprovalRootPin;
        planCalls.push({ root, options: planOptions, promptAllowed: promptValue?.allowed, rootPin });
        const error = root === projectRoot ? projectPlanError : workspacePlanError;
        if (error !== undefined) return yield* Effect.fail(error);
        if (root === projectRoot) return projectPlan();
        whilePlanningWorkspace();
        return workspacePlan();
      }),
  };
  const running = new Set<string>();
  const checkouts = new Set<string>();
  let observeHandler: ((workspace: TargetWorkspace) => WorkspaceObservation) | undefined;
  let afterCheckout: ((root: string) => Promise<void>) | undefined;
  const startCalls: { readonly plan: AppPlan; readonly services: readonly string[] | undefined }[] = [];
  let startHandler = (
    _launch: WorktreeStart,
    command: StepCommand<"activate">,
  ): Effect.Effect<void, WorkspaceActivationError> =>
    Effect.sync(() => {
      running.add(command.workspace.id);
    });
  const store = layerAt(paths.roots);
  const plugins = registryLayer({ app: false, user: false }, bundledPluginModules());
  const environmentResolver = EnvironmentValueResolverLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SecretStore, makeEnvSecretStore({ env: environment })),
        Layer.succeed(RedactionService, makeRedactionService()),
      ),
    ),
  );
  const runtimeLayer = Layer.mergeAll(
    store,
    BunFileSystem.layer,
    BunProcessRunner.layer,
    plugins,
    BunShellRunner.layer(() => {
      throw new Error("Unexpected interactive shell.");
    }).pipe(Layer.provide(BunProcessRunner.layer)),
    Layer.effect(
      GlobalAppService,
      Effect.map(FileSystem, (files) =>
        makeGlobalAppServiceForRoot(Effect.succeed(AbsolutePath.make(paths.globalAppRoot)), files),
      ),
    ).pipe(Layer.provide(BunFileSystem.layer)),
    Layer.succeed(ManagedFileService, managed),
    options.services === undefined
      ? Layer.merge(Layer.succeed(LandofileService, landofileService), Layer.succeed(AppPlanner, appPlanner))
      : Layer.merge(
          landofileLayer.pipe(Layer.provide(store)),
          plannerLayer.pipe(Layer.provide(Layer.merge(plugins, Layer.succeed(PathsService, paths)))),
        ),
    Layer.succeed(HostEnvironment, environment),
    Layer.succeed(PathsService, paths),
    PrivateFileAccessService.layer,
    Layer.succeed(SecretStore, makeEnvSecretStore({ env: environment })),
    Layer.succeed(RedactionService, makeRedactionService()),
    environmentResolver,
    toolingLayer.pipe(Layer.provide(environmentResolver)),
    Layer.succeed(
      RouterService,
      RouterService.of({
        ...router,
        removeRoutes: (owner) =>
          (options.beforeRemoveRoutes ?? Effect.void).pipe(
            Effect.andThen(options.routes === true ? Effect.void : router.removeRoutes(owner)),
          ),
      }),
    ),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: <P extends AppPlanBase>(plan: P) => Effect.succeed({ plan, artifacts: new Map() }),
        buildApp: () => Effect.void,
      }),
    ),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) => Effect.sync(() => options.onEvent?.(event)),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(InteractionService, interactionService),
    Layer.succeed(ProjectApprovalPrompt, prompt),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([provider.id]),
        select: () => Effect.succeed(provider),
        observeRuntime: Effect.sync(() => {
          observeCalls += 1;
        }).pipe(
          Effect.andThen(provider.list({})),
          Effect.flatMap((services) => options.observeServices?.(services) ?? Effect.succeed(services)),
          Effect.map((services) => [
            {
              providerId: provider.id,
              runtimeObservation: { state: "running" as const },
              appliedPlans: [],
              services,
              volumes: [],
            },
          ]),
        ),
        appliedStateInventory: () => Effect.succeed({ plans: [...appliedPlans], unreadable: [] }),
        resolveAppliedPlan: (root, _app, lookup) =>
          Effect.sync(() => {
            if (lookup !== "exact") return undefined;
            const recorded = appliedPlans.find((plan) => plan.root === root);
            if (recorded !== undefined) return recorded;
            return root === AbsolutePath.make(workspaceRoot) ? appliedPlan() : undefined;
          }),
      }),
    ),
  );
  const runtimeScope = await Effect.runPromise(Scope.make());
  const context = await Effect.runPromise(
    Layer.build(runtimeLayer).pipe(Effect.provideService(Scope.Scope, runtimeScope)),
  );
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(Effect.provide(effect, context), HostProviderOverride, provider.id);

  const gitCapability: WorkspaceGitCapability = {
    repository: (root) => provide(repository(host, root)),
    probeSource: (pin, target) => provide(probeSource(host, pin, target)),
    quarantine: () => provide(quarantine()),
    head: () => Effect.succeed(commit),
  };
  function perform(command: StepCommand<"activate">): Result<CompletedStep, WorkspaceActivationError>;
  function perform(command: StepCommand<Exclude<WorkspaceStep, "activate">>): Result<CompletedStep>;
  function perform(command: StepCommand<WorkspaceStep>): Result<CompletedStep, WorkspaceActivationError> {
    if (isStep(command, "checkout"))
      return provide(
        performCheckout(host, command).pipe(
          Effect.tap((completed) =>
            completed.step === "checkout"
              ? Effect.promise(async () => {
                  checkouts.add(command.workspace.id);
                  await afterCheckout?.(String(completed.checkout.root));
                })
              : Effect.void,
          ),
        ),
      );
    if (isStep(command, "activate"))
      return provide(
        performActivate(command, (launch) => {
          startCalls.push({ plan: launch.target.plan, services: launch.services });
          return startHandler(launch, command);
        }),
      );
    return Effect.die(new Error("The local adapter fixture only wires checkout and activation."));
  }
  const evidence = (command: StepCommand<WorkspaceStep>): Result<StepEvidence> =>
    isStep(command, "checkout")
      ? provide(checkoutEvidence(host, command))
      : Effect.succeed({ outcome: "unknown" });
  const lifecycle: WorkspaceLifecycleCapability = {
    perform,
    evidence,
    authorizeStart: (workspace) => provide(authorizeStart(workspace)),
    observe: (workspace) =>
      Effect.sync(
        () =>
          observeHandler?.(workspace) ??
          (running.has(workspace.id)
            ? { runtime: "running" }
            : checkouts.has(workspace.id)
              ? { runtime: "stopped", drained: true }
              : { runtime: "absent", drained: true }),
      ),
    guardRemoval: () => Effect.die(new Error("No removal guard in this fixture.")),
    authorizeUse: () => Effect.die(new Error("No workspace use in this fixture.")),
    resolveMaintenanceStop: () => Effect.succeed({ outcome: "unknown" }),
  };
  const capabilities: WorkspaceTargetCapabilities = {
    lifecycle,
    git: gitCapability,
    sampleHeadroom: Effect.succeed({
      detectedCpus: 8,
      detectedMemoryBytes: 32 * GiB,
      availableMemoryBytes: 16 * GiB,
    }),
  };
  const target = await Effect.runPromise(makeWorkspaceTarget(capabilities).pipe(Effect.provide(context)));
  const installationId = await Effect.runPromise(workspaceInstallationId.pipe(Effect.provide(context)));
  const origin: WorkspaceOrigin = { origin: "native", surface: "cli", repositoryRoot: projectRoot };
  const scope = { installationId, projectId: "project" };
  const machine = { alias: "local", installationId };
  const create = (overrides: Partial<Extract<WorkspaceIntent, { method: "create" }>> = {}) =>
    ({
      requestId: "create-one",
      workspaceId,
      name: workspaceName,
      method: "create" as const,
      generation: 0 as const,
      scope,
      machine,
      commit,
      noTransfer: true as const,
      maxTransferBytes: 32 * 1024 ** 2,
      cpus: 0.125,
      memoryBytes: 256 * 1024 ** 2,
      ...overrides,
    }) satisfies Extract<WorkspaceIntent, { method: "create" }>;
  const run = (intent: WorkspaceIntent, resume?: boolean) =>
    target.mutate({
      origin,
      intent,
      digest: intentDigest(intent),
      ...(resume === undefined ? {} : { resume }),
    });
  const workspaceState = (overrides: Partial<TargetWorkspace> = {}): TargetWorkspace => ({
    id: workspaceId,
    scope,
    name: workspaceName,
    machine: "local",
    repository: repositoryPin,
    commit,
    claim: {
      cpus: 2,
      memoryBytes: 4 * GiB,
      enforcement: "advisory",
      enforcementReason: "not-applied",
    },
    held: true,
    state: "creating",
    generation: 1,
    currentRequest: "create-one",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });
  const checkoutCommand = (
    workspace: TargetWorkspace = workspaceState(),
    intent: Extract<WorkspaceIntent, { method: "create" }> = create(),
  ): StepCommand<"checkout"> => ({
    workspace,
    entry: { step: "checkout", token: workspace.id },
    intent,
    origin,
    requireWorkspaceTrust: false,
    agentAllowed: true,
  });
  const activateCommand = (
    workspace: TargetWorkspace = workspaceState(),
    intent: Extract<WorkspaceIntent, { method: "create" }> = create(),
  ): StepCommand<"activate"> => ({
    workspace,
    entry: { step: "activate", token: "activate-token" },
    intent,
    origin,
    requireWorkspaceTrust: false,
    agentAllowed: true,
  });
  return {
    parent,
    runtimeScope,
    projectRoot,
    projectName,
    workspaceId,
    workspaceName,
    workspaceRoot,
    isolationSlug,
    expectedWorkspaceName,
    commit,
    host,
    paths,
    observeCalls: () => observeCalls,
    repositoryPin,
    workspaceState,
    checkoutCommand,
    activateCommand,
    git,
    projectFile,
    planCalls,
    appliedPlans,
    startCalls,
    interaction,
    prompt,
    context,
    provide,
    target,
    origin,
    scope,
    machine,
    create,
    run,
    clientPath: join(paths.roots.userDataRoot, "workspaces", "client.json"),
    targetPath: join(paths.roots.userDataRoot, "workspaces", "target.json"),
    declinedApproval: () =>
      new HostApprovalRequiredError({
        appRoot: workspaceRoot,
        items: [{ kind: "plan-exposure", file: join(workspaceRoot, ".lando.ts"), path: [] }],
        message: declinedApprovalMessage,
        remediation: declinedApprovalRemediation,
      }),
    setProjectPlan: (overrides: AppPlanFixtureOverrides) => {
      projectOverrides.current = overrides;
    },
    setWorkspacePlan: (overrides: AppPlanFixtureOverrides) => {
      workspaceOverrides.current = overrides;
    },
    setAppliedPlan: (overrides: AppPlanFixtureOverrides | undefined) => {
      appliedOverrides = overrides;
    },
    setWhilePlanningWorkspace: (action: () => void) => {
      whilePlanningWorkspace = action;
    },
    setProjectPlanError: (error: AppPlannerError | ProviderSelectionError | undefined) => {
      projectPlanError = error;
    },
    setWorkspacePlanError: (error: AppPlannerError | ProviderSelectionError | undefined) => {
      workspacePlanError = error;
    },
    setLandofileError: (error: LandofileServiceError | undefined) => {
      landofileError = error;
    },
    setStartHandler: (
      handler: (
        launch: WorktreeStart,
        command: StepCommand<"activate">,
      ) => Effect.Effect<void, WorkspaceActivationError>,
    ) => {
      startHandler = handler;
    },
    setObserve: (handler: (workspace: TargetWorkspace) => WorkspaceObservation) => {
      observeHandler = handler;
    },
    setAfterCheckout: (hook: (root: string) => Promise<void>) => {
      afterCheckout = hook;
    },
    hostProxyService: () =>
      makeServicePlanFixture({
        name: ServiceName.make("web"),
        extensions: { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } },
      }),
  };
};

export const withLocalFixture = async (
  options: LocalFixtureOptions,
  run: (fixture: LocalFixture) => Promise<void>,
) => {
  const fixture = await makeLocalFixture(options);
  try {
    await run(fixture);
  } finally {
    await Effect.runPromise(Scope.close(fixture.runtimeScope, Exit.void));
    await rm(fixture.parent, { recursive: true, force: true });
  }
};

export type LocalFixture = Awaited<ReturnType<typeof makeLocalFixture>>;
