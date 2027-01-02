import { expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { ProcessRunner, StateStore } from "@lando/sdk/services";
import { Deferred, Effect, Fiber, Layer } from "effect";
import {
  loadUserLandofileFile,
  resolveDesiredAppTargetReadOnlyAtRoot,
} from "../../src/landofile/app-resolution.ts";
import {
  pinProjectApprovalRoot,
  projectApprovalLayer,
  withProjectApprovalTransaction,
} from "../../src/project-approval/authorize.ts";
import { recheckProjectExposure } from "../../src/project-approval/exposure.ts";
import { admitProjectHostCode } from "../../src/project-approval/host-code.ts";
import { requirePlanEnvironment } from "../../src/project-approval/plan-exposure.ts";
import { makeHostApprovalStore } from "../../src/project-approval/store.ts";
import {
  projectTypeScriptApprovalLayer,
  revokeProjectHostApproval,
} from "../../src/project-approval/typescript.ts";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { performCheckout } from "../../src/workspaces/local/checkout.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

// Each test sets up a real Git project, plans it, and creates a workspace.
setDefaultTimeout(30_000);

const smallClaim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };
const services = "  web:\n    type: nginx\n";

const landofile = (web: string, rest = "") =>
  `name: shop\nprovider: test\nrouter:\n  enabled: false\nservices:\n  web:\n    type: nginx\n${web}${rest}`;
const mounts = (...entries: readonly (readonly [source: string, target: string, readOnly?: boolean])[]) =>
  `    mounts:\n${entries
    .map(
      ([source, target, readOnly = true]) =>
        `      - type: bind\n        source: ${JSON.stringify(source)}\n        target: ${target}\n        readOnly: ${readOnly}\n`,
    )
    .join("")}`;

const approvals = Layer.merge(projectApprovalLayer(), projectTypeScriptApprovalLayer());

const open = (fixture: LocalFixture) =>
  Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces).pipe(Effect.provide(approvals));
const create = (fixture: LocalFixture, name = fixture.workspaceName) =>
  fixture.provide(
    open(fixture).pipe(
      Effect.flatMap((workspaces) => workspaces.create({ name, ...smallClaim })),
      Effect.provide(approvals),
    ),
  );
const start = (fixture: LocalFixture, workspace = fixture.workspaceName) =>
  fixture.provide(
    open(fixture).pipe(
      Effect.flatMap((workspaces) => workspaces.start({ workspace })),
      Effect.provide(approvals),
    ),
  );

const stop = (fixture: LocalFixture) =>
  fixture.provide(
    open(fixture).pipe(
      Effect.flatMap((workspaces) => workspaces.stop({ workspace: fixture.workspaceName })),
      Effect.provide(approvals),
    ),
  );

/** The plan that `lando start` makes in a folder, with the questions it asks. */
const plainStart = (fixture: LocalFixture, root: string) =>
  fixture.provide(
    resolveDesiredAppTargetReadOnlyAtRoot(AbsolutePath.make(root), "available", "create").pipe(
      Effect.provide(approvals),
    ),
  );
/** What a tooling task and a one-off container check in a folder. */
const tooling = (fixture: LocalFixture, root: string) =>
  fixture.provide(
    resolveDesiredAppTargetReadOnlyAtRoot(AbsolutePath.make(root), "available", "existing").pipe(
      Effect.tap(({ plan }) => requirePlanEnvironment(plan, "check")),
      Effect.tap(({ plan }) => recheckProjectExposure(plan)),
      Effect.provide(approvals),
    ),
  );

