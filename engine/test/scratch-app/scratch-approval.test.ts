import { expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import * as DataMoverLive from "@lando/data-mover/service";
import { AuthorizeProjectGitHostAccess } from "@lando/landofile/ports";
import { readFileContent } from "@lando/landofile/source";
import { AuthorizeProjectTypeScript } from "@lando/landofile/typescript-approval-content";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import { type AppPlan, PortablePath, ServiceName } from "@lando/sdk/schema";
import { ScratchAppService, ShellRunner, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Cause, Effect, Exit, Layer } from "effect";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import {
  ApprovalsSettled,
  ProjectApprovalPrompt,
  pinProjectApprovalRoot,
  projectApprovalLayer,
  requireApprovals,
} from "../../src/project-approval/authorize.ts";
import { wasDeclined } from "../../src/project-approval/declined.ts";
import { admitProjectExposures, recheckProjectExposure } from "../../src/project-approval/exposure.ts";
import { projectGitApprovalLayer } from "../../src/project-approval/git.ts";
import { type HostCode, admitProjectHostCode, eventGrant } from "../../src/project-approval/host-code.ts";
import { itemsForDecision } from "../../src/project-approval/masking.ts";
import { TrustScratch, scratchSubject } from "../../src/project-approval/scratch-approval.ts";
import { readApprovedProjectScript } from "../../src/project-approval/scripts.ts";
import {
  HOST_APPROVAL_VERSION,
  HostApprovals,
  makeHostApprovalStore,
} from "../../src/project-approval/store.ts";
import { projectTypeScriptApprovalLayer } from "../../src/project-approval/typescript.ts";
import * as Scratch from "../../src/scratch-app/service.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import * as Planner from "../../src/services/planner.ts";
import * as ProcessRunnerLive from "../../src/services/process-runner.ts";
import * as Tooling from "../../src/services/tooling-engine.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { withStartupFixture } from "./startup-fixture.ts";

const planner = Planner.layer.pipe(
  Layer.provide(
    Layer.mergeAll(Plugins.layerWith({ user: false, app: false }), FileSystem.layer, pathsServiceLayer()),
  ),
  Layer.orDie,
);
setDefaultTimeout(30_000);
const WEB = ServiceName.make("web");
const RECIPE = "../my recipes/sharing";

interface Fork {
  readonly detached?: true;
  readonly isolate?: "full" | "baked" | "cwd";
  readonly noLocalOverrides?: boolean;
  readonly cwdMountTarget?: string;
  /** The Landofile that a recipe renders. The scratch app is made from it, not from the source app. */
  readonly recipe?: string;
  /** The host environment the Landofile can read. */
  readonly env?: Readonly<Record<string, string>>;
  /** As `--trust-project` for the source app. */
  readonly trust?: true;
  /** Starts it from an event step of a project. */
  readonly eventStep?: true;
  /** The answer to a question about host access. Without one, a question refuses the fork. */
  readonly answer?: boolean;
  /** Runs while the question is on screen. */
  readonly beforeAnswer?: () => unknown;
  /** Runs after the start checked its approvals once and before the last check and the apply. */
  readonly beforeApply?: () => unknown;
  /** As `beforeApply`, within the fork's own acquisition. */
  readonly duringStart?: Effect.Effect<unknown>;
  /** Runs with the started fork. */
  readonly use?: (plan: AppPlan) => Effect.Effect<unknown, unknown, StateStore>;
}

/** An app at `source` that mounts `outside/shared`, and what a fork of it does. */
const withApp = async (use: (app: Awaited<ReturnType<typeof makeApp>>) => Promise<void>) => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "lando-fork-outside-")));
  const copied: { edit?: (root: string) => void } = {};
  try {
    await withStartupFixture({}, async (f) => use(await makeApp(f, outside, copied)), {
      planner,
      onEvent: (event) => {
        if (event._tag !== "post-data-transfer") return;
        copied.edit?.(String(event.toEndpoint).replace(/^[^/]*/u, ""));
      },
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
};

const makeApp = async (
  f: Parameters<Parameters<typeof withStartupFixture>[1]>[0],
  outside: string,
  copied: { edit?: (root: string) => void },
) => {
  const root = await realpath(f.sourceRoot);
  const landofile = join(root, ".lando.yml");
  const shared = join(outside, "shared");
  await mkdir(shared);
  await mkdir(join(outside, "elsewhere"));
  await writeFile(join(outside, "token"), "a token");
  await writeFile(join(outside, "other-token"), "another token");
  const text = (mounts: readonly string[], rest = "") => `name: source
provider: test
router:
  enabled: false
services:
  web:
    type: compose
    image: alpine:3.22
    home: false
    tls:
      cert: false
    mounts: ${JSON.stringify(mounts)}
${rest}`;
  const write = (mounts: readonly string[], rest = "", file = ".lando.yml") =>
    writeFile(join(root, file), text(mounts, rest));
  await write([`${shared}:/shared`]);
  const inStore = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(effect.pipe(Effect.provide(f.dependencies)));
  const mover = DataMoverLive.layerWithPrivateFileAccess.pipe(
    Layer.provide(Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess)),
    Layer.provide(RedactionService.layer),
    Layer.provide(f.dependencies),
  );
  const rendering = (landofile: string | undefined) =>
    landofile === undefined
      ? f.dependencies
      : Layer.merge(
          f.dependencies,
          Layer.succeed(
            Scratch.ScratchInitAppPort,
            Scratch.ScratchInitAppPort.of({
              initApp: ({ destination }) => writeFile(join(destination, ".lando.yml"), landofile),
            }),
          ),
        );
  const questions: (Pick<HostApprovalRequiredError, "appRoot" | "items"> & {
    readonly name?: string | undefined;
  })[] = [];
  const hostSteps: string[] = [];
  const exec = (command: string) =>
    Effect.sync(() => {
      hostSteps.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
  const eventRuntime = Layer.mergeAll(
    RedactionService.layer,
    ProcessRunnerLive.layer,
    Tooling.layer.pipe(Layer.provide(testEnvironmentResolverLayer)),
    Layer.succeed(ShellRunner, {
      exec,
      run: exec,
      runScript: (path) => Effect.promise(() => readFile(path, "utf8")).pipe(Effect.flatMap(exec)),
      interactive: () => Effect.die("Unexpected terminal"),
    }),
  );
  return {
    root,
    outside,
    shared,
    landofile,
    copied,
    text,
    write,
    questions,
    applied: f.applied,
    events: f.events,
    hostSteps,
    /** Every approval saved for the source app or a scratch app. */
    saved: () =>
      inStore(
        Effect.gen(function* () {
          const bucket = yield* (yield* StateStore).open({
            root: "userConf",
            key: "host-approvals.json",
            version: HOST_APPROVAL_VERSION,
            schema: HostApprovals,
          });
          return ((yield* bucket.get) ?? []).filter(({ canonicalRoot }) => canonicalRoot.startsWith(f.root));
        }),
      ),
    savedBytes: () => readFile(join(makeLandoPaths().roots.userConfRoot, "host-approvals.json"), "utf8"),
    stateStore: makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
    trust: (env: Readonly<Record<string, string>> = {}) =>
      inStore(
        Effect.flatMap(loadLandofileLayers(root, landofile), (landofile) =>
          admitProjectExposures({ landofile }),
        ).pipe(Effect.provideService(HostExecutionDefaults, { cwd: root, env, platform: "linux" })),
      ),
    trustHostCode: () =>
      inStore(
        Effect.flatMap(loadLandofileLayers(root, landofile), admitProjectHostCode).pipe(
          Effect.provide(Plugins.layerWith({ user: false, app: false })),
          Effect.provideService(HostExecutionDefaults, { cwd: root, env: {}, platform: "linux" }),
        ),
      ),
    destroy: (id: string) =>
      Effect.runPromise(
        Effect.flatMap(ScratchAppService, (scratch) => scratch.destroy(id)).pipe(
          Effect.provide(f.layer),
          Effect.provide(eventRuntime),
          Effect.provide(projectApprovalLayer().pipe(Layer.provide(f.dependencies))),
        ),
      ),
    revoke: () =>
      inStore(
        Effect.gen(function* () {
          yield* (yield* makeHostApprovalStore(yield* StateStore)).revoke(root);
        }),
      ),
    fork: ({
      trust,
      answer,
      beforeAnswer,
      beforeApply,
      duringStart = Effect.void,
      use,
      recipe,
      eventStep,
      env = {},
      ...options
    }: Fork = {}) => {
      const prompt = answer === false ? { allowed: true } : undefined;
      return Effect.runPromiseExit(
        Effect.gen(function* () {
          const service = yield* ScratchAppService;
          const before = f.applied.length;
          yield* service.acquire({
            source: recipe === undefined ? { kind: "fork" } : { kind: "recipe", ref: RECIPE },
            detached: false,
            ...options,
          });
          const plan = f.applied[before];
          if (plan === undefined) return yield* Effect.die("The fork applied no plan.");
          if (use !== undefined) yield* use(plan);
          return plan;
        }).pipe(
          Effect.scoped,
          Effect.provide(Scratch.layer.pipe(Layer.provide(mover), Layer.provideMerge(rendering(recipe)))),
          Effect.provide(eventRuntime),
          Effect.provideService(HostMountPoints, {
            prepare: () =>
              Effect.andThen(
                Effect.promise(async () => void (await beforeApply?.())),
                Effect.asVoid(duringStart),
              ),
          }),
          Effect.provide(
            projectApprovalLayer(undefined, ({ appRoot, name, items }) =>
              Effect.map(itemsForDecision(items), (shown) => {
                questions.push({ appRoot, items: shown, ...(name === undefined ? {} : { name }) });
                beforeAnswer?.();
                if (prompt !== undefined) prompt.allowed = false;
                return answer === true;
              }),
            ).pipe(Layer.provide(f.dependencies)),
          ),
          Effect.provideService(ProjectApprovalPrompt, prompt),
          Effect.provideService(TrustScratch, trust === true),
          Effect.provideService(ApprovalsSettled, eventStep === true),
          Effect.provideService(HostExecutionDefaults, { cwd: root, env, platform: "linux" }),
        ),
      );
    },
  };
};

const started = <E>(exit: Exit.Exit<AppPlan, E>) => {
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
  return exit.value;
};
const sourcesAt = (plan: AppPlan, target: string) =>
  plan.services[WEB]?.mounts.flatMap((mount) =>
    mount.type === "bind" && mount.target === PortablePath.make(target) ? [String(mount.source)] : [],
  );
/** The approval refusal behind a failed fork. */
const refusal = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) throw new Error("Expected the fork to be refused.");
  let error: unknown = Cause.squash(exit.cause);
  while (typeof error === "object" && error !== null && "cause" in error && error.cause !== undefined)
    error = error.cause;
  return error;
};
const needsApproval = { _tag: "HostApprovalRequiredError" };

const HOST_STEPS = `tooling:
  setup:
    service: ":host"
    cmd: echo from-task
events:
  pre-start:
    - cmd: echo from-pre-start
      service: ":host"
  post-start:
    - task: setup
  post-destroy:
    - cmd: echo from-post-destroy
      service: ":host"
`;

test.each(["fork", "recipe"] as const)(
  "%s asks once for mounts and host steps and trusts only that scratch",
  async (kind) => {
    await withApp(async (app) => {
      const mounts = [`${app.shared}:/shared`];
      await app.write(mounts, HOST_STEPS);
      const source = kind === "fork" ? {} : { recipe: app.text(mounts, HOST_STEPS) };
      expect(refusal(await app.fork(source))).toMatchObject({
        ...needsApproval,
        items: expect.arrayContaining([
          expect.objectContaining({ kind: "bind-mount" }),
          expect.objectContaining({ kind: "event-command", path: ["events", "pre-start", 0] }),
        ]),
      });
      expect(app.questions).toHaveLength(1);
      expect(app.hostSteps).toEqual([]);
      expect(app.applied).toEqual([]);
      started(await app.fork({ ...source, trust: true }));
      expect(app.hostSteps).toEqual(["echo from-pre-start", "echo from-task", "echo from-post-destroy"]);
      expect(app.questions).toHaveLength(1);
      expect(await app.saved()).toEqual([]);
    });
  },
);

test("a full fork uses saved source host-step and script approvals without transferring them", async () => {
  await withApp(async (app) => {
    await mkdir(join(app.root, ".lando/scripts"), { recursive: true });
    const script = "# ---\n# desc: Run demo\n# ---\necho from-script\n";
    await writeFile(join(app.root, ".lando/scripts/demo.bun.sh"), script);
    await app.write([], HOST_STEPS.replace("    - task: setup\n", "    - task: setup\n    - task: demo\n"));
    await app.trustHostCode();
    const before = await app.saved();
    expect(before).not.toHaveLength(0);
    started(await app.fork());
    expect(app.hostSteps).toEqual([
      "echo from-pre-start",
      "echo from-task",
      script,
      "echo from-post-destroy",
    ]);
    expect(app.questions).toHaveLength(0);
    expect(await app.saved()).toEqual(before);
  });
});

test("a detached destroy reports the expired scratch-only host approval and still removes the app", async () => {
  await withApp(async (app) => {
    await app.write([], HOST_STEPS);
    const plan = started(await app.fork({ trust: true, detached: true }));
    await app.destroy(plan.id);
    expect(app.hostSteps).toEqual(["echo from-pre-start", "echo from-task"]);
    expect(app.events).toContainEqual(
      expect.objectContaining({
        _tag: "message.warn",
        code: "LANDO_EVENT_STEP_FAILED",
        context: expect.objectContaining({ event: "post-destroy", error: "HostApprovalRequiredError" }),
      }),
    );
    expect(app.events.at(-1)).toMatchObject({ _tag: "post-scratch-destroy" });
    expect(await app.saved()).toEqual([]);
  });
});

const SECRET = (file: string) => `    secrets: [token]
secrets:
  token:
    file: ${JSON.stringify(file)}
`;

test.each(["full", "baked", "cwd"] as const)(
  "an approved app forks without a question (%s)",
  async (isolate) => {
    await withApp(async (app) => {
      await app.write(
        [`${app.shared}:/shared`],
        `    cap_add: [SYS_ADMIN]\n${SECRET(join(app.outside, "token"))}`,
      );
      await app.trust();
      const saved = await app.saved();
      const plan = started(await app.fork({ isolate }));
      expect(sourcesAt(plan, "/shared")).toEqual([app.shared]);
      expect(plan.services[WEB]?.secretFiles).toHaveLength(1);
      expect(app.questions).toEqual([]);
      expect(await app.saved()).toEqual(saved);
    });
  },
);

test("a refused fork names the source app, and approving that app fixes it", async () => {
  await withApp(async (app) => {
    const error = refusal(await app.fork());
    expect(error).toMatchObject({
      ...needsApproval,
      appRoot: app.root,
      message: expect.stringContaining(app.root),
      remediation: expect.stringContaining(`\`lando app:trust\` in ${app.root}`),
      items: [
        {
          kind: "bind-mount",
          file: app.landofile,
          path: ["services", "web", "mounts", 0],
          detail: expect.arrayContaining([expect.stringContaining(app.shared)]),
        },
      ],
    });
    expect(app.questions).toMatchObject([{ appRoot: app.root, items: [{ file: app.landofile }] }]);
    expect(app.applied).toEqual([]);
    await app.trust();
    started(await app.fork());
  });
});

test.each(["trust", "answer"] as const)(
  "a fork approved by %s asks once and approves nothing else",
  async (by) => {
    await withApp(async (app) => {
      const later = (plan: AppPlan) =>
        recheckProjectExposure(plan).pipe(Effect.andThen(recheckProjectExposure(plan)));
      started(await app.fork({ [by]: true, use: later }));
      expect(app.questions).toHaveLength(by === "answer" ? 1 : 0);
      expect(await app.saved()).toEqual([]);
      expect(refusal(await app.fork())).toMatchObject(needsApproval);
    });
  },
);

test("a preview of a trusted fork passes, and a refused one doesn't suggest a flag it can't take", async () => {
  await withApp(async (app) => {
    const link = join(app.outside, "current");
    await symlink(app.shared, link);
    await app.write([`${link}:/shared`]);
    started(
      await app.fork({
        trust: true,
        use: (plan) =>
          Effect.gen(function* () {
            const preview = recheckProjectExposure(plan).pipe(
              Effect.provideService(ProjectApprovalPrompt, { allowed: false, dryRun: "preview" }),
            );
            yield* preview;
            yield* Effect.promise(async () => {
              await rm(link);
              await symlink(join(app.outside, "elsewhere"), link);
            });
            const { remediation } = yield* Effect.flip(preview);
            expect(remediation).toContain("`lando app:trust` in ");
            expect(remediation).toContain("start the fork again");
            expect(remediation).not.toContain("--trust-project");
          }),
      }),
    );
  });
});

test("later operations on a fork ask nothing, and stop when the approval or a link changes", async () => {
  await withApp(async (app) => {
    const link = join(app.outside, "current");
    await symlink(app.shared, link);
    await app.write([`${link}:/shared`]);
    await app.trust();
    started(
      await app.fork({
        use: (plan) =>
          Effect.gen(function* () {
            const start = recheckProjectExposure(plan);
            const reuse = recheckProjectExposure(plan);
            yield* start;
            yield* reuse;
            const refused = Effect.gen(function* () {
              expect(yield* Effect.flip(start)).toMatchObject({ ...needsApproval, appRoot: app.root });
              expect(yield* Effect.flip(reuse)).toMatchObject(needsApproval);
            });

            yield* Effect.promise(async () => {
              await rm(link);
              await symlink(join(app.outside, "elsewhere"), link);
            });
            yield* refused;
            yield* Effect.promise(async () => {
              await rm(link);
              await symlink(app.shared, link);
            });
            yield* start;

            yield* Effect.promise(app.revoke);
            yield* refused;
          }),
      }),
    );
  });
});

test("a fork may use a folder of its source app, which the app itself needs no approval for", async () => {
  await withApp(async (app) => {
    const assets = join(app.root, "assets");
    await mkdir(assets);
    await writeFile(join(app.root, "token"), "a token");
    await app.write([`${assets}:/assets`], SECRET(join(app.root, "token")));
    for (const isolate of ["full", "baked", "cwd"] as const)
      expect(sourcesAt(started(await app.fork({ isolate })), "/assets")).toEqual([assets]);
    // A link there that leaves the app is outside the app, for the fork too.
    await rm(assets, { recursive: true });
    await symlink(app.shared, assets);
    expect(refusal(await app.fork())).toMatchObject(needsApproval);
    await app.trust();
    started(await app.fork());
  });
});

test("a targeted cwd mount and the app's approval hold side by side", async () => {
  await withApp(async (app) => {
    expect(refusal(await app.fork({ cwdMountTarget: "/caller" }))).toMatchObject(needsApproval);
    await app.trust();
    const plan = started(await app.fork({ cwdMountTarget: "/caller" }));
    expect(sourcesAt(plan, "/caller")).toEqual([app.root]);
    expect(sourcesAt(plan, "/shared")).toEqual([app.shared]);
  });
});

const code = (at: ReturnType<HostCode["locate"]>): HostCode => ({
  targets: { tasks: {}, events: {}, isScript: () => false, outsideFiles: new Map() },
  shownSites: [],
  locate: () => at,
});

/** Asks every approval gate about the project at `appRoot`, and says which ones let it through. */
const askEveryGate = (app: App, appRoot: string, answer?: true) => {
  const decide = () => Effect.succeed(answer === true);
  const file = join(appRoot, ".lando.ts");
  const at = { file, layer: "canonical" as const, path: [] };
  const missing = Effect.die("The gate has no approval service.");
  const gates = {
    git: Effect.flatMap(AuthorizeProjectGitHostAccess, (gate) =>
      gate === undefined
        ? missing
        : gate({ appRoot, url: "git@example.test:a/b.git", authentication: "ssh", origin: at }),
    ),
    typescript: Effect.flatMap(AuthorizeProjectTypeScript, (gate) =>
      gate === undefined
        ? missing
        : Effect.flatMap(Effect.orDie(readFileContent(file)), ({ digest }) =>
            gate(appRoot, { filePath: file, digest }),
          ),
    ),
    script: readApprovedProjectScript(appRoot, join(appRoot, ".lando/scripts/hi.bun.sh"), "hi.bun.sh"),
    event: requireApprovals(
      {
        canonicalRoot: appRoot,
        grants: [eventGrant(code(at), "post-start", 0, { cmd: "echo host", service: ":host" })],
      },
      "ask",
    ),
  };
  return Effect.forEach(Object.entries(gates), ([name, gate]) =>
    Effect.exit(gate as Effect.Effect<unknown, HostApprovalRequiredError>).pipe(
      Effect.map((exit) => [name, Exit.isSuccess(exit) ? "approved" : refusal(exit)] as const),
    ),
  ).pipe(
    Effect.map((results) => Object.fromEntries(results)),
    Effect.provide(
      Layer.mergeAll(
        projectGitApprovalLayer(undefined, decide),
        projectTypeScriptApprovalLayer(decide),
        projectApprovalLayer(undefined, decide),
      ).pipe(Layer.provide(Layer.merge(ProcessRunnerLive.layer, Layer.succeed(StateStore, app.stateStore)))),
    ),
  );
};
const everyGate = <A>(result: A) => ({
  git: result,
  typescript: result,
  script: result,
  event: result,
});

test.each(
  (["full", "baked", "cwd"] as const).flatMap((isolate) =>
    (["trust", "answer"] as const).map((by) => [isolate, by] as const),
  ),
)(
  "a %s fork approved by %s passes every gate, saves nothing, and approves no other project",
  async (isolate, by) => {
    await withApp(async (app) => {
      const other = join(app.outside, "other");
      for (const root of [app.root, other]) {
        await mkdir(join(root, ".lando/scripts"), { recursive: true });
        await writeFile(join(root, ".lando.ts"), "export default {};\n");
        await writeFile(join(root, ".lando/scripts/hi.bun.sh"), "echo host\n");
      }
      // The gates read this file. The app itself keeps its YAML form.
      await rm(join(app.root, ".lando.ts"));
      const withLayer = async (root: string) => writeFile(join(root, ".lando.ts"), "export default {};\n");
      await app.trust();
      const saved = await app.savedBytes();
      const seen: unknown[] = [];
      const answer = by === "answer" ? true : undefined;
      const exit = await app.fork({
        isolate,
        ...(by === "trust" ? { trust: true as const } : { answer: true as const }),
        duringStart: Effect.gen(function* () {
          yield* Effect.promise(() => withLayer(app.root));
          seen.push(yield* askEveryGate(app, app.root, answer));
          // A yes holds for the rest of the fork.
          if (answer === true) seen.push(yield* askEveryGate(app, app.root));
          if (answer === undefined) seen.push(yield* askEveryGate(app, other));
        }),
      });
      started(exit);
      expect(seen).toEqual([
        everyGate("approved"),
        answer === true ? everyGate("approved") : everyGate(expect.objectContaining(needsApproval)),
      ]);
      expect(await app.savedBytes()).toEqual(saved);
      expect(await Effect.runPromise(askEveryGate(app, app.root))).toEqual(
        everyGate(expect.objectContaining(needsApproval)),
      );
    });
  },
);

test("a question that only the copy raises names the source app, as its refusal does", async () => {
  await withApp(async (app) => {
    await app.trust();
    let copy = "";
    app.copied.edit = (root) => {
      copy = root;
    };
    const questions: unknown[] = [];
    const refusals: unknown[] = [];
    const path = ["includes", 0];
    started(
      await app.fork({
        duringStart: Effect.gen(function* () {
          const gate = yield* AuthorizeProjectGitHostAccess;
          if (gate === undefined) return yield* Effect.die("The gate has no approval service.");
          refusals.push(
            yield* Effect.flip(
              gate({
                appRoot: copy,
                url: "git@example.test:a/b.git",
                authentication: "ssh",
                origin: { file: join(copy, ".lando.yml"), layer: "canonical", path },
              }),
            ).pipe(Effect.orDie),
          );
        }).pipe(
          Effect.provide(
            projectGitApprovalLayer(undefined, ({ appRoot, items }) =>
              Effect.map(itemsForDecision(items), (shown) => {
                questions.push({ appRoot, items: shown });
                return false;
              }),
            ).pipe(Layer.provide(Layer.succeed(StateStore, app.stateStore))),
          ),
        ),
      }),
    );
    const detail = expect.arrayContaining([expect.stringContaining("git@example.test:a/b.git")]);
    const named = {
      appRoot: app.root,
      items: [{ kind: "git-credentials", file: app.landofile, path, detail }],
    };
    expect(copy).not.toBe("");
    expect(questions).toEqual([named]);
    expect(refusals).toEqual([expect.objectContaining(named)]);
  });
});

test("a copy is named by its source app when Lando's data directory is behind a link", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-fork-linked-")));
  try {
    const [source, managed, directory] = ["source", "managed", "linked"].map((name) => join(temp, name));
    if (source === undefined || managed === undefined || directory === undefined) throw new Error(temp);
    await mkdir(source);
    await mkdir(managed);
    await symlink(managed, directory);
    const fork = {
      source: { directory: source, root: source, pin: await pinProjectApprovalRoot(source) },
      managed: { directory, root: managed, pin: await pinProjectApprovalRoot(directory) },
      full: true,
      trusted: false,
      answered: new Set<string>(),
    };
    const request = { kind: "typescript", path: [], detail: ["Run it"] } as const;
    for (const root of [managed, directory])
      expect(
        scratchSubject(fork, {
          appRoot: root,
          items: [{ ...request, file: join(root, ".lando.yml") }],
        }),
      ).toEqual({ appRoot: source, items: [{ ...request, file: join(source, ".lando.yml") }] });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

type App = Awaited<ReturnType<typeof makeApp>>;
const relink = (link: string, target: string) => {
  rmSync(link, { force: true });
  symlinkSync(target, link);
};

/** Each row approves an app, then tries to give its fork a host path that approval does not cover. */
const attacks: Record<string, (app: App) => Promise<Fork>> = {
  "the copied Landofile gains a mount": async (app) => {
    await app.trust();
    app.copied.edit = (root) =>
      writeFileSync(
        join(root, ".lando.yml"),
        app.text([`${app.shared}:/shared`, `${join(app.outside, "elsewhere")}:/more`]),
      );
    return {};
  },
  "the copied Landofile mounts another folder at the approved target": async (app) => {
    await app.trust();
    app.copied.edit = (root) =>
      writeFileSync(join(root, ".lando.yml"), app.text([`${join(app.outside, "elsewhere")}:/shared`]));
    return {};
  },
  "the copied Landofile makes a read-only mount writable": async (app) => {
    await app.write([`${app.shared}:/shared:ro`]);
    await app.trust();
    app.copied.edit = (root) => writeFileSync(join(root, ".lando.yml"), app.text([`${app.shared}:/shared`]));
    return {};
  },
  "the copied Landofile gains a capability": async (app) => {
    await app.trust();
    app.copied.edit = (root) =>
      writeFileSync(
        join(root, ".lando.yml"),
        app.text([`${app.shared}:/shared`], "    cap_add: [SYS_ADMIN]\n"),
      );
    return {};
  },
  "the copied Landofile gives the secret to a new path": async (app) => {
    const secret = SECRET(join(app.outside, "token"));
    await app.write([], secret);
    await app.trust();
    app.copied.edit = (root) =>
      writeFileSync(
        join(root, ".lando.yml"),
        app.text([], secret.replace("[token]", "\n      - source: token\n        target: other")),
      );
    return {};
  },
  "an override layer appears in the copy": async (app) => {
    await app.trust();
    app.copied.edit = (root) =>
      writeFileSync(
        join(root, ".lando.local.yml"),
        `services:\n  web:\n    mounts: ["${join(app.outside, "elsewhere")}:/more"]\n`,
      );
    return {};
  },
  "leaving out local overrides uncovers another mount": async (app) => {
    await app.write([`${join(app.outside, "elsewhere")}:/shared`]);
    await writeFile(
      join(app.root, ".lando.local.yml"),
      `services:\n  web:\n    mounts: !override ["${app.shared}:/shared"]\n`,
    );
    await app.trust();
    return { noLocalOverrides: true };
  },
  "the source Landofile changed after its approval": async (app) => {
    await app.trust();
    await app.write([`${app.shared}:/shared`, `${join(app.outside, "elsewhere")}:/more`]);
    return {};
  },
  "the approval is revoked": async (app) => {
    await app.trust();
    await app.revoke();
    return {};
  },
  "the approval is revoked while the fork starts": async (app) => {
    await app.trust();
    return { beforeApply: app.revoke };
  },
  "another directory replaces the source app while the fork starts": async (app) => {
    await app.trust();
    return {
      beforeApply: () => {
        renameSync(app.root, `${app.root}-approved`);
        cpSync(`${app.root}-approved`, app.root, { recursive: true });
      },
    };
  },
  "another directory replaces the copy while the fork starts": async (app) => {
    await app.trust();
    let copy = "";
    app.copied.edit = (root) => {
      copy = root;
    };
    return {
      beforeApply: () => {
        renameSync(copy, `${copy}-reviewed`);
        cpSync(`${copy}-reviewed`, copy, { recursive: true });
      },
    };
  },
  "a mounted link leads elsewhere since the approval": async (app) => {
    const link = join(app.outside, "current");
    relink(link, app.shared);
    await app.write([`${link}:/shared`]);
    await app.trust();
    relink(link, join(app.outside, "elsewhere"));
    return {};
  },
  "a mounted link leads elsewhere while the fork starts": async (app) => {
    const link = join(app.outside, "current");
    relink(link, app.shared);
    await app.write([`${link}:/shared`]);
    await app.trust();
    return { beforeApply: () => relink(link, join(app.outside, "elsewhere")) };
  },
  "the project's secret link leads elsewhere since the approval": async (app) => {
    relink(join(app.root, "token"), join(app.outside, "token"));
    await app.write([], SECRET("./token"));
    await app.trust();
    relink(join(app.root, "token"), join(app.outside, "other-token"));
    return {};
  },
  "the copied include link leads elsewhere": async (app) => {
    relink(join(app.root, "linked"), app.shared);
    await app.write([], "    appMount:\n      target: /srv/app\n      includes: [./linked/]\n");
    await app.trust();
    app.copied.edit = (root) => relink(join(root, "linked"), join(app.outside, "elsewhere"));
    return {};
  },
};

test.each(Object.keys(attacks))("a fork is refused when %s", async (name) => {
  await withApp(async (app) => {
    const options = await attacks[name]?.(app);
    const saved = await app.saved();
    const exit = await app.fork(options);
    expect(refusal(exit)).toMatchObject({ ...needsApproval, appRoot: app.root });
    expect(app.applied).toEqual([]);
    for (const approval of await app.saved()) expect(saved).toContainEqual(approval);
  });
});

test("a refused recipe scratch names the recipe, lists its items, and offers only what works", async () => {
  await withApp(async (app) => {
    // Nothing that is approved for the working directory's app counts for a recipe.
    await app.trust();
    const recipe = app.text([`${app.shared}:/shared`]);
    const error = refusal(await app.fork({ recipe }));
    expect(error).toMatchObject({
      ...needsApproval,
      message: expect.stringContaining(`recipe "${RECIPE}"`),
      remediation: expect.stringContaining("`--trust-project`"),
      items: [
        {
          kind: "bind-mount",
          path: ["services", "web", "mounts", 0],
          detail: expect.arrayContaining([expect.stringContaining(app.shared)]),
        },
      ],
    });
    expect((error as HostApprovalRequiredError).remediation).not.toContain("app:trust");
    expect(app.questions).toMatchObject([
      { name: expect.stringContaining(`recipe "${RECIPE}"`), items: [{ kind: "bind-mount" }] },
    ]);
    expect(app.applied).toEqual([]);
  });
});

test.each(["fork", "recipe"])("a no to a %s isn't followed by the same list again", async (kind) => {
  await withApp(async (app) => {
    const recipe = kind === "recipe" ? app.text([`${app.shared}:/shared`]) : undefined;
    const error = refusal(
      await app.fork({ answer: false, ...(recipe === undefined ? {} : { recipe }) }),
    ) as HostApprovalRequiredError;
    expect(error).toMatchObject({ ...needsApproval, message: expect.stringContaining("didn't approve") });
    expect(error.items).toMatchObject([{ kind: "bind-mount" }]);
    expect(wasDeclined(error.items)).toBe(true);
    expect(app.questions).toHaveLength(1);
  });
});

test.each(["trust", "answer"] as const)(
  "a recipe scratch approved by %s asks at most once, saves nothing, and approves no other project",
  async (by) => {
    await withApp(async (app) => {
      const recipe = app.text(
        [`${app.shared}:/shared`],
        `    cap_add: [SYS_ADMIN]\n${SECRET(join(app.outside, "token"))}`,
      );
      await writeFile(join(app.root, ".lando.ts"), "export default {};\n");
      await mkdir(join(app.root, ".lando/scripts"), { recursive: true });
      await writeFile(join(app.root, ".lando/scripts/hi.bun.sh"), "echo host\n");
      const seen: unknown[] = [];
      const plan = started(
        await app.fork({
          recipe,
          [by]: true,
          duringStart: Effect.gen(function* () {
            seen.push(yield* askEveryGate(app, app.root));
          }),
          use: (plan) => Effect.andThen(recheckProjectExposure(plan), recheckProjectExposure(plan)),
        }),
      );
      expect(sourcesAt(plan, "/shared")).toEqual([app.shared]);
      expect(plan.services[WEB]?.secretFiles).toHaveLength(1);
      expect(app.questions).toHaveLength(by === "answer" ? 1 : 0);
      expect(seen).toEqual([everyGate(expect.objectContaining(needsApproval))]);
      expect(await app.saved()).toEqual([]);
      expect(refusal(await app.fork({ recipe }))).toMatchObject(needsApproval);
    });
  },
);

test("an event step can't approve the recipe scratch it starts", async () => {
  await withApp(async (app) => {
    const recipe = app.text([`${app.shared}:/shared`]);
    expect(refusal(await app.fork({ recipe, trust: true, answer: true, eventStep: true }))).toMatchObject({
      ...needsApproval,
      message: expect.stringContaining(RECIPE),
      remediation: expect.stringContaining("start the scratch app yourself"),
    });
    expect(app.questions).toEqual([]);
    expect(app.applied).toEqual([]);
  });
});

test("a recipe scratch stops when its folder is replaced or a mounted link moves after the approval", async () => {
  await withApp(async (app) => {
    const link = join(app.outside, "current");
    const changes = [
      {
        beforeApply: () => relink(link, join(app.outside, "elsewhere")),
        says: "The scratch app from recipe",
      },
      {
        beforeApply: () => {
          const scratch = join(app.root, "../scratch");
          for (const id of readdirSync(scratch)) {
            const root = join(scratch, id, "root");
            renameSync(root, `${root}-approved`);
            cpSync(`${root}-approved`, root, { recursive: true });
          }
        },
        says: "The scratch app's directory was moved, replaced",
      },
    ];
    for (const { beforeApply, says } of changes) {
      relink(link, app.shared);
      expect(
        refusal(await app.fork({ recipe: app.text([`${link}:/shared`]), trust: true, beforeApply })),
      ).toMatchObject({ ...needsApproval, message: expect.stringContaining(says) });
    }
    expect(app.applied).toEqual([]);
  });
});

/** Each row makes a check of an approved or trusted fork fail for a reason that no approval changes. */
const failedChecks: Record<
  string,
  (app: App) => {
    readonly fork: Fork;
    readonly says: RegExp;
    readonly fix: RegExp;
    readonly restore?: () => void;
  }
> = {
  "the source app is replaced": (app) => ({
    fork: {
      trust: true,
      beforeApply: () => {
        renameSync(app.root, `${app.root}-approved`);
        cpSync(`${app.root}-approved`, app.root, { recursive: true });
      },
    },
    says: /project directory was moved, replaced/u,
    fix: /run the command again/u,
  }),
  "the copy is replaced": (app) => {
    let copy = "";
    app.copied.edit = (root) => {
      copy = root;
    };
    return {
      fork: {
        trust: true,
        beforeApply: () => {
          renameSync(copy, `${copy}-reviewed`);
          cpSync(`${copy}-reviewed`, copy, { recursive: true });
        },
      },
      says: /scratch app's directory was moved, replaced/u,
      fix: /run the command again/u,
    };
  },
  "a link changes while the question is open": (app) => {
    const link = join(app.outside, "current");
    relink(link, app.shared);
    writeFileSync(app.landofile, app.text([`${link}:/shared`]));
    return {
      fork: { answer: true, beforeAnswer: () => relink(link, join(app.outside, "elsewhere")) },
      says: /leads somewhere else/u,
      fix: /run the command again/u,
    };
  },
  "a copied secret is moved to the source app after planning": (app) => {
    const token = join(app.root, "token");
    writeFileSync(token, "the source's token");
    writeFileSync(app.landofile, app.text([], SECRET("./token")));
    let copy = "";
    app.copied.edit = (root) => {
      copy = root;
    };
    return {
      fork: { beforeApply: () => relink(join(copy, "token"), token) },
      says: /leads somewhere else/u,
      fix: /run the command again/u,
    };
  },
  "a link leads nowhere": (app) => {
    const link = join(app.outside, "current");
    relink(link, join(app.outside, "nowhere"));
    writeFileSync(app.landofile, app.text([`${link}:/shared`]));
    return { fork: { trust: true }, says: /can't tell where/u, fix: /broken link/u };
  },
  "the approval store cannot be read": () => {
    const store = join(makeLandoPaths().roots.userConfRoot, "host-approvals.json");
    rmSync(store, { force: true });
    mkdirSync(store);
    return {
      fork: { trust: true },
      says: /saved approvals/u,
      fix: /host-approvals\.json/u,
      restore: () => rmSync(store, { recursive: true }),
    };
  },
};

test.each(Object.keys(failedChecks))(
  "a fork refused because %s says so, not that it needs approval",
  async (name) => {
    await withApp(async (app) => {
      const row = failedChecks[name]?.(app);
      if (row === undefined) throw new Error(name);
      const error = refusal(await app.fork(row.fork).finally(row.restore));
      expect(error).toMatchObject({
        ...needsApproval,
        appRoot: app.root,
        message: expect.stringMatching(row.says),
        remediation: expect.stringMatching(row.fix),
        items: [{ file: app.landofile }],
      });
      const { message, remediation, items } = error as HostApprovalRequiredError;
      expect(`${message} ${remediation}`).not.toMatch(/app:trust|--trust-project|needs approval/u);
      expect(JSON.stringify([message, items])).not.toContain("scratch/");
      expect(app.applied).toEqual([]);
    });
  },
);

test("an approved link inside the app gives the fork the same reviewed file and include", async () => {
  await withApp(async (app) => {
    relink(join(app.root, "token"), join(app.outside, "token"));
    relink(join(app.root, "linked"), app.shared);
    await app.write(
      [],
      `    appMount:\n      target: /srv/app\n      includes: [./linked/]\n${SECRET("./token")}`,
    );
    await app.trust();
    started(await app.fork());
    expect(app.questions).toEqual([]);
  });
});

test("a full fork still drops an outside relative bind, even when the app itself may mount it", async () => {
  await withApp(async (app) => {
    const beside = join(app.root, "../beside");
    await mkdir(beside);
    await app.write(["../beside:/beside"]);
    await app.trust();
    expect(sourcesAt(started(await app.fork()), "/beside")).toEqual([]);
  });
});

test.each(["inside", "outside"] as const)(
  "a full fork follows the source app's secret link %s, never a changed outside link from the copy",
  async (where) => {
    await withApp(async (app) => {
      const token = where === "inside" ? join(app.root, "token") : join(app.outside, "token");
      const link = where === "inside" ? join(app.root, "../current-token") : join(app.root, "current-token");
      if (where === "inside") await writeFile(token, "an inside token");
      relink(link, token);
      await app.write([], SECRET(relative(app.root, link)));
      await app.trust();
      app.copied.edit = (root) => {
        if (where === "inside") writeFileSync(join(root, "token"), "the copy's token");
        else relink(join(root, "current-token"), join(app.outside, "other-token"));
      };

      const plan = started(
        await app.fork({
          use: (plan) =>
            Effect.gen(function* () {
              if (where === "inside")
                expect(yield* Effect.promise(() => readFile(join(plan.root, "token"), "utf8"))).toBe(
                  "the copy's token",
                );
            }),
        }),
      );
      const expected = where === "inside" ? join(plan.root, "token") : token;
      expect(plan.services[WEB]?.secretFiles).toMatchObject([{ source: { kind: "file", path: expected } }]);
      expect(app.questions).toEqual([]);
    });
  },
);

const HOST_ENV = { SCRATCH_REGION: "north" };
const READS_ENV = '    environment:\n      REGION: "{{ env.SCRATCH_REGION }}"\n';
const environmentItem = {
  kind: "environment",
  path: ["services", "web", "environment", "REGION"],
  detail: ["Read SCRATCH_REGION from your environment"],
};

test("a scratch app from a recipe asks before it reads the environment, and trust saves nothing", async () => {
  await withApp(async (app) => {
    const options = { recipe: app.text([], READS_ENV), env: HOST_ENV };
    expect(refusal(await app.fork(options))).toMatchObject({ ...needsApproval, items: [environmentItem] });
    expect(app.applied).toEqual([]);
    started(await app.fork({ ...options, trust: true }));
    expect(await app.saved()).toEqual([]);
  });
});

test("a fork asks for the variables its source app reads until that app is approved", async () => {
  await withApp(async (app) => {
    await app.write([], READS_ENV);
    const options = { env: HOST_ENV };
    expect(refusal(await app.fork(options))).toMatchObject({ ...needsApproval, items: [environmentItem] });
    started(await app.fork({ ...options, trust: true }));
    expect(await app.saved()).toEqual([]);
    await app.trust(HOST_ENV);
    const asked = app.questions.length;
    for (const isolate of ["full", "baked", "cwd"] as const) started(await app.fork({ ...options, isolate }));
    expect(app.questions).toHaveLength(asked);
  });
});
