import { expect, setDefaultTimeout, test } from "bun:test";
import { access, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import {
  buildCommandResultEnvelope,
  failureOutcomeFromCause,
  identityRedactor,
} from "@lando/sdk/command-result";
import {
  HostApprovalRequiredError,
  ProviderUnavailableError,
  StateStoreError,
  WorkspaceSourceError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, ServiceName, WorkspaceReceipt } from "@lando/sdk/schema";
import { ProcessRunner, StateStore } from "@lando/sdk/services";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { projectTypeScriptApprovalLayer } from "../../src/project-approval/typescript.ts";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { workspaceFolder } from "../../src/workspaces/folder.ts";
import { type WorkspaceInventory, workspaceObserver } from "../../src/workspaces/local/observe.ts";
import { type CreateWorkspaceOptions, openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

// Each test sets up a real Git project, plans it, and creates a workspace.
setDefaultTimeout(30_000);

const services =
  "  web:\n    type: nginx\n    routes:\n      - hostname: shop.lndo.site\n        scheme: http\n" +
  "  database:\n    type: postgres\n";

const smallClaim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };

const commitProject = async (fixture: LocalFixture) => {
  await fixture.projectFile(
    ".lando.yml",
    `name: ${fixture.projectName}\nprovider: test\nrouter:\n  enabled: false\nservices:\n${services}`,
  );
  fixture.git(fixture.projectRoot, "add", "-A");
  fixture.git(fixture.projectRoot, "commit", "-qm", "workspace services");
};

const locationOf = (fixture: LocalFixture) =>
  Effect.runPromise(fixture.provide(whereAmI(fixture.projectRoot)));

const workspacesOf = (fixture: LocalFixture, location: Awaited<ReturnType<typeof locationOf>>) =>
  Effect.runPromise(fixture.provide(openLocalWorkspaces(location)));

const create = async (
  fixture: LocalFixture,
  options: CreateWorkspaceOptions = { name: fixture.workspaceName, ...smallClaim },
) => {
  const location = await locationOf(fixture);
  const workspaces = await workspacesOf(fixture, location);
  return Effect.runPromise(fixture.provide(workspaces.create(options)));
};

const clientRequestId = async (fixture: LocalFixture) => {
  const rows = await Effect.runPromise(
    fixture.provide(Effect.flatMap(workspaceClient(fixture.projectRoot), (client) => client.list)),
  );
  const request = rows[0]?.pendingRequests[0];
  if (request?.method !== "create") throw new Error("No create is pending.");
  return request.requestId;
};

const runningInventory = (root: string): WorkspaceInventory => {
  const providerId = ProviderId.make("test");
  const base = {
    app: AppId.make("shop-workspace"),
    providerId,
    service: ServiceName.make("web"),
    appRoot: AbsolutePath.make(root),
    publications: { status: "unknown" as const },
  };
  return {
    dataRoot: root,
    providerIds: [providerId],
    snapshots: [
      {
        providerId,
        runtimeObservation: { state: "running" },
        services: [{ ...base, status: "running" }],
        volumes: [],
        appliedPlans: [],
      },
    ],
    appliedPlans: [],
    confirmedProviderIds: [providerId],
    idleProviderIds: [],
    newerVersionIssues: [],
    appliedStateErrors: [],
    ownershipErrors: new Map(),
    unobservedHoldingsFailures: [],
    recordedOwnershipFailures: [],
    dataRootError: undefined,
    listError: undefined,
    recordedAt: () => Effect.succeed(new Set()),
  };
};

test("create returns directory and routes, ignores the local override, and leaves records untouched when refused", () =>
  withLocalFixture({ services, routes: true }, async (fixture) => {
    await commitProject(fixture);
    const created = await create(fixture);
    const workspace = created.receipt.workspace;
    if (workspace === undefined) throw new Error("Expected a workspace.");
    const folder = workspace.directory;
    if (folder === undefined) throw new Error("Expected the workspace directory.");
    expect(workspace.state).toBe("running");
    expect(created.receipt.completed).toEqual(["checkout", "activate"]);
    expect(folder).toBe(
      workspaceFolder(fixture.projectRoot, fixture.workspaceName, created.receipt.workspaceId),
    );
    await access(folder);
    expect(fixture.git(folder, "status", "--porcelain")).toBe("");
    expect(fixture.git(folder, "rev-parse", "--git-common-dir")).toBe(".git");
    expect(fixture.git(folder, "check-ignore", ".lando.local.yml")).toBe(".lando.local.yml");
    expect(workspace.services).toEqual(["web", "database"]);
    expect(workspace.claim).toMatchObject({
      ...smallClaim,
      enforcement: "advisory",
      enforcementReason: "provider-unsupported",
    });
    expect(workspace.routes).toEqual([
      expect.stringMatching(/^http:\/\/shop--fix-cart-[0-9a-f]{8}\.lndo\.site:38080$/u),
    ]);
    expect(created.details).toMatchObject({
      appName: expect.stringMatching(/^shop-fix-cart-[0-9a-f]{8}$/u),
      databases: [{ service: "database", copies: true }],
    });

    const clientBefore = await readFile(fixture.clientPath, "utf8");
    const targetBefore = await readFile(fixture.targetPath, "utf8");
    await fixture.projectFile("untracked.txt", "not committed\n");
    const location = await locationOf(fixture);
    const workspaces = await workspacesOf(fixture, location);
    const refused = await Effect.runPromise(
      Effect.flip(workspaces.create({ name: "second", ...smallClaim })).pipe(fixture.provide),
    );
    expect(refused).toBeInstanceOf(WorkspaceSourceError);
    expect(refused).toMatchObject({ reason: "source-dirty" });
    expect("context" in refused).toBe(false);
    expect(await readFile(fixture.clientPath, "utf8")).toBe(clientBefore);
    expect(await readFile(fixture.targetPath, "utf8")).toBe(targetBefore);
  }));

test("creating from a workspace refuses nesting and only offers a ref the project holds", () =>
  withLocalFixture({ services }, async (fixture) => {
    await commitProject(fixture);
    const created = await create(fixture);
    const folder = created.receipt.workspace?.directory;
    if (folder === undefined) throw new Error("Expected a workspace folder.");
    const location = await Effect.runPromise(fixture.provide(whereAmI(folder)));
    const workspaces = await workspacesOf(fixture, location);
    const refuse = () =>
      Effect.runPromise(Effect.flip(fixture.provide(workspaces.create({ name: "nested", ...smallClaim }))));
    const commit = fixture.git(folder, "rev-parse", "HEAD");
    const shared = await refuse();
    expect(shared).toMatchObject({
      reason: "not-main-worktree",
      remediation: expect.stringContaining(`lando workspace:create nested --ref ${commit}`),
    });
    fixture.git(folder, "commit", "--allow-empty", "-qm", "workspace only");
    const earlier = await Effect.runPromise(
      Effect.flip(fixture.provide(workspaces.create({ name: "nested", ref: "HEAD~1", ...smallClaim }))),
    );
    expect(earlier).toMatchObject({
      reason: "not-main-worktree",
      remediation: expect.stringContaining(`lando workspace:create nested --ref ${commit}`),
    });
    const local = await refuse();
    if (!(local instanceof WorkspaceSourceError)) throw local;
    expect(local).toMatchObject({ reason: "not-main-worktree" });
    expect(local.remediation).not.toContain("--ref");
    const invalid = await Effect.runPromise(
      Effect.flip(fixture.provide(workspaces.create({ name: "Bad Name", ...smallClaim }))),
    );
    expect(invalid).toMatchObject({ _tag: "CommandInputValidationError", field: "name", reason: "invalid" });
  }));

test("create retains its running receipt if the folder lookup fails", () =>
  withLocalFixture({ services }, async (fixture) => {
    await commitProject(fixture);
    const workspaces = await workspacesOf(fixture, await locationOf(fixture));
    const created = await Effect.runPromise(
      fixture.provide(
        Effect.gen(function* () {
          const store = yield* StateStore;
          return yield* workspaces
            .create({
              name: fixture.workspaceName,
              ...smallClaim,
            })
            .pipe(
              Effect.provideService(StateStore, {
                ...store,
                open: (spec) =>
                  spec.namespace === "workspaces" && spec.key === "target.json" && fixture.observeCalls() > 0
                    ? Effect.fail(
                        new StateStoreError({
                          reason: "io",
                          operation: "open",
                          remediation: "Restore access to the workspace store.",
                        }),
                      )
                    : store.open(spec),
              }),
            );
        }),
      ),
    );
    expect(created.receipt).toMatchObject({
      delivery: "settled",
      completed: ["checkout", "activate"],
      workspace: { state: "running" },
    });
    expect(created.receipt.workspace?.directory).toBeUndefined();
  }));

test("checks a fresh name before checking whether the checkout root is an app", () =>
  withLocalFixture({}, async (fixture) => {
    await rm(join(fixture.projectRoot, ".lando.yml"));
    const workspaces = await workspacesOf(fixture, await locationOf(fixture));
    const invalid = await Effect.runPromise(
      Effect.flip(fixture.provide(workspaces.create({ name: "Bad Name", ...smallClaim }))),
    );
    expect(invalid).toMatchObject({ _tag: "CommandInputValidationError", field: "name", reason: "invalid" });
  }));

const typeScriptProject = async (fixture: LocalFixture) => {
  await rm(join(fixture.projectRoot, ".lando.yml"));
  await fixture.projectFile(
    ".lando.ts",
    `export default ${JSON.stringify({
      name: fixture.projectName,
      provider: "test",
      router: { enabled: false },
      services: { web: { type: "nginx" } },
    })};\n`,
  );
  fixture.git(fixture.projectRoot, "add", "-A");
  fixture.git(fixture.projectRoot, "commit", "-qm", "TypeScript Landofile");
  const workspaces = await workspacesOf(fixture, await locationOf(fixture));
  return () =>
    Effect.runPromiseExit(
      fixture.provide(
        workspaces
          .create({ name: fixture.workspaceName, ...smallClaim })
          .pipe(Effect.provide(projectTypeScriptApprovalLayer())),
      ),
    );
};

test("asks about the project's TypeScript layer before it stores a request, then about the workspace's", () =>
  withLocalFixture({ services, interactive: true }, async (fixture) => {
    const attempt = await typeScriptProject(fixture);
    const declined = await attempt();
    if (!Exit.isFailure(declined)) throw new Error("Created without the project's approval.");
    expect(failureOutcomeFromCause(declined.cause).error).toMatchObject({
      _tag: "HostApprovalRequiredError",
      appRoot: fixture.projectRoot,
    });
    expect(fixture.interaction.confirmCalls).toEqual([expect.stringContaining(fixture.projectRoot)]);
    await expect(access(fixture.clientPath)).rejects.toMatchObject({ code: "ENOENT" });

    fixture.prompt.allowed = true;
    fixture.interaction.answer = true;
    fixture.interaction.confirmCalls.length = 0;
    const created = await attempt();
    if (!Exit.isSuccess(created)) throw new Error("The approved project created no workspace.");
    const { directory, state, trust } = created.value.receipt.workspace ?? {};
    expect({ state, trust }).toEqual({ state: "running", trust: "workspace-approved" });
    expect(fixture.interaction.confirmCalls).toEqual([
      expect.stringContaining(fixture.projectRoot),
      expect.stringContaining(String(directory)),
    ]);
  }));

test("--trust-project approves the project and the new workspace, and nothing when create refuses first", () =>
  withLocalFixture({ services }, async (fixture) => {
    const attempt = await typeScriptProject(fixture);
    const trustedRoots = new Set<string>();
    Object.assign(fixture.prompt, { trustedRoots });
    await fixture.projectFile("untracked.txt", "not committed\n");
    const dirty = await attempt();
    if (!Exit.isFailure(dirty)) throw new Error("Created from a dirty checkout.");
    expect(failureOutcomeFromCause(dirty.cause).error).toMatchObject({ reason: "source-dirty" });
    expect(trustedRoots.size).toBe(0);

    await rm(join(fixture.projectRoot, "untracked.txt"));
    const created = await attempt();
    if (!Exit.isSuccess(created)) throw new Error("--trust-project created no workspace.");
    const { directory, state, trust } = created.value.receipt.workspace ?? {};
    expect({ state, trust }).toEqual({ state: "running", trust: "workspace-approved" });
    expect([...trustedRoots]).toEqual([fixture.projectRoot, String(directory)]);
    expect(fixture.interaction.confirmCalls).toEqual([]);
  }));

test("a retry recovers the published checkout at its stored commit even after the project moves and becomes dirty", () =>
  withLocalFixture({ services }, async (fixture) => {
    await commitProject(fixture);
    const commit = fixture.git(fixture.projectRoot, "rev-parse", "HEAD");
    const folder = await interruptPublishedCheckout(fixture);
    const requestId = await clientRequestId(fixture);
    fixture.git(fixture.projectRoot, "commit", "--allow-empty", "-qm", "HEAD moved");
    await fixture.projectFile("untracked.txt", "dirty\n");
    const retried = await create(fixture, { requestId });
    expect(retried.receipt.workspace).toMatchObject({
      state: "running",
      commit,
      directory: folder,
    });
    expect(fixture.git(folder, "rev-parse", "HEAD")).toBe(commit);
    expect(await readdir(`${fixture.projectRoot}.workspaces`)).toEqual([basename(folder)]);
  }));

const interruptPublishedCheckout = async (fixture: LocalFixture): Promise<string> => {
  const workspaces = await workspacesOf(fixture, await locationOf(fixture));
  const published = Deferred.makeUnsafe<string>();
  const fiber = Effect.runFork(
    fixture.provide(
      Effect.gen(function* () {
        const runner = yield* ProcessRunner;
        yield* workspaces.create({ name: fixture.workspaceName, ...smallClaim }).pipe(
          Effect.provideService(ProcessRunner, {
            ...runner,
            run: (options) => {
              // The first Git command in the final checkout runs after publication and before the pin is saved.
              const root = options.env?.GIT_WORK_TREE;
              return root?.startsWith(`${fixture.projectRoot}.workspaces${sep}`) === true
                ? Deferred.succeed(published, root).pipe(Effect.andThen(Effect.never))
                : runner.run(options);
            },
          }),
        );
      }),
    ),
  );
  try {
    return await Effect.runPromise(Deferred.await(published).pipe(Effect.timeout("10 seconds")));
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
};

test("resuming after checkout does not ask for new workspace approval", () =>
  withLocalFixture({ services, interactive: true }, async (fixture) => {
    await commitProject(fixture);
    const folder = await interruptPublishedCheckout(fixture);
    const requestId = await clientRequestId(fixture);
    await writeFile(join(folder, ".lando.user.ts"), "export default {};\n");
    const workspaces = await workspacesOf(fixture, await locationOf(fixture));
    const retried = await Effect.runPromise(Effect.exit(fixture.provide(workspaces.create({ requestId }))));
    if (!Exit.isFailure(retried)) throw new Error("Resume started without workspace approval.");
    const outcome = failureOutcomeFromCause(retried.cause);
    expect(outcome.error).toBeInstanceOf(HostApprovalRequiredError);
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "settled",
      workspace: { state: "stopped", reason: "approval-required", directory: folder },
    });
    const replayed = await Effect.runPromise(Effect.exit(fixture.provide(workspaces.create({ requestId }))));
    if (!Exit.isFailure(replayed)) throw new Error("The replay lost the approval failure.");
    expect(failureOutcomeFromCause(replayed.cause)).toMatchObject({
      error: { _tag: "HostApprovalRequiredError" },
      workspaceReceipt: { workspace: { state: "stopped", directory: folder } },
    });
    expect(fixture.interaction.confirmCalls).toEqual([]);
  }));

