import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { exists, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  WorkspaceExport,
  WorkspaceFetch,
  WorkspacePlacement,
  WorkspaceReceipt,
  WorkspaceRemoveResult,
  WorkspaceStatus,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { git, gitEnv, lando, repository, succeed, write } from "./git-worktrees-case-support.ts";

type Context = Parameters<GuideCase["run"]>[0];

export const smallWorkspaceClaim = ["--cpus", "0.125", "--memory", "256MiB"] as const;

const unroutedWorkspaceApp =
  "name: shop\nprovider: test\nrouter:\n  enabled: false\nservices:\n  web:\n    type: nginx\n";

const WorkspaceList = Schema.Struct({
  workspaces: Schema.Array(
    Schema.Struct({
      workspaceId: Schema.String,
      name: Schema.String,
      state: Schema.String,
      reason: Schema.optionalKey(Schema.String),
      fresh: Schema.Boolean,
      directory: Schema.optionalKey(Schema.String),
      observedAt: Schema.optionalKey(Schema.String),
    }),
  ),
});

const WorkspaceError = Schema.Struct({
  _tag: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  remediation: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  items: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  context: Schema.optionalKey(Schema.Struct({ receipt: Schema.optionalKey(WorkspaceReceipt) })),
});

const decodeEnvelope = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ ok: Schema.Literal(true), result: Schema.Unknown }),
      Schema.Struct({ ok: Schema.Literal(false), error: WorkspaceError }),
    ]),
  ),
);

export const workspaceSucceed = Effect.fnUntraced(function* (
  context: Context,
  cwd: string,
  args: readonly string[],
) {
  const run = yield* lando(context, cwd, args);
  expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  const envelope = decodeEnvelope(run.stdout);
  if (!envelope.ok) throw new Error("Expected a successful workspace command.");
  return envelope.result;
});

export const workspaceRefuse = Effect.fnUntraced(function* (
  context: Context,
  cwd: string,
  args: readonly string[],
  exitCode = 1,
) {
  const run = yield* lando(context, cwd, args);
  expect(run.exitCode, run.stdout + run.stderr).toBe(exitCode);
  const envelope = decodeEnvelope(run.stdout);
  if (envelope.ok) throw new Error("Expected a workspace error envelope.");
  return { error: envelope.error, run };
});

export const workspaceReceipt = Effect.fnUntraced(function* (
  context: Context,
  cwd: string,
  args: readonly string[],
) {
  return Schema.decodeUnknownSync(WorkspaceReceipt)(yield* workspaceSucceed(context, cwd, args));
});

export const workspaceStatus = Effect.fnUntraced(function* (context: Context, cwd: string, selector: string) {
  return Schema.decodeUnknownSync(WorkspaceStatus)(
    yield* workspaceSucceed(context, cwd, ["workspace:status", selector]),
  );
});

export const workspaceList = Effect.fnUntraced(function* (context: Context, cwd: string) {
  return Schema.decodeUnknownSync(WorkspaceList)(yield* workspaceSucceed(context, cwd, ["workspace:list"]));
});

export const registerWorkspaceCleanup = (context: Context, folder: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (!existsSync(join(folder, ".lando.local.yml"))) return;
      const run = yield* context.runCli(["lando", "destroy", "--purge", "--yes", "--format=json"], {
        cwd: folder,
        timeoutMs: 90_000,
      });
      expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    }).pipe(Effect.orDie),
  );

export const workspaceTrustProject: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
    const shop = yield* repository(context, name, {
      landofile: `name: ${name}\nservices:\n  web:\n    type: nginx\n`,
      files: { ".lando.user.ts": "export default {};\n" },
    });
    const create = ["workspace:create", "trusted", ...smallWorkspaceClaim];
    const { error } = yield* workspaceRefuse(context, shop, create);
    expect(error).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [expect.objectContaining({ kind: "typescript" })],
    });
    expect((yield* workspaceList(context, shop)).workspaces).toEqual([]);

    const receipt = yield* workspaceReceipt(context, shop, [...create, "--trust-project"]);
    expect(receipt.workspace).toMatchObject({ state: "running", trust: "workspace-approved" });
    const retry = yield* workspaceRefuse(
      context,
      shop,
      ["workspace:create", "--request", receipt.requestId, "--trust-project"],
      2,
    );
    expect(retry.error).toMatchObject({
      _tag: "CommandInputValidationError",
      field: "trust-project",
      kind: "flag",
    });
  });