const inTerminal = async <A>(fixture: LocalFixture, work: () => Promise<A>) => {
  fixture.interaction.interactive = true;
  fixture.interaction.answer = true;
  try {
    return await work();
  } finally {
    fixture.interaction.interactive = false;
    fixture.interaction.answer = false;
  }
};
/** Commit `text` as the project's Landofile, and say yes to everything it asks. */
const approveProject = async (fixture: LocalFixture, text: string) => {
  await fixture.projectFile(".lando.yml", text);
  fixture.git(fixture.projectRoot, "add", "-A");
  fixture.git(fixture.projectRoot, "commit", "-qm", "landofile", "--allow-empty");
  await inTerminal(fixture, () => Effect.runPromise(plainStart(fixture, fixture.projectRoot)));
  fixture.interaction.confirmCalls.length = 0;
};
const revoke = async (fixture: LocalFixture, root: string) => {
  const pin = await pinProjectApprovalRoot(root);
  await Effect.runPromise(fixture.provide(revokeProjectHostApproval(root, pin)));
};
const approvedRoots = (fixture: LocalFixture) =>
  Effect.runPromise(
    fixture.provide(
      StateStore.pipe(
        Effect.flatMap(makeHostApprovalStore),
        Effect.flatMap((store) => store.listRoots),
      ),
    ),
  );
const refusal = async <A, E>(effect: Effect.Effect<A, E>) => {
  const error = await Effect.runPromise(Effect.flip(effect));
  if (!(error instanceof HostApprovalRequiredError)) throw error;
  return error;
};
/** What each refused item is about: where in the Landofile, or the name of a variable. */
const asked = ({ items }: HostApprovalRequiredError) =>
  items.map(({ kind, path }) => [kind, ...path].join(" "));
const folderOf = ({
  receipt,
}: {
  readonly receipt: { readonly workspace?: { readonly directory?: string } };
}) => {
  const folder = receipt.workspace?.directory;
  if (folder === undefined) throw new Error("Expected a workspace folder.");
  return folder;
};
const outsideFolder = async (fixture: LocalFixture, name = "shared") => {
  const path = join(fixture.parent, name);
  await mkdir(path, { recursive: true });
  return path;
};
/** A project with one approved outside mount, and a running workspace that uses it. */
const withSharedMount = (
  check: (fixture: LocalFixture, folder: string, shared: string) => Promise<void>,
  options: { readonly interactive?: boolean } = {},
) =>
  withLocalFixture({ services, routes: false, ...options }, async (fixture) => {
    const shared = await outsideFolder(fixture);
    await approveProject(fixture, landofile(mounts([shared, "/shared"])));
    await check(fixture, folderOf(await Effect.runPromise(create(fixture))), shared);
  });

test("a workspace and every later command in its folder use what the project already has approved", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const shared = await outsideFolder(fixture);
    const files = {
      secret: join(shared, "token"),
      env: join(shared, "web.env"),
      agent: join(shared, "agent"),
    };
    await writeFile(files.secret, "hunter2\n");
    await writeFile(files.env, "MODE=dev\n");
    // An SSH agent that holds no keys.
    using _agent = Bun.listen({
      unix: files.agent,
      socket: { data: (socket) => void socket.end(new Uint8Array([0, 0, 0, 5, 12, 0, 0, 0, 0])) },
    });
    await approveProject(
      fixture,
      landofile(
        `${mounts([shared, "/shared", false])}    env_file:\n      - ${files.env}\n    secrets:\n      - token\n    environment:\n      CONFIG: "{{ env.XDG_CONFIG_HOME }}"\n      KEY: "\${secret:SHOP_KEY}"\n    cap_add:\n      - SYS_PTRACE\n`,
        `secrets:\n  token:\n    file: ${files.secret}\nsshAgent:\n  mode: host\n  socket: ${files.agent}\n`,
      ),
    );

    const created = await Effect.runPromise(create(fixture));
    // The agent relay is a process of its own, and lives until the workspace stops.
    await using _running = {
      [Symbol.asyncDispose]: async () => void (await Effect.runPromise(stop(fixture))),
    };
    const folder = folderOf(created);
    expect(created.receipt.workspace).toMatchObject({ state: "running", trust: "inherited" });
    await Effect.runPromise(start(fixture));
    await Effect.runPromise(plainStart(fixture, folder));
    await Effect.runPromise(tooling(fixture, folder));

    expect(fixture.interaction.confirmCalls).toEqual([]);
    expect(await approvedRoots(fixture)).toEqual([fixture.projectRoot]);

    await revoke(fixture, fixture.projectRoot);
    const refused = await refusal(plainStart(fixture, folder));
    expect(new Set(refused.items.map(({ kind }) => kind))).toEqual(
      new Set([
        "bind-mount",
        "env-file",
        "secret-file",
        "environment",
        "secret-reference",
        "container-security",
        "agent-forwarding",
      ]),
    );
  }));

