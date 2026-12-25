import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostFileScope } from "@lando/data-mover/host-file";
import { writeApproval } from "@lando/landofile/approval-text";
import { loadLandofileFile } from "@lando/landofile/service";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Result } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import { withHostStepApproval } from "../../src/operations/event-host-admission.ts";
import { eventStepSites } from "../../src/planner/invocation-authority.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectEventApprovalLayer, requireProjectEvent } from "../../src/project-approval/events.ts";
import { admitProjectHostCode } from "../../src/project-approval/host-code.ts";
import { HostApprovals } from "../../src/project-approval/store.ts";
import type { ResolvedToolingCommandStepLeaf } from "../../src/tooling/step-runner.ts";
import { planApp } from "../plan-app.ts";

let temp = "";
let project = "";
let landofile = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-outside-files-")));
  project = join(temp, "project");
  landofile = join(project, ".lando.yml");
  await mkdir(join(project, "dumps"), { recursive: true });
  await mkdir(join(temp, "elsewhere"));
  await writeFile(join(project, "dumps/inside.sql"), "select 1;\n");
  for (const name of ["one.sql", "two.sql"]) await writeFile(join(temp, "elsewhere", name), "select 2;\n");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const base = `name: fixture
services:
  web:
    type: compose
    image: alpine:3.22
    home: false
tooling:
  load:
    service: web
    cmd: echo load
`;
const importStep = (file: string, command = "db:import") =>
  `    - command: ${command}\n      args:\n        file: ${JSON.stringify(file)}\n`;

/** The input of a looped step, as its first item fills it in. */
const withFirstItem = <V>(step: object, input: Readonly<Record<string, V>>) =>
  Object.fromEntries(
    Object.entries(input).map(([name, value]) => [
      name,
      typeof value === "string" && "for" in step && Array.isArray(step.for)
        ? value.replace("{{ item }}", String(step.for[0]))
        : value,
    ]),
  );

const approvals = () => {
  const store = makeTestStateStore().service;
  const startWith = <A>(run: (leaf: ResolvedToolingCommandStepLeaf) => Effect.Effect<A>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const loaded = yield* loadLandofileFile(landofile);
        const plan = yield* planApp(
          {
            purpose: "create",
            landofile: loaded,
            providerCapabilities: TestRuntimeProvider.capabilities,
          },
          PluginRegistryLayer.layer,
        );
        const authorize = yield* requireProjectEvent;
        const step = plan.events?.["post-start"]?.[0]?.step;
        if (authorize === undefined || step === undefined || typeof step === "string" || !("command" in step))
          return yield* Effect.die("missing event step");
        return yield* withHostStepApproval(
          plan,
          "post-start",
          {
            authoredIndex: 0,
            source: "project",
            silent: false,
            ignoreError: false,
            kind: "command",
            command: String(withFirstItem(step, { command: step.command }).command),
            flags: "flags" in step ? withFirstItem(step, step.flags ?? {}) : {},
            args: "args" in step ? (step.args ?? {}) : {},
            raw: [],
          },
          (index, reached) =>
            authorize({
              appRoot: project,
              file: landofile,
              event: "post-start",
              index,
              step,
              ...eventStepSites(plan, "post-start", index),
              ...(reached === undefined ? {} : { reached }),
            }),
          run,
        ).pipe(Effect.result);
      }).pipe(
        Effect.provide(projectEventApprovalLayer()),
        Effect.provide(PluginRegistryLayer.layer),
        Effect.provideService(StateStore, store),
      ),
    );
  return {
    scopes: () =>
      Effect.runPromise(
        store.open({ root: "userConf", key: "host-approvals.json", version: 1, schema: HostApprovals }).pipe(
          Effect.flatMap((bucket) => bucket.get),
          Effect.map((stored) => (stored ?? []).map(({ scope }) => scope)),
        ),
      ),
    trust: () =>
      Effect.runPromise(
        loadLandofileFile(landofile).pipe(
          Effect.flatMap(admitProjectHostCode),
          Effect.map((items) => items.map((item) => writeApproval(item))),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provideService(StateStore, store),
        ),
      ),
    /** What a start does with the first post-start step: the refusal, or the read scope it runs with. */
    start: () => startWith(() => Effect.service(HostFileScope)),
    /** The flags that the command of the first post-start step gets. */
    flags: () => startWith(({ flags }) => Effect.succeed(flags)),
  };
};

const lint = () =>
  Effect.runPromise(appConfigLint({ cwd: project }).pipe(Effect.provide(PluginRegistryLayer.layer)));
const listed = async () => (await lint()).violations.filter(({ rule }) => rule === "landofile.host-access");

const refusal = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) && result.failure instanceof HostApprovalRequiredError ? result.failure.items : [];