export const workspaceApprovalRequired: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
    const shop = yield* repository(context, name, {
      landofile: `name: ${name}
services:
  database:
    type: postgres
events:
  post-start:
    - cmd: echo ready
      service: ":host"
`,
    });
    yield* succeed(context, shop, ["app:trust"]);
    const { error, run } = yield* workspaceRefuse(context, shop, [
      "workspace:create",
      "blocked",
      ...smallWorkspaceClaim,
    ]);
    expect(error).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [expect.objectContaining({ kind: "event-command" })],
      context: {
        receipt: {
          delivery: "settled",
          completed: ["checkout"],
          workspace: { state: "stopped", reason: "approval-required" },
          next: [],
        },
      },
    });
    const receipt = error.context?.receipt;
    if (receipt === undefined) throw new Error("The approval error has no receipt.");
    expect(receipt.workspace?.claim).toBeUndefined();
    expect(error.remediation).toContain("lando workspace:start blocked");
    expect(run.stdout + run.stderr).not.toContain("app:trust");
    const status = yield* workspaceStatus(context, shop, "blocked");
    expect(status.workspace).toMatchObject({ state: "stopped", reason: "approval-required" });
    const folder = status.workspace?.directory;
    if (folder === undefined) throw new Error("Status did not report the published checkout.");
    expect(receipt.workspace?.directory).toBe(folder);
    const replay = yield* context.runCli(
      ["lando", "--renderer=plain", "workspace:create", "--request", receipt.requestId],
      { cwd: shop },
    );
    expect(replay.exitCode).toBe(1);
    expect(replay.stderr).toContain(`Folder    ${folder}`);
    expect(replay.stderr).toContain("Run `lando workspace:start blocked` in a terminal.");
    expect(replay.stderr).not.toContain("app:trust");
  });

export const workspaceProjectAccess: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shared = join(context.testDir, "shared");
    yield* Effect.promise(() => mkdir(shared));
    const shop = yield* repository(context, "shop", {
      landofile: `${unroutedWorkspaceApp}    mounts:
      - type: bind
        source: ../shared
        target: /shared
        readOnly: true
`,
    });
    yield* succeed(context, shop, ["app:trust"]);
    const created = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "spike",
      ...smallWorkspaceClaim,
    ]);
    const folder = created.workspace?.directory;
    if (folder === undefined) throw new Error("Workspace checkout was not published.");
    expect(created.workspace).toMatchObject({ state: "running", trust: "inherited" });
    yield* workspaceReceipt(context, shop, ["workspace:start", "spike"]);
    yield* succeed(context, folder, ["start"]);
    expect((yield* succeed(context, shop, ["app:trust", "list"])).result()).toEqual({
      action: "list",
      roots: [shop],
    });

    yield* succeed(context, shop, ["app:trust", "--revoke"]);
    const mount = [expect.objectContaining({ kind: "bind-mount" })];
    const { error } = yield* workspaceRefuse(context, shop, ["workspace:start", "spike"]);
    expect(error).toMatchObject({ _tag: "HostApprovalRequiredError", items: mount });
    expect(error.remediation).toBe("Run `lando workspace:start spike` in a terminal.");
    expect((yield* workspaceRefuse(context, folder, ["restart"])).error).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: mount,
    });
  });

