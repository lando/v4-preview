import { join } from "node:path";
import { writeApproval } from "@lando/landofile/approval-text";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { type HostApprovalRequiredError, PluginManifestError, StateStoreError } from "@lando/sdk/errors";
import {
  GlobalConfig,
  type LandofileEventName,
  type LoadScopedLandofile,
  ProviderId,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  ConfigService,
  LandofileService,
  PluginRegistry,
  RouterService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  type ServiceType,
  type ShellCommandOptions,
  ShellRunner,
  StateStore,
  ToolingEngine,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Result, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import { runEventToolingCommand } from "../../src/operations/event-tooling-command.ts";
import { runAppEvent } from "../../src/operations/events.ts";
import { runTooling } from "../../src/operations/tooling.ts";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import { RESERVED_EVENT_NAMES } from "../../src/planner/event-names.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { type DecideProjectApproval, projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { admitProjectExposures } from "../../src/project-approval/exposure.ts";
import { admitProjectHostCode } from "../../src/project-approval/host-code.ts";
import { admitProjectScripts } from "../../src/project-approval/scripts.ts";
import { HOST_APPROVAL_VERSION, HostApprovals } from "../../src/project-approval/store.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as BunShellRunner from "../../src/services/shell-runner.ts";
import { testEnvironmentResolverLayerFor } from "../environment-values.ts";
import { publicUrlRouter } from "../lifecycle/route-url-fixture.ts";
import { planApp } from "../plan-app.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

/** A service type from a plugin, which adds a task that runs on the host. */
const pluginType: ServiceType = {
  id: "acme",
  name: "acme",
  base: "l337",
  schema: Schema.Unknown,
  resolve: ({ name, service }) =>
    Effect.succeed({
      base: "l337" as const,
      normalizedConfig: service,
      features: [],
      tooling: { "acme-host": { cmd: `echo acme-${name}`, service: ":host" } },
    }),
};

const registry = Effect.runSync(
  Effect.map(PluginRegistry, (bundled) => ({
    ...bundled,
    loadServiceType: (id: string) =>
      id === "acme" ? Effect.succeed(pluginType) : bundled.loadServiceType(id),
    list: Effect.map(bundled.list, ([first, ...rest]) =>
      first === undefined
        ? rest
        : [
            {
              ...first,
              contributes: {
                ...first.contributes,
                serviceTypes: [...(first.contributes?.serviceTypes ?? []), "acme"],
              },
            },
            ...rest,
          ],
    ),
  })).pipe(Effect.provide(PluginRegistryLayer.layer)),
);

const realShell = BunShellRunner.layer(() => {
  throw new Error("unexpected shell");
}).pipe(Layer.provide(BunProcessRunner.layer));

const capabilities = {
  ...TestRuntimeProvider.capabilities,
  privilegedServices: true,
  agentSocket: { delivery: "bind-directory" },
  composeKnobs: { supported: ["cap_add", "devices", "privileged"] },
} as const;

const config = Schema.decodeUnknownSync(GlobalConfig)({});

export interface MachineOptions {
  readonly broken?: "data identity" | "plugin list" | undefined;
  /** The folder the user runs Lando from. */
  readonly from?: string;
  /** Decides on what a run asks for. Without it, a run is refused. */
  readonly decide?: DecideProjectApproval;
  /** Plans the app as if nothing had to be asked about. */
  readonly skipsGate?: boolean;
  /** Runs with `--trust-project`. */
  readonly trustsProject?: boolean;
  /** Happens after the question, before anything runs. */
  readonly meanwhile?: () => Promise<void>;
  /** Really runs a host command. Without it, every command succeeds and prints nothing. */
  readonly runs?: boolean;
}

interface StartOptions {
  /** Whether each event step runs by itself before the tasks do. */
  readonly events?: boolean;
}

/** One user's machine with a project on it: the approvals it stored, and what it ran on the host. */
export const makeMachine = (
  project: string,
  { broken, from = project, decide, skipsGate, trustsProject, meanwhile, runs = false }: MachineOptions = {},
) => {
  const working = makeTestStateStore().service;
  const store: typeof working =
    broken === "data identity"
      ? {
          ...working,
          open: (spec) =>
            spec.namespace === "app-data-identity"
              ? Effect.fail(
                  new StateStoreError({
                    reason: "io",
                    message: "The record cannot be read.",
                    operation: "read",
                    remediation: "Restore it.",
                  }),
                )
              : working.open(spec),
        }
      : working;
  const base = Layer.mergeAll(
    Layer.succeed(
      PluginRegistry,
      broken === "plugin list"
        ? {
            ...registry,
            list: Effect.fail(
              new PluginManifestError({
                message: "acme is broken",
                issues: [],
                remediation: "Reinstall it.",
              }),
            ),
          }
        : registry,
    ),
    Layer.succeed(StateStore, store),
    Layer.succeed(ConfigService, { load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
  );
  const received: { readonly env: Readonly<Record<string, unknown>>; readonly cwd: string | undefined }[] =
    [];
  const everything: unknown[] = [];
  const printed: string[] = [];
  const load = loadLandofileLayers(project, join(project, ".lando.yml"));
  const start = Effect.fnUntraced(function* (
    loaded: LoadScopedLandofile,
    tasks: readonly string[],
    { events = true }: StartOptions,
  ) {
    const approvals = projectApprovalLayer(trustsProject === true ? project : undefined, decide).pipe(
      Layer.provide(base),
    );
    const plan = yield* planApp(
      { purpose: "create", landofile: loaded, providerCapabilities: capabilities },
      // Without somebody to ask, planning would stop at the first thing that needs an approval.
      skipsGate === true || (decide === undefined && trustsProject !== true)
        ? base
        : Layer.merge(base, approvals),
    );
    yield* Effect.promise(async () => meanwhile?.());
    const host: string[] = [];
    /** The service of each step that ran in a container. */
    const containers: string[] = [];
    const exec = (command: string, options?: ShellCommandOptions) =>
      Effect.sync(() => {
        host.push(command);
        received.push({ env: options?.env ?? {}, cwd: options?.cwd });
        everything.push({ command, cwd: options?.cwd, env: options?.env });
      }).pipe(
        Effect.andThen(
          runs
            ? ShellRunner.use((shell) => shell.exec(command, options)).pipe(Effect.provide(realShell))
            : Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        ),
        Effect.tap(({ stdout }) => Effect.sync(() => void printed.push(stdout))),
      );
    const redaction = makeRedactionService();
    const resolver = testEnvironmentResolverLayerFor(redaction);
    const services = Layer.mergeAll(
      base,
      resolver,
      BunProcessRunner.layer,
      LandoEventService.layer.pipe(Layer.provide(resolver)),
      Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
      Layer.succeed(RedactionService, redaction),
      Layer.succeed(ShellRunner, {
        exec,
        run: exec,
        runScript: exec,
        interactive: () => Effect.die("unexpected shell"),
      }),
      Layer.succeed(LandofileService, { discover: Effect.succeed(loaded) }),
      Layer.succeed(AppPlanner, { plan: () => Effect.succeed(plan) }),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
          readAppliedPlanStrict: () => Effect.succeed(plan),
        }),
      ),
      Layer.succeed(RouterService, publicUrlRouter()),
      Layer.succeed(ToolingEngine, {
        id: "test",
        run: ({ stdinStream: _, ...invocation }) => {
          const { tool, service = "web", env = {}, cwd } = invocation;
          containers.push(service);
          received.push({ env, cwd });
          everything.push(invocation);
          return Effect.succeed({ tool, service, exitCode: 0, stdout: "", stderr: "" });
        },
      }),
      approvals,
    );
    const executor = EventCommandExecutor.of({
      run: ({ command, flags, args, argv }) => {
        everything.push({ command, flags, args, argv });
        const name = command.slice("app:".length);
        const task = effectiveToolingForPlan(plan)?.[name];
        // A command that is not a task is Lando's own: reaching it is all this test needs.
        return task === undefined
          ? exec(command)
          : runEventToolingCommand({
              plan,
              name,
              task,
              input: { _tag: "NamedMaps", flags, args, passthroughArgv: argv },
            }).pipe(
              Effect.provideService(RuntimeCwd, project),
              Effect.provide(services),
              Effect.provideService(EventCommandExecutor, executor),
            );
      },
    });
    const refused: string[] = [];
    const asked = new Set<string>();
    const attempt = <A, E, R>(what: string, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(EventCommandExecutor, executor),
        Effect.result,
        Effect.tap((result) =>
          Effect.sync(() => {
            if (Result.isSuccess(result)) return;
            const { _tag, items, message } = result.failure as Partial<HostApprovalRequiredError>;
            const paths = _tag === "HostApprovalRequiredError" ? (items ?? []).map(itemPath) : [];
            for (const path of paths) asked.add(path);
            refused.push(`${what}: ${paths.length > 0 ? `asks for ${paths.join(", ")}` : message}`);
          }),
        ),
      );
    yield* Effect.gen(function* () {
      // One step at a time, so a refused step cannot hide the ones after it.
      for (const [event, steps] of events ? Object.entries(plan.events ?? {}) : [])
        for (const step of steps)
          yield* attempt(
            `${event}:${step.sourceIndex}`,
            runAppEvent(
              { ...plan, events: { ...plan.events, [event]: [step] } },
              event as LandofileEventName,
              // The steps before and after a task get no event.
              !RESERVED_EVENT_NAMES.has(event)
                ? undefined
                : {
                    app: { id: "trust-probe", root: "/probe" },
                    plan: { name: "trust-probe", marker: "from-the-event" },
                    picks: ["one", "two"],
                    boxes: ["web", "db"],
                    place: ":host",
                    marker: "from-the-event",
                    pair: { first: "one", second: "two" },
                  },
            ),
          );
      for (const name of tasks) yield* attempt(name, runTooling({ name }));
    }).pipe(Effect.provide(services));
    return { host, containers, refused, asked: [...asked].sort() };
  });
  const inProject = <A, E>(effect: Effect.Effect<A, E, PluginRegistry | StateStore | ConfigService>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(base),
        Effect.provideService(HostExecutionDefaults, {
          cwd: from,
          env: process.env,
          platform: process.platform,
        }),
      ),
    );
  return {
    /** The environment and folder of each command, in the order they ran. */
    received,
    /** All that any command, on the host or in a container, was given. */
    everything,
    /** What each host command printed, when the machine really runs them. */
    printed,
    lint: () =>
      inProject(
        Effect.map(appConfigLint({ cwd: project }), ({ violations }) =>
          violations
            .filter(({ rule }) => rule === "landofile.host-access")
            .map((finding) => itemPath(finding.source ?? finding))
            .sort(),
        ),
      ),
    /** Where lint says a step lets the event choose what runs on the host. */
    choices: () =>
      inProject(
        Effect.map(appConfigLint({ cwd: project }), ({ violations }) =>
          violations
            .filter(
              ({ rule, reason, severity }) =>
                `${rule}:${reason}:${severity}` === "landofile.event:host-choice:error",
            )
            .map(({ path, message, suggestion }) => ({ path: path.join("."), message, suggestion })),
        ),
      ),
    trust: async () =>
      (
        await inProject(
          Effect.gen(function* () {
            const loaded = yield* load;
            const scripts = yield* admitProjectScripts(project);
            const code = yield* admitProjectHostCode(loaded);
            return [...code, ...scripts, ...(yield* admitProjectExposures(loaded))];
          }),
        )
      ).map((item) => writeApproval(item)),
    /** The warnings `trust` reports beside its result. */
    trustWarnings: async () => {
      const warnings = makeCommandWarnings();
      await inProject(
        Effect.flatMap(load, admitProjectHostCode).pipe(
          Effect.provide(
            LandoEventService.layer.pipe(
              Layer.provide(testEnvironmentResolverLayerFor(makeRedactionService())),
            ),
          ),
          Effect.provideService(CommandWarnings, warnings),
        ),
      );
      return Effect.runPromise(warnings.list);
    },
    approved: () =>
      inProject(
        store
          .open({
            root: "userConf",
            key: "host-approvals.json",
            version: HOST_APPROVAL_VERSION,
            schema: HostApprovals,
          })
          .pipe(
            Effect.flatMap((bucket) => bucket.get),
            Effect.map((stored) => (stored ?? []).map(({ scope }) => scope).sort()),
          ),
      ),
    start: (tasks: readonly string[] = [], options: StartOptions = {}) =>
      inProject(Effect.flatMap(load, (loaded) => start(loaded, tasks, options))),
  };
};

export const itemPath = ({ path }: { readonly path: ValidationIssuePath }) => path.join(".");