describe("event steps that name a file", () => {
  const link = () => symlink(join(temp, "elsewhere/one.sql"), join(project, "dumps/shop.sql"));

  test("a direct outside path runs after app:trust approves it", async () => {
    const file = join(temp, "elsewhere/one.sql");
    await writeFile(landofile, `${base}events:\n  post-start:\n${importStep(file)}`);
    const { trust, start } = approvals();
    expect(refusal(await start())).toEqual([
      expect.objectContaining({
        kind: "event-command",
        path: ["events", "post-start", 0],
        detail: expect.arrayContaining([expect.stringContaining(`${file} is outside the project`)]),
      }),
    ]);
    await trust();
    expect(await start()).toEqual(Result.succeed({ root: project, approved: file }));
  });

  test.each(["db:import", "db:seed", "db:export"])(
    "%s asks for a link that leaves the project, and again when the link moves",
    async (command) => {
      await link();
      await writeFile(landofile, `${base}events:\n  post-start:\n${importStep("dumps/shop.sql", command)}`);
      const { trust, start } = approvals();
      const detail = (target: string) =>
        `dumps/shop.sql leads to ${join(temp, "elsewhere", target)}, outside the project`;
      expect(refusal(await start())).toEqual([
        expect.objectContaining({
          detail: expect.arrayContaining([expect.stringContaining(detail("one.sql"))]),
        }),
      ]);
      expect(await listed()).toEqual([
        expect.objectContaining({
          severity: "info",
          reason: "event-command",
          path: ["events", "post-start", 0],
          detail: expect.arrayContaining([expect.stringContaining(detail("one.sql"))]),
        }),
      ]);
      await trust();
      expect(await start()).toEqual(
        Result.succeed({ root: project, approved: join(temp, "elsewhere/one.sql") }),
      );

      await unlink(join(project, "dumps/shop.sql"));
      await symlink(join(temp, "elsewhere/two.sql"), join(project, "dumps/shop.sql"));
      expect(refusal(await start())).toEqual([
        expect.objectContaining({
          detail: expect.arrayContaining([expect.stringContaining(detail("two.sql"))]),
        }),
      ]);
    },
  );

  test("an outside path counts when an item names the command, and asks again when the link moves", async () => {
    await link();
    const looped = importStep("dumps/shop.sql", '"{{ item }}"\n      for: ["db:import"]');
    await writeFile(landofile, `${base}events:\n  post-start:\n${looped}`);
    const { trust, start } = approvals();
    expect(refusal(await start())).toHaveLength(1);
    expect(await listed()).toHaveLength(1);
    const target = join(temp, "elsewhere/one.sql");
    expect(await trust()).toMatchObject([{ outside: [{ leadsTo: { kind: "path", target } }] }]);
    expect(await start()).toEqual(Result.succeed({ root: project, approved: target }));

    await unlink(join(project, "dumps/shop.sql"));
    await symlink(join(temp, "elsewhere/two.sql"), join(project, "dumps/shop.sql"));
    expect(refusal(await start())).toHaveLength(1);
  });

  test("a hook reached through a tooling command is refused and approved with its link", async () => {
    await link();
    await writeFile(
      landofile,
      `${base}events:\n  post-start:\n    - command: app:load\n  pre-load:\n${importStep("dumps/shop.sql")}`,
    );
    const { trust, start } = approvals();
    expect(refusal(await start()).map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        ["events", "post-start", 0],
        ["events", "pre-load", 0],
      ]),
    );
    await trust();
    expect(Result.isSuccess(await start())).toBe(true);
    await unlink(join(project, "dumps/shop.sql"));
    await symlink(join(temp, "elsewhere/two.sql"), join(project, "dumps/shop.sql"));
    expect(refusal(await start()).map(({ path }) => path)).toContainEqual(["events", "pre-load", 0]);
  });

  test("a linked parent directory leaves the project too", async () => {
    await symlink(join(temp, "elsewhere"), join(project, "shared"));
    await writeFile(landofile, `${base}events:\n  post-start:\n${importStep("shared/new.sql", "db:export")}`);
    expect(refusal(await approvals().start())).toEqual([
      expect.objectContaining({
        detail: expect.arrayContaining([
          expect.stringContaining(
            `shared/new.sql leads to ${join(temp, "elsewhere/new.sql")}, outside the project`,
          ),
        ]),
      }),
    ]);
  });

  test("approving a dangling link does not approve the file that later appears", async () => {
    const target = join(temp, "elsewhere/later.sql");
    await symlink(target, join(project, "dumps/shop.sql"));
    await writeFile(landofile, `${base}events:\n  post-start:\n${importStep("dumps/shop.sql")}`);
    const { trust, start } = approvals();
    expect(refusal(await start())).toEqual([
      expect.objectContaining({
        detail: expect.arrayContaining([
          expect.stringContaining(`dumps/shop.sql is a link to ${target}, which does not exist`),
        ]),
      }),
    ]);
    await trust();
    expect(await start()).toEqual(Result.succeed({ root: project }));
    await writeFile(target, "select 3;\n");
    expect(refusal(await start())).toHaveLength(1);
  });

  test("app:trust reports each file its approval lets a step reach", async () => {
    await link();
    const missing = join(temp, "elsewhere/later.sql");
    await symlink(missing, join(project, "dumps/dangling.sql"));
    await symlink("loop.sql", join(project, "dumps/loop.sql"));
    const direct = join(temp, "elsewhere/two.sql");
    await writeFile(
      landofile,
      `${base}events:
  post-start:
${importStep("dumps/shop.sql")}${importStep("dumps/inside.sql")}${importStep(direct, "db:export")}    - command: db:import
      for: [shop]
      args:
        file: "dumps/{{ item }}.sql"
  pre-stop:
${importStep("dumps/dangling.sql", "db:export")}${importStep("dumps/loop.sql")}`,
    );
    const reached = (await approvals().trust()).map(({ path, outside }) => [path, outside]);
    expect(reached).toEqual([
      [
        ["events", "post-start", 0],
        [{ path: "dumps/shop.sql", leadsTo: { kind: "path", target: join(temp, "elsewhere/one.sql") } }],
      ],
      [["events", "post-start", 2], [{ path: direct, leadsTo: { kind: "path", target: direct } }]],
      [["events", "post-start", 3], [{ path: "dumps/{{ item }}.sql", leadsTo: { kind: "decided-at-run" } }]],
      [
        ["events", "pre-stop", 0],
        [{ path: "dumps/dangling.sql", leadsTo: { kind: "dangling", target: missing } }],
      ],
      [["events", "pre-stop", 1], [{ path: "dumps/loop.sql", leadsTo: { kind: "unreadable" } }]],
    ]);
  });

  test.each([
    ["a file in the project", "dumps/inside.sql"],
    ["a missing file", "dumps/missing.sql"],
    ["a link that stays in the project", "dumps/alias.sql"],
  ])("%s needs no approval and reads only the project", async (_name, file) => {
    await symlink("inside.sql", join(project, "dumps/alias.sql"));
    await writeFile(landofile, `${base}events:\n  post-start:\n${importStep(file)}`);
    expect(await approvals().start()).toEqual(Result.succeed({ root: project }));
    expect(await listed()).toEqual([]);
  });
});