export const workspaceParentFolderMount: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
    yield* write(join(context.testDir, "shared", "greeting.txt"), "from the project's neighbor\n");
    const shop = yield* repository(context, name, {
      landofile: `name: ${name}
services:
  web:
    type: lando
    image: alpine:3.22
    home: false
    command: sleep infinity
    mounts:
      - ../shared:/shared:ro
`,
      ignoreLocal: false,
    });
    yield* succeed(context, shop, ["app:trust"]);
    const { workspace } = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "neighbor",
      ...smallWorkspaceClaim,
    ]);
    const folder = workspace?.directory;
    if (folder === undefined) return yield* Effect.die("Missing workspace directory.");
    yield* registerWorkspaceCleanup(context, folder);
    expect(dirname(folder)).toBe(dirname(shop));
    expect(workspace).toMatchObject({ state: "running", trust: "inherited" });
    yield* succeed(context, folder, [
      "exec",
      "web",
      "--",
      "sh",
      "-c",
      `test "$(cat /shared/greeting.txt)" = "from the project's neighbor"`,
    ]);
  });

export const workspaceStartApproval: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop", { landofile: unroutedWorkspaceApp });
    const created = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "spike",
      ...smallWorkspaceClaim,
    ]);
    const folder = created.workspace?.directory;
    if (folder === undefined) throw new Error("Workspace checkout was not published.");
    const linked = join(context.testDir, "shop-linked");
    git(context, shop, "worktree", "add", "--quiet", "-b", "linked", linked);
    yield* write(join(linked, ".lando.user.ts"), "throw new Error('calling worktree was evaluated');\n");
    yield* write(join(shop, ".lando.user.ts"), "throw new Error('main checkout was evaluated');\n");
    yield* write(
      join(folder, ".lando.user.yml"),
      `events:
  pre-stop:
    - cmd: touch unapproved-stop-hook-ran
      service: ":host"
`,
    );
    const stopped = yield* workspaceReceipt(context, linked, ["workspace:stop", "spike"]);
    expect(stopped.workspace?.state).toBe("stopped");
    expect(stopped.workspace?.claim).toBeUndefined();
    expect(yield* Effect.promise(() => Bun.file(join(folder, "unapproved-stop-hook-ran")).exists())).toBe(
      false,
    );
    yield* Effect.promise(() => rm(join(folder, ".lando.user.yml")));
    yield* write(join(folder, ".lando.user.ts"), "export default {};\n");

    const { error } = yield* workspaceRefuse(context, linked, ["workspace:start", "spike"]);
    expect(error).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [expect.objectContaining({ kind: "typescript", file: join(folder, ".lando.user.ts") })],
      context: { receipt: { workspace: { state: "stopped", directory: folder } } },
    });
    const starts = ["workspace:start", created.workspaceId, "--trust-project"];
    const started = yield* workspaceReceipt(context, linked, starts);
    expect(started.workspace).toMatchObject({
      state: "running",
      directory: folder,
      trust: "workspace-approved",
    });
    expect((yield* succeed(context, context.testDir, ["app:trust", "list"])).result()).toEqual({
      action: "list",
      roots: [folder],
    });
    const conflict = yield* workspaceRefuse(
      context,
      linked,
      ["workspace:start", "--request", started.requestId, "--trust-project"],
      2,
    );
    expect(conflict.error).toMatchObject({ _tag: "CommandInputValidationError", field: "trust-project" });
  });

export const workspaceStartRedirected: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop", { landofile: unroutedWorkspaceApp });
    const created = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "spike",
      ...smallWorkspaceClaim,
    ]);
    const folder = created.workspace?.directory;
    if (folder === undefined) throw new Error("Workspace checkout was not published.");
    yield* workspaceReceipt(context, shop, ["workspace:stop", "spike"]);
    yield* Effect.promise(async () => {
      await rename(join(folder, ".git"), join(folder, "original-git"));
      await mkdir(join(folder, ".git"));
    });
    const { error } = yield* workspaceRefuse(context, folder, ["workspace:start", "spike"]);
    expect(error).toMatchObject({
      _tag: "WorkspaceSourceError",
      reason: "git-redirected",
      remediation: expect.stringContaining("lando workspace:remove spike"),
    });
    const status = yield* workspaceStatus(context, shop, "spike");
    expect(status.workspace).toMatchObject({ state: "stopped", directory: folder });
  });

