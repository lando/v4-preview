import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { workspaceFolder, workspacesFolder } from "../../src/workspaces/folder.ts";
import { whereAmI } from "../../src/workspaces/local/project.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { targetStateFor, withLocalRoot } from "./local-fixture.ts";

const git = (cwd: string, env: Readonly<Record<string, string | undefined>>, ...args: readonly string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd, env });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

const initialize = (path: string, env: Readonly<Record<string, string | undefined>>) => {
  mkdirSync(path, { recursive: true });
  git(path, env, "init", "--quiet", "--initial-branch=main");
  git(path, env, "config", "user.name", "Fixture");
  git(path, env, "config", "user.email", "fixture@example.test");
  writeFileSync(join(path, ".lando.yml"), "name: smoke\n");
  git(path, env, "add", ".");
  git(path, env, "commit", "--quiet", "-m", "Initial commit");
};

test.skipIf(Bun.which("git") === null)(
  "main checkout, subfolder, linked worktree, bare worktree and workspace row",
  () =>
    withLocalRoot((fixture) =>
      Effect.gen(function* () {
        const project = join(fixture.root, "project");
        initialize(project, fixture.env);
        const subfolder = join(project, "nested", "folder");
        mkdirSync(subfolder, { recursive: true });
        const linked = join(fixture.root, "linked");
        git(project, fixture.env, "worktree", "add", "--quiet", "-b", "linked", linked);

        git(project, fixture.env, "clone", "--quiet", "--bare", project, join(fixture.root, "bare.git"));
        const bareWorktree = join(fixture.root, "bare-linked");
        git(
          fixture.root,
          fixture.env,
          "--git-dir",
          join(fixture.root, "bare.git"),
          "worktree",
          "add",
          "--quiet",
          bareWorktree,
        );

        const workspaceFolder = join(fixture.root, "tree-wsone");
        initialize(workspaceFolder, fixture.env);
        const nested = join(workspaceFolder, "nested");
        initialize(nested, fixture.env);
        const sibling = join(fixture.root, "tree-wsone-sibling");
        initialize(sibling, fixture.env);
        const seeded = targetStateFor(fixture.root, { state: "running", name: "wsone" });
        const bucket = yield* openWorkspaceTarget;
        yield* bucket.set(seeded.state);

        const root = yield* whereAmI(project);
        expect(root).toEqual({
          kind: "project",
          checkoutRoot: realpathSync(project),
          projectRoot: realpathSync(project),
        });
        expect(yield* whereAmI(subfolder)).toEqual(root);

        writeFileSync(join(project, ".lando.local.yml"), "x-lando-worktree: { workspace: nope }\n");
        writeFileSync(join(project, ".git", "lando-workspace"), "garbage\n");
        expect(yield* whereAmI(project)).toEqual(root);

        expect(yield* whereAmI(linked)).toEqual({
          kind: "linked-worktree",
          checkoutRoot: realpathSync(linked),
          projectRoot: realpathSync(project),
        });

        const bare = yield* Effect.result(whereAmI(bareWorktree));
        expect(bare).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "WorkspaceSourceError", reason: "not-main-worktree" },
        });

        const workspace = yield* whereAmI(workspaceFolder);
        expect(workspace).toMatchObject({
          kind: "workspace",
          checkoutRoot: realpathSync(workspaceFolder),
          projectRoot: realpathSync(project),
          row: { id: "wsone" },
        });
        expect(yield* whereAmI(nested)).toMatchObject({
          kind: "workspace",
          checkoutRoot: realpathSync(workspaceFolder),
          projectRoot: realpathSync(project),
        });
        expect(yield* whereAmI(sibling)).toEqual({
          kind: "project",
          checkoutRoot: realpathSync(sibling),
          projectRoot: realpathSync(sibling),
        });
        writeFileSync(join(workspaceFolder, ".lando.local.yml"), "x-lando-worktree: { workspace: other }\n");
        expect(yield* whereAmI(workspaceFolder)).toMatchObject({
          kind: "workspace",
          projectRoot: realpathSync(project),
        });
        rmSync(join(workspaceFolder, ".git"), { recursive: true, force: true });
        expect(yield* whereAmI(workspaceFolder)).toMatchObject({
          kind: "workspace",
          checkoutRoot: realpathSync(workspaceFolder),
          projectRoot: realpathSync(project),
        });
        expect(yield* whereAmI(nested)).toMatchObject({
          kind: "workspace",
          checkoutRoot: realpathSync(workspaceFolder),
        });

        const plain = join(fixture.root, "not-a-repo");
        mkdirSync(plain);
        const missing = yield* Effect.result(whereAmI(plain));
        expect(missing).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "WorkspaceSourceError", reason: "not-a-repository" },
        });
      }),
    ),
);

test.skipIf(Bun.which("git") === null).each([
  ["beside the project", false],
  ["behind a link to another folder", true],
])("matches a workspace folder %s before its checkout pin is saved", (_place, elsewhere) =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = join(fixture.root, "project");
      initialize(project, fixture.env);
      if (elsewhere) {
        const disk = join(fixture.root, "other-disk");
        mkdirSync(disk);
        symlinkSync(disk, workspacesFolder(project), "junction");
      }
      const workspaceId = "ws_nopin-0000-4000-8000-000000000001";
      const folder = workspaceFolder(project, "nopin", workspaceId);
      initialize(folder, fixture.env);
      mkdirSync(join(folder, "nested"));
      const seeded = targetStateFor(fixture.root, {
        state: "partial",
        name: "nopin",
        workspaceId,
        checkout: false,
      });
      yield* (yield* openWorkspaceTarget).set(seeded.state);
      expect(yield* whereAmI(folder)).toMatchObject({
        kind: "workspace",
        checkoutRoot: realpathSync(folder),
        projectRoot: realpathSync(project),
        row: { id: workspaceId },
      });
      expect(yield* whereAmI(join(folder, "nested"))).toMatchObject({
        kind: "workspace",
        checkoutRoot: realpathSync(folder),
        projectRoot: realpathSync(project),
      });
      expect((yield* whereAmI(project)).kind).toBe("project");
    }),
  ),
);