describe("event steps that name an app folder", () => {
  const folderStep = (command: string, flag: string, path: string, loop = "") =>
    `${base}events:\n  post-start:\n    - command: ${command}\n${loop}      flags:\n        ${flag}: ${JSON.stringify(path)}\n`;
  const steps = [
    ["db:seed", "from-path"],
    ["db:snapshots:prune", "from-path"],
    ["app:destroy", "root"],
  ] as const;
  const relink = async (name: string, target: string) => {
    await unlink(join(project, name)).catch(() => undefined);
    await symlink(target, join(project, name));
  };

  test.each(steps)(
    "%s --%s gets the approved folder, and asks again when the link moves",
    async (command, flag) => {
      const [one, two] = [join(temp, "elsewhere/one"), join(temp, "elsewhere/two")];
      await relink("source", one);
      await writeFile(landofile, folderStep(command, flag, "source"));
      const { trust, start, flags } = approvals();
      const detail = `source is a link to ${one}, which does not exist`;
      expect(refusal(await start())).toEqual([
        expect.objectContaining({ detail: expect.arrayContaining([expect.stringContaining(detail)]) }),
      ]);
      expect(await listed()).toEqual([
        expect.objectContaining({ detail: expect.arrayContaining([expect.stringContaining(detail)]) }),
      ]);
      expect(await trust()).toMatchObject([
        { outside: [{ path: "source", leadsTo: { kind: "dangling", target: one } }] },
      ]);
      expect(await flags()).toEqual(Result.succeed({ [flag]: one }));
      await relink("source", two);
      expect(refusal(await flags())).toEqual([
        expect.objectContaining({ detail: expect.arrayContaining([expect.stringContaining(two)]) }),
      ]);
    },
  );

  test("a folder inside the project is covered too, though the result lists only outside ones", async () => {
    await relink("source", join(project, "dumps"));
    await writeFile(landofile, folderStep("db:seed", "from-path", "source"));
    const { trust, flags } = approvals();
    const approved = await trust();
    expect(approved).toMatchObject([{ detail: expect.arrayContaining([expect.stringContaining("source")]) }]);
    expect(approved[0]).not.toHaveProperty("outside");
    expect(await flags()).toEqual(Result.succeed({ "from-path": join(project, "dumps") }));
    await relink("source", project);
    expect(refusal(await flags())).toHaveLength(1);
  });

  test("a folder that an item names can't go through a link in the project", async () => {
    const loop = "      for: [elsewhere]\n";
    await writeFile(landofile, folderStep("db:seed", "from-path", join(temp, "{{ item }}"), loop));
    const direct = approvals();
    expect(await direct.trust()).toMatchObject([{ outside: [{ leadsTo: { kind: "decided-at-run" } }] }]);
    expect(await direct.flags()).toEqual(Result.succeed({ "from-path": join(temp, "elsewhere") }));

    await relink("elsewhere", join(temp, "elsewhere"));
    await writeFile(landofile, folderStep("db:seed", "from-path", "{{ item }}", loop));
    const linked = approvals();
    await linked.trust();
    expect(await linked.flags()).toMatchObject({
      failure: {
        _tag: "ToolingCompileError",
        message: expect.stringContaining("does not cover that folder"),
      },
    });
  });

  test.each([
    ["an item that is text", "[dumps]", "db:seed", "from-path", "{{ item }}"],
    ["text, for a command that an item names", '["db:seed"]', "{{ item }}", "from-path", "dumps"],
    ["text, for a destroy that an item names", '["app:destroy"]', "{{ item }}", "root", "dumps"],
  ])("a folder inside the project may come from %s", async (_name, items, command, flag, path) => {
    await writeFile(landofile, folderStep(JSON.stringify(command), flag, path, `      for: ${items}\n`));
    const { trust, flags } = approvals();
    expect(refusal(await flags())).toHaveLength(1);
    await trust();
    expect(await flags()).toEqual(Result.succeed({ [flag]: join(project, "dumps") }));
  });

  test("a folder Lando can't follow is refused even when approved", async () => {
    await relink("loop", "loop");
    await writeFile(landofile, folderStep("app:destroy", "root", "loop"));
    const { trust, flags } = approvals();
    expect(await trust()).toMatchObject([{ outside: [{ leadsTo: { kind: "unreadable" } }] }]);
    expect(await flags()).toMatchObject({
      failure: {
        _tag: "ToolingCompileError",
        message: expect.stringContaining("cannot tell where loop leads"),
      },
    });
  });
});