test("a path that leaves the project with ../ is the same approved folder in a workspace", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const shared = await outsideFolder(fixture);
    await approveProject(fixture, landofile(mounts(["../shared", "/shared"])));
    const before = await readdir(fixture.parent);
    const created = await Effect.runPromise(create(fixture));
    const folder = folderOf(created);
    expect(created.receipt.workspace).toMatchObject({ state: "running", trust: "inherited" });
    expect(fixture.interaction.confirmCalls).toEqual([]);
    const plan = fixture.appliedPlans.find(({ root }) => root === folder);
    expect(Object.values(plan?.services ?? {}).flatMap((service) => service.mounts)).toContainEqual(
      expect.objectContaining({ type: "bind", source: shared, target: "/shared" }),
    );
    const added = (await readdir(fixture.parent)).filter((name) => !before.includes(name));
    expect(added.filter((name) => name !== "runtime.json")).toEqual([basename(folder)]);
  }));

test("revoking in the project ends it at the next check, and approving in a terminal brings it back", () =>
  withSharedMount(async (fixture, folder) => {
    await revoke(fixture, fixture.projectRoot);

    const refused = await refusal(start(fixture));
    expect(asked(refused)).toEqual(["bind-mount services web mounts 0"]);
    expect(refused.message).toBe("The workspace needs your approval before it can start.");
    expect(refused.remediation).toBe(`Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`);
    expect(asked(await refusal(tooling(fixture, folder)))).toEqual(["bind-mount services web mounts 0"]);

    const { receipt } = await inTerminal(fixture, () => Effect.runPromise(start(fixture)));
    expect(receipt.workspace).toMatchObject({ state: "running" });
    expect(fixture.interaction.confirmCalls).toHaveLength(1);
    expect(await approvedRoots(fixture)).toEqual([folder]);
    await Effect.runPromise(tooling(fixture, folder));
  }));

test.each([
  [
    "one more mount",
    "services web mounts 1",
    (shared: string, other: string) => mounts([shared, "/shared"], [other, "/other"]),
  ],
  ["write access", "services web mounts 0", (shared: string) => mounts([shared, "/shared", false])],
  [
    "another place in the container",
    "services web mounts 0",
    (shared: string) => mounts([shared, "/elsewhere"]),
  ],
] as const)("%s in the workspace's Landofile asks about that alone", (_name, path, web) =>
  withSharedMount(async (fixture, folder, shared) => {
    const other = await outsideFolder(fixture, "other");
    await writeFile(join(folder, ".lando.yml"), landofile(web(shared, other)));
    expect(asked(await refusal(start(fixture)))).toEqual([`bind-mount ${path}`]);

    await inTerminal(fixture, () => Effect.runPromise(start(fixture)));
    const [question] = fixture.interaction.confirmCalls;
    expect(fixture.interaction.confirmCalls).toHaveLength(1);
    expect(question).toContain("Allow this?");
    await Effect.runPromise(tooling(fixture, folder));
  }),
);

test("a mount whose link leads somewhere else now is a new question", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const link = join(fixture.parent, "link");
    await symlink(await outsideFolder(fixture), link, "junction");
    await approveProject(fixture, landofile(mounts([link, "/shared"])));
    await Effect.runPromise(create(fixture));
    await rm(link);
    await symlink(await outsideFolder(fixture, "private"), link, "junction");
    expect(asked(await refusal(start(fixture)))).toEqual(["bind-mount services web mounts 0"]);
  }));

test("what runs on the host is asked about again, and alone", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const shared = await outsideFolder(fixture);
    await approveProject(
      fixture,
      landofile(
        `${mounts([shared, "/shared"])}    readiness:\n      target: host\n      command: ["true"]\n`,
        'events:\n  post-start:\n    - cmd: "true"\n      service: ":host"\n',
      ),
    );
    const refused = await refusal(create(fixture));
    expect(asked(refused).toSorted()).toEqual([
      "event-command events post-start 0",
      "readiness-command services web readiness command",
    ]);
  }));