const fetchableWorkspace = Effect.fnUntraced(function* (context: Context) {
  const shop = yield* repository(context, "shop", { landofile: unroutedWorkspaceApp });
  const created = yield* workspaceReceipt(context, shop, [
    "workspace:create",
    "spike",
    ...smallWorkspaceClaim,
  ]);
  const folder = created.workspace?.directory;
  if (folder === undefined) throw new Error("Workspace checkout was not published.");
  return { shop, folder };
});

export const workspaceExportPatch: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const { shop, folder } = yield* fetchableWorkspace(context);
    const args = ["workspace:export", "spike", "--output", "spike.patch"];
    expect((yield* workspaceRefuse(context, shop, args)).error.reason).toBe("not-stopped");
    yield* workspaceReceipt(context, shop, ["workspace:stop", "spike"]);
    yield* write(join(folder, "cart.txt"), "fixed\n");
    git(context, folder, "add", "cart.txt");
    yield* write(join(folder, "notes.txt"), "not tracked\n");
    yield* write(join(shop, ".gitignore"), "spike.patch\n");
    const receipt = Schema.decodeUnknownSync(WorkspaceExport)(yield* workspaceSucceed(context, shop, args));
    const patch = Bun.file(join(shop, "spike.patch"));
    const saved = yield* Effect.promise(() => patch.bytes());
    expect(receipt).toMatchObject({
      bytes: saved.byteLength,
      sha256: new Bun.CryptoHasher("sha256").update(saved).digest("hex"),
      baseCommit: git(context, shop, "rev-parse", "HEAD"),
      complete: false,
      omitted: [{ path: "notes.txt", reason: "untracked" }],
    });
    git(context, shop, "apply", "--check", "spike.patch");
    expect((yield* workspaceRefuse(context, shop, args)).error.reason).toBe("output-exists");
    expect(yield* Effect.promise(() => patch.bytes())).toEqual(saved);
  });

export const workspaceFetchCommits: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const { shop, folder } = yield* fetchableWorkspace(context);
    git(context, folder, "commit", "--quiet", "--allow-empty", "--message", "On another branch");
    git(context, folder, "branch", "other");
    git(context, folder, "reset", "--quiet", "--hard", "HEAD~1");
    yield* write(join(folder, "notes.txt"), "stashed\n");
    git(context, folder, "add", "notes.txt");
    git(context, folder, "stash", "push", "--quiet");
    yield* write(join(folder, "cart.txt"), "fixed\n");
    git(context, folder, "add", "cart.txt");
    git(context, folder, "commit", "--quiet", "--message", "Fix the cart");
    const head = git(context, folder, "rev-parse", "HEAD");
    yield* write(join(shop, "mine.txt"), "not committed\n");
    const project = () => [
      git(context, shop, "rev-parse", "HEAD"),
      git(context, shop, "status", "--porcelain"),
      git(context, shop, "for-each-ref", "refs/heads"),
    ];
    const before = project();

    const fetched = yield* context.runCli(["lando", "--renderer=plain", "workspace:fetch", "spike"], {
      cwd: folder,
    });
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    expect(fetched.stdout).toContain("Fetched workspace spike: 1 new commit.");
    expect(project()).toEqual(before);

    const commands = [...fetched.stdout.matchAll(/git -C .*$/gmu)].map(([command]) => command);
    expect(commands).toHaveLength(3);
    for (const command of commands) git(context, folder, ...command.split(" ").slice(1));
    expect(git(context, shop, "rev-parse", "spike")).toBe(head);
    expect(git(context, shop, "log", "-1", "--format=%s", "other")).toBe("On another branch");
    expect(yield* Effect.promise(() => Bun.file(join(shop, "notes.txt")).text())).toBe("stashed\n");

    yield* workspaceReceipt(context, shop, ["workspace:stop", "spike"]);
    yield* write(join(folder, "cart.txt"), "changed\n");
    const again = Schema.decodeUnknownSync(WorkspaceFetch)(
      yield* workspaceSucceed(context, shop, ["workspace:fetch", "spike"]),
    );
    expect(again).toMatchObject({ headCommit: head, commits: 0, kept: [], left: 0, dirty: true });
    expect(again.bytes).toBeUndefined();
  });