describe("lint lists what app:trust approves", () => {
  test("templated targets, plugin commands and host tasks are listed", async () => {
    await writeFile(
      landofile,
      `${base}  deploy:
    service: ":host"
    cmd: echo deploy
  pick:
    service: ":target"
    cmd: echo pick
    flags:
      target:
        default: web
events:
  post-start:
    - for: [deploy]
      task: "{{ item }}"
    - task: deploy
    - command: app:from-a-plugin
    - task: load
    - cmd: echo host
      service: ":host"
`,
    );
    const { trust, scopes } = approvals();
    await trust();
    const paths = (await listed()).map(({ path }) => path);
    expect(
      paths.map((path) => (path[0] === "events" ? ["event", ...path.slice(1)] : path.slice(0, 2)).join(":")),
    ).toEqual(await scopes());
    expect(paths).toEqual(
      expect.arrayContaining([
        ["events", "post-start", 0],
        ["events", "post-start", 1],
        ["events", "post-start", 2],
        ["events", "post-start", 4],
      ]),
    );
    expect(paths).not.toContainEqual(["events", "post-start", 3]);
  });

  test("a service type's task is listed when its hook runs on the host", async () => {
    await writeFile(
      landofile,
      `${base.replace("tooling:", "  cache:\n    type: redis\ntooling:")}events:
  pre-redis-cli:
    - cmd: echo hook
      service: ":host"
  post-start:
    - command: app:redis-cli
`,
    );
    expect((await listed()).map(({ path }) => path)).toEqual([
      ["events", "post-start", 0],
      ["events", "pre-redis-cli", 0],
    ]);
  });

  test("an app with an expression that cannot resolve still lists its host steps", async () => {
    await writeFile(
      landofile,
      `${base}    env:
      USER: "{{ services.nope.creds.user }}"
  deploy:
    service: ":host"
    cmd: echo deploy
events:
  post-start:
    - for: [deploy]
      task: "{{ item }}"
${importStep("../elsewhere/one.sql")}`,
    );
    const { violations } = await lint();
    expect(violations).toContainEqual(expect.objectContaining({ rule: "landofile.expression" }));
    expect((await listed()).map(({ path }) => path)).toEqual([
      ["tooling", "deploy", "cmd"],
      ["events", "post-start", 0],
      ["events", "post-start", 1],
    ]);
  });
});