test("approving the project after a refused create is enough for the workspace too", () =>
  withSharedMount(async (fixture) => {
    await revoke(fixture, fixture.projectRoot);
    expect(asked(await refusal(create(fixture, "later")))).toEqual(["bind-mount services web mounts 0"]);

    await inTerminal(fixture, () => Effect.runPromise(plainStart(fixture, fixture.projectRoot)));
    const { receipt } = await Effect.runPromise(start(fixture, "later"));
    expect(receipt.workspace).toMatchObject({ state: "running", trust: "inherited" });
  }));

test("access that the project gave up before the workspace was created cannot be brought back", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const shared = await outsideFolder(fixture);
    const old = await outsideFolder(fixture, "old");
    const both = landofile(mounts([shared, "/shared"], [old, "/old"]));
    await approveProject(fixture, both);
    await approveProject(fixture, landofile(mounts([shared, "/shared"])));
    const folder = folderOf(await Effect.runPromise(create(fixture)));
    await writeFile(join(folder, ".lando.yml"), both);
    expect(asked(await refusal(start(fixture)))).toEqual(["bind-mount services web mounts 1"]);
  }));

test("a copy of the folder, a folder put in its place, and a replaced project get nothing", () =>
  withSharedMount(async (fixture, folder) => {
    const mount = ["bind-mount services web mounts 0"];
    const copy = `${folder}-copy`;
    await cp(folder, copy, { recursive: true });
    expect(asked(await refusal(plainStart(fixture, copy)))).toEqual(mount);

    const original = `${folder}-original`;
    await rename(folder, original);
    await rename(copy, folder);
    expect(asked(await refusal(plainStart(fixture, folder)))).toEqual(mount);
    await rm(folder, { recursive: true });
    await rename(original, folder);
    await Effect.runPromise(plainStart(fixture, folder));

    const moved = `${fixture.projectRoot}-moved`;
    await rename(fixture.projectRoot, moved);
    await cp(moved, fixture.projectRoot, { recursive: true });
    expect(asked(await refusal(plainStart(fixture, folder)))).toEqual(mount);
  }));

test("a workspace on an offer records nothing of the project's access", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    await approveProject(fixture, landofile(mounts([await outsideFolder(fixture), "/shared"])));
    const commit = fixture.git(fixture.projectRoot, "rev-parse", "HEAD");
    const scope = { ...fixture.scope, offer: { label: "shop", generation: "1" } };
    const command = fixture.checkoutCommand(
      fixture.workspaceState({ scope, commit }),
      fixture.create({ scope, commit }),
    );
    expect(
      Object.keys(await Effect.runPromise(fixture.provide(performCheckout(fixture.host, command)))),
    ).toEqual(["step", "checkout"]);
  }));

test("a ledger that is damaged or missing, or a record without the project's access, only means a question", () =>
  withSharedMount(async (fixture, folder) => {
    const mount = ["bind-mount services web mounts 0"];
    const { plan: planned } = await Effect.runPromise(plainStart(fixture, folder));
    const saved = await readFile(fixture.targetPath, "utf8");
    const older = JSON.parse(saved, (key, value) => (key === "projectAccess" ? undefined : value));
    await writeFile(fixture.targetPath, JSON.stringify(older));
    expect(asked(await refusal(start(fixture)))).toEqual(mount);

    await writeFile(fixture.targetPath, "{");
    const lookup = fixture.provide(recheckProjectExposure(planned).pipe(Effect.provide(approvals)));
    expect(asked(await refusal(lookup))).toEqual(mount);
    // A start must know the workspace's limits, so it doesn't get as far as asking.
    expect(await Effect.runPromise(Effect.flip(plainStart(fixture, folder)))).toMatchObject({
      _tag: "StateStoreError",
      reason: "decode",
    });
    await rm(fixture.targetPath);
    expect(asked(await refusal(plainStart(fixture, folder)))).toEqual(mount);
  }));

test("app:trust in the folder saves approvals of its own", () =>
  withSharedMount(async (fixture, folder) => {
    await Effect.runPromise(
      fixture.provide(
        withProjectApprovalTransaction(
          loadUserLandofileFile(join(folder, ".lando.yml")).pipe(Effect.flatMap(admitProjectHostCode)),
          folder,
        ).pipe(Effect.provide(approvals)),
      ),
    );
    expect(await approvedRoots(fixture)).toEqual([fixture.projectRoot, folder]);
    await revoke(fixture, fixture.projectRoot);
    const { receipt } = await Effect.runPromise(start(fixture));
    expect(receipt.workspace).toMatchObject({ state: "running" });
  }));