export const workspaceFetchShallow: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const { shop, folder } = yield* fetchableWorkspace(context);
    git(context, shop, "commit", "--quiet", "--allow-empty", "--message", "Newer");
    git(context, folder, "remote", "add", "origin", `file://${shop}`);
    git(context, folder, "fetch", "--quiet", "--depth", "1", "origin", "main");
    git(context, folder, "commit", "--quiet", "--allow-empty", "--message", "Mine");
    const { error } = yield* workspaceRefuse(context, shop, ["workspace:fetch", "spike"]);
    expect(error).toMatchObject({
      _tag: "WorkspaceSourceError",
      reason: "incomplete-history",
      remediation: expect.stringMatching(/^git -C .* fetch --unshallow origin$/u),
    });
    git(context, folder, "fetch", "--quiet", "--unshallow");
    expect(yield* workspaceSucceed(context, shop, ["workspace:fetch", "spike"])).toMatchObject({
      commits: 1,
    });
  });

export const workspaceRemoveRefusals: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const { shop, folder } = yield* fetchableWorkspace(context);
    /** Runs printed Git commands as they stand, and gives back the last line, which is Lando's own. */
    const followed = (remediation: string | undefined) => {
      const commands = remediation?.split("\n") ?? [];
      const last = commands.pop() ?? "";
      // They are written for the shell of the host.
      const shell =
        process.platform === "win32"
          ? ["powershell", "-NoProfile", "-NonInteractive", "-Command"]
          : ["bash", "-ec"];
      const env = { ...process.env, ...gitEnv(context) };
      for (const command of commands) {
        const run = Bun.spawnSync([...shell, command], { cwd: shop, env });
        expect(run.exitCode, `${command}\n${run.stderr}`).toBe(0);
      }
      expect(last).toStartWith("lando workspace:remove spike");
      return last.split(" ").slice(1);
    };
    yield* write(join(folder, ".gitignore"), "cache/\n");
    yield* write(join(folder, "cart.txt"), "fixed\n");
    yield* write(join(folder, "cache", "page"), "\n");
    const project = () => [
      git(context, shop, "rev-parse", "HEAD"),
      git(context, shop, "status", "--porcelain"),
      git(context, shop, "for-each-ref", "refs/heads"),
    ];
    const before = project();

    const uncommitted = yield* workspaceRefuse(context, shop, ["workspace:remove", "spike", "--yes"]);
    expect(uncommitted.error).toMatchObject({
      _tag: "WorkspaceRemoveRefusedError",
      reason: "dirty",
      items: [".gitignore", "cart.txt"],
    });
    expect((yield* workspaceStatus(context, shop, "spike")).workspace?.state).toBe("running");

    const unconfirmed = yield* workspaceRefuse(
      context,
      shop,
      followed(uncommitted.error.remediation).slice(0, 2),
    );
    expect(unconfirmed.error).toMatchObject({
      _tag: "CommandConfirmationError",
      reason: "non-interactive",
      remediation: "lando workspace:remove spike --yes --include-ignored",
    });
    const ignored = yield* workspaceRefuse(context, shop, ["workspace:remove", "spike", "--yes"]);
    expect(ignored.error).toMatchObject({ reason: "ignored", items: ["cache"] });
    expect((yield* workspaceStatus(context, shop, "spike")).workspace?.state).toBe("running");

    const removed = Schema.decodeUnknownSync(WorkspaceRemoveResult)(
      yield* workspaceSucceed(context, shop, followed(ignored.error.remediation)),
    );
    expect(removed).toMatchObject({ kept: [], receipt: { completed: ["destroy", "prune"], next: [] } });
    expect(removed.removed).toContain(folder);
    expect(git(context, shop, "show", `${removed.ref}:cart.txt`)).toBe("fixed");
    expect(project()).toEqual(before);
    expect(yield* Effect.promise(() => exists(folder))).toBe(false);
    expect((yield* workspaceList(context, shop)).workspaces).toEqual([]);
  });