test("a failed activation with live containers retains the owner error and exposes the partial receipt", () =>
  withLocalFixture(
    {
      services,
      onApply: (phase, plan) =>
        phase === "after"
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: plan.provider,
                operation: "apply",
                message: "The provider lost contact after creating the containers.",
                remediation: "Check the provider connection.",
              }),
            )
          : Effect.void,
    },
    async (fixture) => {
      await commitProject(fixture);
      const workspaces = await workspacesOf(fixture, await locationOf(fixture));
      const created = await Effect.runPromise(
        Effect.exit(fixture.provide(workspaces.create({ name: fixture.workspaceName, ...smallClaim }))),
      );
      if (!Exit.isFailure(created)) throw new Error("Create succeeded without a complete activation.");
      const parent = `${fixture.projectRoot}.workspaces`;
      const [folder] = await readdir(parent);
      if (folder === undefined) throw new Error("Expected a published checkout.");
      const response = await Effect.runPromise(
        buildCommandResultEnvelope({
          command: "apps:workspace:create",
          resultSchema: WorkspaceReceipt,
          outcome: failureOutcomeFromCause(created.cause),
          redactor: identityRedactor,
        }),
      );
      expect(response).toMatchObject({
        ok: false,
        error: {
          _tag: "ProviderUnavailableError",
          message: "The provider lost contact after creating the containers.",
          remediation: "Check the provider connection.",
          context: {
            receipt: {
              completed: ["checkout"],
              delivery: "unfinished",
              workspace: {
                state: "partial",
                directory: join(parent, folder),
                claim: { enforcement: "pending" },
              },
              next: [
                { kind: "supersede", id: "apps:workspace:start" },
                { kind: "supersede", id: "apps:workspace:stop" },
                { kind: "inspect", id: "apps:workspace:status" },
                { kind: "resume", id: "apps:workspace:create" },
              ],
            },
          },
        },
      });
    },
  ));

