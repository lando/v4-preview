import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { git, landofile, repository, succeed, write } from "./git-worktrees-case-support.ts";
import {
  registerWorkspaceCleanup,
  smallWorkspaceClaim,
  workspaceApprovalRequired,
  workspaceBudgetAndDryRun,
  workspaceExportPatch,
  workspaceFetchCommits,
  workspaceFetchShallow,
  workspaceGuideCommands,
  workspaceList,
  workspaceParentFolderMount,
  workspaceProjectAccess,
  workspaceReceipt,
  workspaceRefuse,
  workspaceRemoveRefusals,
  workspaceRemoveWithoutFolder,
  workspaceSeedAndRemove,
  workspaceStartApproval,
  workspaceStartRedirected,
  workspaceStatus,
  workspaceSucceed,
  workspaceTrustProject,
  workspaceTtlAndWait,
} from "./workspaces-case-support.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "workspace-guide-commands",
    reason: "The page's path from create to remove works as written and prints the output the page shows.",
    tags: ["workspace", "git"],
    layer: "scenario",
    timeout: 120_000,
    run: workspaceGuideCommands,
  },
  {
    id: "workspace-seed-and-remove",
    reason:
      "A workspace takes a copy of the project's database, and removing it deletes that copy, keeps its snapshot, and prints the command that deletes the snapshot.",
    tags: ["workspace", "git", "database"],
    layer: "e2e",
    timeout: 600_000,
    run: workspaceSeedAndRemove,
  },
  {
    id: "workspace-budget-and-dry-run",
    reason:
      "workspace:budget shows and configures installation capacity outside any Git repo, and workspace:create --dry-run quotes placement without reading .lando.ts or writing workspace state.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceBudgetAndDryRun,
  },
  {
    id: "workspace-ttl-and-wait",
    reason:
      "workspace:create and workspace:start accept --ttl and --wait, reconciling an expired workspace while waiting in the foreground.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceTtlAndWait,
  },
  {
    id: "workspace-create-source-dirty",
    reason: "A workspace starts from a commit, so an untracked file is refused before anything is stored.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        yield* write(join(shop, "notes.txt"), "not committed\n");
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceSourceError", reason: "source-dirty" });
        expect(error.context).toBeUndefined();
      }),
  },
  {
    id: "workspace-create-linked-worktree",
    reason:
      "A linked Git worktree is refused with the exact main-checkout command that starts the workspace from its commit.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const linked = join(context.testDir, "shop-linked");
        const other = git(context, shop, "rev-parse", "HEAD");
        git(context, shop, "branch", "other", other);
        git(context, shop, "worktree", "add", "--quiet", "-b", "linked", linked);
        git(context, linked, "commit", "--allow-empty", "--message", "Move linked HEAD");
        yield* write(join(linked, "notes.txt"), "not committed\n");
        const flags = ["--cpus", "4", "--memory", "8GiB"];
        const { error } = yield* workspaceRefuse(context, linked, [
          "workspace:create",
          "spike",
          "--ref",
          "other",
          ...flags,
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceSourceError", reason: "not-main-worktree" });
        expect(error.message).toContain(`This folder is a linked Git worktree of ${shop}.`);
        expect(error.message).toContain("This worktree has uncommitted changes.");
        expect(error.remediation).toBe(
          `In ${shop}, run \`lando workspace:create spike --ref ${other} --cpus 4 --memory 8GiB\`.`,
        );
        const unresolved = yield* workspaceRefuse(context, linked, [
          "workspace:create",
          "spike",
          "--ref",
          "other; echo",
          ...flags,
        ]);
        expect(unresolved.error.remediation).toContain(
          `lando workspace:create spike --ref ${process.platform === "win32" ? '"other; echo"' : "'other; echo'"} --cpus 4 --memory 8GiB`,
        );
      }),
  },
  {
    id: "workspace-create-name-in-use",
    reason: "A project cannot create two active workspaces with the same name.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const receipt = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(receipt.workspace).toMatchObject({
          state: "running",
          claim: { cpus: 0.125, memoryBytes: 268_435_456 },
        });
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceRequestError", reason: "name-in-use" });
      }),
  },
  {
    id: "workspace-create-over-budget",
    reason: "A refused resource claim leaves the name available for a smaller claim.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "spike",
          "--cpus",
          "1000000",
        ]);
        expect(error).toMatchObject({
          _tag: "WorkspaceAdmissionError",
          reason: "over-budget",
          remediation: expect.stringContaining("lando workspace:stop"),
        });
        expect((yield* workspaceList(context, shop)).workspaces).toEqual([]);
        const receipt = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(receipt.workspace?.state).toBe("running");
      }),
  },
  {
    id: "workspace-create-event-refused",
    reason: "A Landofile event may not create a workspace.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop", {
          landofile: `${landofile}\nevents:\n  pre-start:\n    - lando: apps:workspace:create\n      args: {name: spike}\n`,
        });
        const lint = yield* context.runCli(
          [
            "lando",
            "app:config:lint",
            "--jq",
            '[.result.violations[] | select(.reason == "refused-command") | .path]',
          ],
          { cwd: shop },
        );
        expect(lint.exitCode, lint.stdout + lint.stderr).toBe(1);
        expect(JSON.parse(lint.stdout)).toEqual([["events", "pre-start", 0, "lando"]]);
      }),
  },
  {
    id: "workspace-status-unknown",
    reason: "Status answers WorkspaceNotFoundError for a name no workspace in the project uses.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const { error } = yield* workspaceRefuse(context, shop, ["workspace:status", "ghost"]);
        expect(error).toMatchObject({ _tag: "WorkspaceNotFoundError", reason: "unknown" });
      }),
  },
  {
    id: "workspace-list-empty",
    reason: "A project with no workspaces lists an empty array without starting a provider.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        expect((yield* workspaceList(context, shop)).workspaces).toEqual([]);
      }),
  },
  {
    id: "workspace-create-request-inputs",
    reason:
      "A retry with an unknown request fails unknown-request, and --request refuses --ref as an input error.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const unknown = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "--request",
          "req_missing",
        ]);
        expect(unknown.error).toMatchObject({
          _tag: "WorkspaceRequestError",
          reason: "unknown-request",
        });
        const conflict = yield* workspaceRefuse(
          context,
          shop,
          ["workspace:create", "spike", "--request", "req_missing", "--ref", "HEAD"],
          2,
        );
        expect(conflict.error).toMatchObject({
          _tag: "CommandInputValidationError",
          field: "ref",
          kind: "flag",
        });
      }),
  },
  {
    id: "workspace-start-unknown-request",
    reason: "A start retry with no matching stored request cannot select a workspace or start it.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:start",
          "--request",
          "req_missing",
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceRequestError", reason: "unknown-request" });
      }),
  },
  {
    id: "workspace-start-approval",
    reason: "A workspace can stop without approval, and a new start approves only its own checkout.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceStartApproval,
  },
  {
    id: "workspace-start-redirected",
    reason: "A workspace refuses to start if its Git metadata no longer matches the checkout pin.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceStartRedirected,
  },
  {
    id: "workspace-export-patch",
    reason:
      "Only a stopped workspace can export a tracked patch. The receipt identifies omitted files and the patch applies to the project base.",
    tags: ["workspace", "git"],
    layer: "scenario",
    platforms: ["linux"],
    run: workspaceExportPatch,
  },
  {
    id: "workspace-fetch-commits",
    reason:
      "Fetch brings a workspace's branches and stashes home without changing the project, and every command it prints works there.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceFetchCommits,
  },
  {
    id: "workspace-fetch-shallow",
    reason:
      "A workspace made shallow by hand names the command that completes it, and then its commits come.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceFetchShallow,
  },
  {
    id: "workspace-remove-refusals",
    reason:
      "Removing a workspace stops for work that would be lost, and following each printed command removes it with its commits in the project.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceRemoveRefusals,
  },
  {
    id: "workspace-remove-without-folder",
    reason:
      "A workspace whose folder was replaced by hand is removed, and a person and a script both learn that the other folder stays.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceRemoveWithoutFolder,
  },
  {
    id: "workspace-create-status-list-and-stop",
    reason:
      "A created workspace is a clean standalone Git checkout with no host-proxy, status and list report it live, and stopping its app from its folder shows stopped without status first",
    tags: ["workspace", "git", "database"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
        const shop = yield* repository(context, name, {
          landofile: `name: ${name}\nservices:\n  database:\n    type: postgres\n`,
          ignoreLocal: false,
        });
        const receipt = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "demo",
          "--cpus",
          "1",
          "--memory",
          "512MiB",
        ]);
        const workspace = receipt.workspace;
        if (workspace?.directory === undefined) return yield* Effect.die("Missing workspace directory.");
        const folder = workspace.directory;
        yield* registerWorkspaceCleanup(context, folder);
        expect(workspace.state).toBe("running");
        expect(existsSync(folder)).toBe(true);
        expect(git(context, folder, "status", "--porcelain")).toBe("");
        expect(git(context, folder, "rev-parse", "--git-common-dir")).toBe(".git");
        expect(git(context, folder, "check-ignore", ".lando.local.yml")).toBe(".lando.local.yml");

        const status = yield* workspaceStatus(context, shop, "demo");
        expect(status.workspace).toMatchObject({ state: "running", directory: folder });
        const listed = yield* workspaceList(context, shop);
        expect(listed.workspaces).toMatchObject([
          { name: "demo", state: "running", fresh: true, directory: folder },
        ]);
        const info = yield* workspaceSucceed(context, folder, ["info"]);
        expect(info).toMatchObject({
          hostProxy: {
            runLando: {
              availability: "unavailable",
              reason: "The app is a workspace; host-proxy runLando is disabled.",
            },
          },
        });

        yield* succeed(context, folder, ["stop"]);
        const stopped = yield* workspaceList(context, shop);
        expect(stopped.workspaces).toMatchObject([{ name: "demo", state: "stopped", fresh: true }]);

        const linked = join(context.testDir, `${name}-linked`);
        git(context, shop, "worktree", "add", "--quiet", "-b", "linked", linked);
        yield* write(join(linked, ".lando.user.ts"), "throw new Error('calling Landofile evaluated');\n");
        const plugins = join(linked, ".lando", "plugins", "throw");
        yield* Effect.promise(() => mkdir(plugins, { recursive: true }));
        const plugin = { name: "@acme/lando-plugin-throw", version: "1.0.0" };
        yield* write(
          join(linked, ".lando", "plugins", "registry.json"),
          JSON.stringify({ [plugin.name]: { ...plugin, path: plugins } }),
        );
        yield* write(
          join(plugins, "package.json"),
          JSON.stringify({
            landoPlugin: {
              ...plugin,
              api: 4,
              entry: "index.ts",
              contributes: { commands: [{ id: "throw:run", summary: "Must not be loaded." }] },
            },
          }),
        );
        yield* write(join(plugins, "index.ts"), "throw new Error('calling plugin loaded');\n");
        const start = ["workspace:start", "demo"];
        const stop = ["workspace:stop", "demo"];
        expect((yield* workspaceReceipt(context, shop, start)).workspace?.state).toBe("running");
        expect((yield* workspaceReceipt(context, linked, stop)).workspace?.state).toBe("stopped");
        expect((yield* workspaceReceipt(context, linked, start)).workspace?.state).toBe("running");
        expect((yield* workspaceReceipt(context, folder, stop)).workspace?.state).toBe("stopped");
        expect((yield* workspaceReceipt(context, folder, start)).workspace?.state).toBe("running");

        const planted = join(folder, ".lando", "plugins");
        yield* Effect.promise(() => mkdir(planted, { recursive: true }));
        const refused = yield* workspaceRefuse(context, folder, start).pipe(
          Effect.ensuring(Effect.promise(() => rm(planted, { recursive: true, force: true }))),
        );
        expect(refused.error).toMatchObject({ _tag: "WorkspaceSourceError", reason: "app-plugins" });
      }),
  },
  {
    id: "workspace-limits-each-container",
    reason:
      "The requested CPUs and memory limit every container unless the Landofile sets less, and an ordinary start and rebuild in the folder keep them without replacing an unchanged container",
    tags: ["workspace", "git"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
        const service = (id: string) =>
          `  ${id}:\n    type: lando\n    image: alpine:3.22\n    home: false\n    command: sleep infinity\n`;
        const shop = yield* repository(context, name, {
          landofile: `name: ${name}\nservices:\n${service("web")}${service("small")}    deploy:\n      resources:\n        limits:\n          cpus: 0.5\n          memory: 128M\n`,
          ignoreLocal: false,
        });
        const limits = { cpus: 1, memoryBytes: 512 * 1024 ** 2 };
        const claim = { ...limits, limits, enforcement: "per-container" } as const;
        const { workspace } = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "capped",
          "--cpus",
          "1",
          "--memory",
          "512MiB",
        ]);
        const folder = workspace?.directory;
        if (folder === undefined) return yield* Effect.die("Missing workspace directory.");
        yield* registerWorkspaceCleanup(context, folder);
        expect(workspace?.claim).toEqual(claim);

        const check = (service: string, script: string) =>
          succeed(context, folder, ["exec", service, "--", "sh", "-c", script]);
        const expectLimits = Effect.gen(function* () {
          yield* check("web", 'test "$(cat /sys/fs/cgroup/memory.max)" = 536870912');
          yield* check("web", 'test "$(cat /sys/fs/cgroup/cpu.max)" = "100000 100000"');
          yield* check("small", 'test "$(cat /sys/fs/cgroup/memory.max)" = 134217728');
          yield* check("small", 'test "$(cat /sys/fs/cgroup/cpu.max)" = "50000 100000"');
          expect((yield* workspaceStatus(context, shop, "capped")).workspace?.claim).toEqual(claim);
        });
        yield* expectLimits;
        yield* check("web", "touch /kept");
        yield* succeed(context, folder, ["start"]);
        yield* check("web", "test -e /kept");
        yield* expectLimits;
        yield* succeed(context, folder, ["rebuild", "--yes"]);
        yield* expectLimits;
      }),
  },
  {
    id: "workspace-restricts-apps-below-it",
    reason:
      "An app added in a subfolder of a workspace starts with the workspace's limits and without lando in its container",
    tags: ["workspace", "git"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
        const app = (id: string) =>
          `name: ${id}\nservices:\n  web:\n    type: lando\n    image: alpine:3.22\n    home: false\n    command: sleep infinity\n`;
        const shop = yield* repository(context, name, { landofile: app(name), ignoreLocal: false });
        const { workspace } = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "parent",
          "--cpus",
          "1",
          "--memory",
          "512MiB",
        ]);
        const folder = workspace?.directory;
        if (folder === undefined) return yield* Effect.die("Missing workspace directory.");
        yield* registerWorkspaceCleanup(context, folder);

        const below = join(folder, "below");
        yield* Effect.promise(() => mkdir(below));
        yield* write(join(below, ".lando.yml"), app(`${name}-below`));
        yield* Effect.addFinalizer(() =>
          succeed(context, below, ["destroy", "--purge", "--yes"]).pipe(Effect.orDie),
        );
        yield* succeed(context, below, ["start"]);
        const check = (cwd: string, script: string) =>
          succeed(context, cwd, ["exec", "web", "--", "sh", "-c", script]);
        yield* check(below, 'test "$(cat /sys/fs/cgroup/memory.max)" = 536870912');
        yield* check(below, 'test "$(cat /sys/fs/cgroup/cpu.max)" = "100000 100000"');
        yield* check(below, "! command -v lando");

        // The same app outside the workspace has the command, so its absence above means something.
        yield* Effect.addFinalizer(() =>
          succeed(context, shop, ["destroy", "--purge", "--yes"]).pipe(Effect.orDie),
        );
        yield* succeed(context, shop, ["start"]);
        yield* check(shop, "command -v lando");
      }),
  },
  {
    id: "workspace-parent-folder-mount",
    reason:
      "A mount of ../shared that the project has approved reaches the same files in a workspace, without another question",
    tags: ["workspace", "git", "landofile"],
    layer: "e2e",
    timeout: 600_000,
    run: workspaceParentFolderMount,
  },
  {
    id: "workspace-create-approval-required",
    reason:
      "Approval refusal keeps the checkout stopped; replay shows its folder and the same safe next action.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceApprovalRequired,
  },
  {
    id: "workspace-project-access",
    reason:
      "Without a terminal, a workspace uses the outside mount its project has approved, until the project's approval is revoked.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceProjectAccess,
  },
  {
    id: "workspace-create-trust-project",
    reason:
      "Without a terminal, --trust-project approves the project and the new workspace; a retry asks nothing, so it refuses the flag.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceTrustProject,
  },
];