export const workspaceRemoveWithoutFolder: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const { shop, folder } = yield* fetchableWorkspace(context);
    yield* Effect.promise(() => rm(folder, { recursive: true }));
    const missing = yield* workspaceStatus(context, shop, "spike");
    expect(missing.workspace?.reason).toContain("folder is missing");
    expect(missing.workspace?.reason).toContain("lando workspace:remove spike");
    yield* write(join(folder, "theirs.txt"), "\n");
    const replaced = yield* workspaceList(context, shop);
    expect(replaced.workspaces[0]?.reason).toContain("folder is replaced");
    expect(replaced.workspaces[0]?.reason).toContain("lando workspace:remove spike");
    const run = yield* lando(context, shop, ["workspace:remove", "spike", "--yes"]);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ok: true,
      warnings: [{ code: "LANDO_WORKSPACE_FOLDER_KEPT", context: { workspace: "spike" } }],
    });
    expect(yield* Effect.promise(() => exists(join(folder, "theirs.txt")))).toBe(true);

    yield* workspaceReceipt(context, shop, ["workspace:create", "spike", ...smallWorkspaceClaim]);
    const again = (yield* workspaceStatus(context, shop, "spike")).workspace?.directory ?? "";
    yield* Effect.promise(() => rm(again, { recursive: true }));
    yield* write(join(again, "theirs.txt"), "\n");
    const person = yield* context.runCli(
      ["lando", "--renderer=plain", "workspace:remove", "spike", "--yes"],
      {
        cwd: shop,
      },
    );
    expect(person.exitCode, person.stderr).toBe(0);
    expect(person.stdout).toContain("Removed workspace spike.");
    expect(person.stdout + person.stderr).toContain("so it was left alone.");
  });

export const workspaceBudgetAndDryRun: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    // workspace:budget works outside any Git repository and does not create target.json on show.
    const shown = yield* workspaceSucceed(context, context.testDir, ["workspace:budget"]);
    expect(shown).toMatchObject({
      source: "default",
      claimed: { cpus: 0, memoryBytes: 0 },
      overcommitted: false,
    });
    const set = yield* workspaceSucceed(context, context.testDir, [
      "workspace:budget",
      "--cpus",
      "1",
      "--memory",
      "512MiB",
    ]);
    expect(set).toMatchObject({
      source: "configured",
      budget: { cpus: 1, memoryBytes: 512 * 1024 ** 2 },
    });

    // --dry-run quotes placement without reading or evaluating .lando.ts and refuses --trust-project.
    const shop = yield* repository(context, "shop", {
      landofile: unroutedWorkspaceApp,
      files: { ".lando.ts": "throw new Error('dry-run evaluated .lando.ts');\n" },
    });
    const placement = Schema.decodeUnknownSync(WorkspacePlacement)(
      yield* workspaceSucceed(context, shop, [
        "workspace:create",
        "preview",
        "--cpus",
        "0.5",
        "--memory",
        "256MiB",
        "--dry-run",
      ]),
    );
    expect(placement).toMatchObject({
      mode: "local",
      chosen: "local",
      candidates: [
        {
          machine: "local",
          verdict: "fits",
          budget: { cpus: 1, memoryBytes: 512 * 1024 ** 2 },
          requested: {
            cpus: 0.5,
            memoryBytes: 256 * 1024 ** 2,
            limits: { cpus: 0.5, memoryBytes: 256 * 1024 ** 2 },
            enforcement: "pending",
          },
        },
      ],
    });
    expect((yield* workspaceList(context, shop)).workspaces).toEqual([]);

    const conflict = yield* workspaceRefuse(
      context,
      shop,
      ["workspace:create", "preview", "--dry-run", "--trust-project"],
      2,
    );
    expect(conflict.error).toMatchObject({
      _tag: "CommandInputValidationError",
      field: "trust-project",
    });

    const waitConflict = yield* workspaceRefuse(
      context,
      shop,
      ["workspace:create", "preview", "--dry-run", "--wait", "10s"],
      2,
    );
    expect(waitConflict.error).toMatchObject({
      _tag: "CommandInputValidationError",
      field: "wait",
    });

    const reset = yield* workspaceSucceed(context, context.testDir, ["workspace:budget", "--reset"]);
    expect(reset).toMatchObject({
      source: "default",
    });
  });