test.each(["readable", "broken", "replaced"] as const)(
  "a create that died after its folder appeared goes on with a project that is %s",
  (project) =>
    withLocalFixture({ services, routes: false }, async (fixture) => {
      const shared = await outsideFolder(fixture);
      await approveProject(fixture, landofile(mounts([shared, "/shared"])));
      const published = Deferred.makeUnsafe<void>();
      const fiber = Effect.runFork(
        fixture.provide(
          Effect.gen(function* () {
            const runner = yield* ProcessRunner;
            const workspaces = yield* open(fixture);
            return yield* workspaces.create({ name: fixture.workspaceName, ...smallClaim }).pipe(
              Effect.provide(approvals),
              Effect.provideService(ProcessRunner, {
                ...runner,
                run: (options) =>
                  // The first Git command in the final checkout runs before the pin is saved.
                  options.env?.GIT_WORK_TREE?.startsWith(`${fixture.projectRoot}.`) === true
                    ? Deferred.succeed(published, undefined).pipe(Effect.andThen(Effect.never))
                    : runner.run(options),
              }),
            );
          }),
        ),
      );
      try {
        await Effect.runPromise(Deferred.await(published).pipe(Effect.timeout("10 seconds")));
      } finally {
        await Effect.runPromise(Fiber.interrupt(fiber));
      }
      const [row] = await Effect.runPromise(
        fixture.provide(Effect.flatMap(workspaceClient(fixture.projectRoot), (client) => client.list)),
      );
      const requestId = row?.pendingRequests[0]?.requestId;
      if (requestId === undefined) throw new Error("No create is pending.");
      if (project === "broken") await fixture.projectFile(".lando.yml", "name: [\n");

      const resumed = fixture.provide(
        open(fixture).pipe(
          Effect.flatMap((workspaces) => workspaces.create({ requestId })),
          Effect.provide(approvals),
        ),
      );
      if (project === "broken") {
        expect(asked(await refusal(resumed))).toEqual(["bind-mount services web mounts 0"]);
        return;
      }
      if (project === "replaced") {
        const original = `${fixture.projectRoot}.original`;
        await rename(fixture.projectRoot, original);
        await cp(original, fixture.projectRoot, { recursive: true });
        await Effect.runPromise(Effect.flip(resumed));
        await rm(fixture.projectRoot, { recursive: true });
        await rename(original, fixture.projectRoot);
        // What another folder at the project's path used doesn't count as the project's.
        expect(asked(await refusal(start(fixture)))).toEqual(["bind-mount services web mounts 0"]);
        return;
      }
      const { receipt } = await Effect.runPromise(resumed);
      expect(receipt.workspace).toMatchObject({ state: "running", trust: "inherited" });
    }),
);

test("a project never reads the workspace ledger, and a folder with its own approvals reads it only to plan", () =>
  withSharedMount(async (fixture, folder) => {
    await revoke(fixture, fixture.projectRoot);
    // The folder first: what the project has approved would leave it nothing to ask.
    for (const [root, reads] of [
      [folder, 1],
      [fixture.projectRoot, 0],
    ] as const) {
      await inTerminal(fixture, () => Effect.runPromise(plainStart(fixture, root)));
      const opened: string[] = [];
      await Effect.runPromise(
        fixture.provide(
          Effect.gen(function* () {
            const store = yield* StateStore;
            yield* resolveDesiredAppTargetReadOnlyAtRoot(AbsolutePath.make(root), "available", "create").pipe(
              Effect.provide(approvals),
              Effect.provideService(StateStore, {
                ...store,
                open: (spec) => {
                  opened.push(spec.key);
                  return store.open(spec);
                },
              }),
            );
          }),
        ),
      );
      expect(opened).toContain("host-approvals.json");
      expect(opened.filter((key) => key === "target.json")).toHaveLength(reads);
    }
  }));