test("a mutation observes the provider once after the step and once for the receipt details", () =>
  withLocalFixture({ services, routes: true }, async (fixture) => {
    await commitProject(fixture);
    await create(fixture);
    expect(fixture.observeCalls()).toBe(2);
  }));

test.each(["absent", "running"] as const)(
  "a create interrupted during activate retries as outcome-unknown with the app %s",
  (state) => {
    const reached = Deferred.makeUnsafe<void>();
    return withLocalFixture(
      {
        services,
        routes: true,
        onApply: (phase) =>
          phase === (state === "absent" ? "before" : "after")
            ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      },
      async (fixture) => {
        await commitProject(fixture);
        const location = await locationOf(fixture);
        const workspaces = await workspacesOf(fixture, location);
        const fiber = Effect.runFork(
          fixture.provide(workspaces.create({ name: fixture.workspaceName, ...smallClaim })),
        );
        try {
          await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("10 seconds")));
        } finally {
          await Effect.runPromise(Fiber.interrupt(fiber));
        }
        const requestId = await clientRequestId(fixture);
        const result = await Effect.runPromise(
          Effect.exit(fixture.provide(workspaces.create({ requestId }))),
        );
        if (!Exit.isFailure(result)) throw new Error("Retry reported a proven activation.");
        const { error: retried, workspaceReceipt } = failureOutcomeFromCause(result.cause);
        if (!(retried instanceof WorkspaceUncertainError)) throw retried;
        expect(retried).toMatchObject({
          reason: "outcome-unknown",
          context: {
            receipt: {
              delivery: "unfinished",
              workspace: { state: "partial" },
            },
          },
        });
        const folder = workspaceFolder(
          fixture.projectRoot,
          fixture.workspaceName,
          retried.context?.receipt?.workspaceId ?? "",
        );
        expect(workspaceReceipt?.workspace?.directory).toBe(folder);
        await access(folder);
        expect(await readdir(`${fixture.projectRoot}.workspaces`)).toHaveLength(1);
      },
    );
  },
);

test("no-pin observe checks runtime only for a verified checkout", () =>
  withLocalFixture({}, async (fixture) => {
    const workspace = fixture.workspaceState();
    const path = workspaceFolder(fixture.projectRoot, fixture.workspaceName, fixture.workspaceId);
    const observe = (inventory: Effect.Effect<WorkspaceInventory>) =>
      Effect.runPromise(Effect.scoped(workspaceObserver(fixture.host, inventory)(workspace)));
    const never = Effect.die(new Error("The inventory must not be observed without a verified folder."));
    expect(await observe(never)).toEqual({
      runtime: "absent",
      drained: true,
    });

    await mkdir(path, { recursive: true });
    const foreign = await observe(never);
    expect(foreign).toEqual({ runtime: "absent", drained: true });

    fixture.git(path, "init", "-q", "--initial-branch=main");
    await writeFile(join(path, ".git", "lando-workspace"), `${fixture.workspaceId}\n`);
    expect(await observe(Effect.succeed(runningInventory(path)))).toEqual({ runtime: "running" });

    await rm(join(path, ".git", "config"));
    expect(await observe(never)).toEqual({ runtime: "unknown" });
  }));