export const workspaceTtlAndWait: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    yield* workspaceSucceed(context, context.testDir, [
      "workspace:budget",
      "--cpus",
      "0.25",
      "--memory",
      "256MiB",
    ]);
    const shop = yield* repository(context, "shop", { landofile: unroutedWorkspaceApp });
    // Create first without a TTL so --wait 0 deterministically hits over-budget even on slow CI runners.
    const first = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "first",
      "--cpus",
      "0.25",
      "--memory",
      "256MiB",
    ]);
    expect(first.workspace?.state).toBe("running");

    // --wait 0 makes one attempt and refuses over-budget immediately.
    const immediate = yield* workspaceRefuse(context, shop, [
      "workspace:create",
      "second",
      "--cpus",
      "0.25",
      "--memory",
      "256MiB",
      "--wait",
      "0",
    ]);
    expect(immediate.error).toMatchObject({
      _tag: "WorkspaceAdmissionError",
      reason: "over-budget",
    });

    // Attach a short TTL via idempotent start, then wait for first to expire and reconcile.
    const timed = yield* workspaceReceipt(context, shop, ["workspace:start", "first", "--ttl", "3s"]);
    expect(timed.workspace?.expiresAt).toBeDefined();

    const second = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "second",
      "--cpus",
      "0.25",
      "--memory",
      "256MiB",
      "--wait",
      "30s",
    ]);
    expect(second.workspace).toMatchObject({ name: "second", state: "running" });
    expect((yield* workspaceStatus(context, shop, "first")).workspace?.state).toBe("stopped");

    // Stopping second frees capacity for start --ttl on first.
    yield* workspaceReceipt(context, shop, ["workspace:stop", "second"]);
    const restarted = yield* workspaceReceipt(context, shop, ["workspace:start", "first", "--ttl", "1h"]);
    expect(restarted.workspace?.state).toBe("running");
    expect(restarted.workspace?.expiresAt).toBeDefined();
  });

/** The output that the guide shows after `command`, before its next command. */
const shownAfter = (page: string, command: string) => {
  const [, ...after] = page.split(`\`\`\`sh\n${command}\n\`\`\`\n`);
  const shown = after.map((text) => text.split("```sh")[0]?.split("```text\n")[1]).find(Boolean);
  const output = shown?.split("```")[0]?.trim();
  if (output === undefined) throw new Error(`The guide shows no output after ${command}.`);
  return output;
};

export const workspaceGuideCommands: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const page = yield* Effect.promise(() => Bun.file(join(import.meta.dir, "workspaces.mdx")).text());
    const shop = yield* repository(context, "shop", { landofile: unroutedWorkspaceApp });
    const origin = join(context.testDir, "origin.git");
    git(context, shop, "init", "--quiet", "--bare", origin);
    git(context, shop, "remote", "add", "origin", origin);
    const base = git(context, shop, "rev-parse", "HEAD");
    const run = Effect.fnUntraced(function* (...args: readonly string[]) {
      const result = yield* context.runCli(["lando", "--renderer=plain", ...args], {
        cwd: shop,
        env: gitEnv(context),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout.trimEnd();
    });

    yield* workspaceSucceed(context, shop, [
      "workspace:create",
      "fix-cart",
      "--dry-run",
      ...smallWorkspaceClaim,
    ]);
    const created = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "fix-cart",
      ...smallWorkspaceClaim,
    ]);
    const folder = created.workspace?.directory;
    if (folder === undefined) throw new Error("Workspace checkout was not published.");
    const ref = `refs/lando/workspaces/fix-cart-${folder.slice(-8)}`;
    /** What the guide would show, with its example ID and commits in place of this run's. */
    const asShown = (output: string, head = base) =>
      output
        .replaceAll(folder.slice(-8), "3f2a9c1e")
        .replaceAll(head.slice(0, 7), "a41c9d2")
        .replaceAll(base.slice(0, 7), "9b1c0f2");

    const list = yield* run("workspace:list");
    expect(list.replaceAll(base.slice(0, 7), "9b1c0f2")).toBe(shownAfter(page, "lando workspace:list"));
    yield* workspaceReceipt(context, shop, ["workspace:stop", "fix-cart"]);
    yield* workspaceReceipt(context, shop, ["workspace:start", "fix-cart"]);

    yield* write(join(folder, "cart.txt"), "fixed\n");
    expect(yield* run("workspace:fetch", "fix-cart")).toContain(
      `Only commits are fetched. To bring other changes, commit them in ${folder} first.`,
    );
    git(context, shop, "update-ref", "-d", ref);
    git(context, folder, "add", "cart.txt");
    git(context, folder, "commit", "--quiet", "-m", "Fix the cart");
    const head = git(context, folder, "rev-parse", "HEAD");
    expect(yield* run("workspace:status", "fix-cart")).toContain(`Commit    ${head.slice(0, 7)}`);
    expect(asShown(yield* run("workspace:fetch", "fix-cart"), head)).toBe(
      shownAfter(page, "cd ../shop\nlando workspace:fetch fix-cart"),
    );

    git(context, shop, "push", "--quiet", "origin", `${ref}:refs/heads/fix-cart`);
    expect(git(context, origin, "rev-parse", "fix-cart")).toBe(head);
    git(context, shop, "merge", "--quiet", ref);
    expect(git(context, shop, "rev-parse", "HEAD")).toBe(head);
    expect(asShown(yield* run("workspace:remove", "fix-cart", "--yes"), head)).toBe(
      shownAfter(page, "lando workspace:remove fix-cart"),
    );
    expect(yield* run("workspace:list")).toBe("No workspaces.");
  });

export const workspaceSeedAndRemove: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
    const shop = yield* repository(context, name, {
      landofile: `name: ${name}\nservices:\n  database:\n    type: postgres\n`,
    });
    yield* Effect.addFinalizer(() =>
      succeed(context, shop, ["destroy", "--purge", "--yes"]).pipe(Effect.orDie),
    );
    const psql = Effect.fnUntraced(function* (cwd: string, sql: string) {
      const run = yield* context.runCli(["lando", "psql", "-v", "ON_ERROR_STOP=1", "-tAc", sql], { cwd });
      expect(run.exitCode, run.stdout + run.stderr).toBe(0);
      return run.stdout.trim();
    });
    yield* succeed(context, shop, ["start"]);
    yield* psql(shop, "CREATE TABLE products (id int); INSERT INTO products VALUES (1), (2), (3);");

    const created = yield* workspaceReceipt(context, shop, [
      "workspace:create",
      "fix-cart",
      "--cpus",
      "1",
      "--memory",
      "512MiB",
    ]);
    const folder = created.workspace?.directory;
    if (folder === undefined) return yield* Effect.die("Missing workspace directory.");
    yield* registerWorkspaceCleanup(context, folder);
    yield* succeed(context, folder, ["db:seed", "--from-path", `../${name}`]);
    yield* psql(folder, "DELETE FROM products WHERE id = 1;");
    expect(yield* psql(folder, "SELECT count(*) FROM products;")).toBe("2");
    expect(yield* psql(shop, "SELECT count(*) FROM products;")).toBe("3");
    yield* succeed(context, folder, ["db:snapshot"]);

    const removed = yield* context.runCli(
      ["lando", "--renderer=plain", "workspace:remove", "fix-cart", "--yes"],
      { cwd: shop, env: gitEnv(context) },
    );
    expect(removed.exitCode, removed.stdout + removed.stderr).toBe(0);
    expect(yield* Effect.promise(() => exists(folder))).toBe(false);
    const purge = `lando destroy --root ${folder} --purge`;
    expect(removed.stdout).toContain(`Kept 1 snapshot of this workspace. Delete them: ${purge}`);
    yield* succeed(context, shop, [...purge.split(" ").slice(1), "--yes"]);
    expect(yield* psql(shop, "SELECT count(*) FROM products;")).toBe("3");
  });
