import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmod, exists, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type LandoEvent, ProcessRunner } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { type RemovalPreview, openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";
import { claim, removalContext, withWorkspace, workspace } from "./removal-fixture.ts";

setDefaultTimeout(60_000);

const again = "lando workspace:remove fix-cart";

test("a clean workspace is removed with its app data, and its commits come home first", () =>
  withWorkspace({}, async ({ fixture, folder, ref, removed, row, commit }) => {
    const { git, projectRoot } = fixture;
    const head = await commit("one");
    const side = await commit("two");
    git(folder, "branch", "side");
    git(folder, "reset", "-q", "--hard", head);
    const [volume] = fixture.volumes.keys();
    const { result, details } = await removed();
    expect(result).toMatchObject({
      ref,
      kept: [{ name: "refs/heads/side", commit: side, ref: `${ref}.${side}` }],
      removed: [folder, `volume ${volume}`],
      receipt: { method: "remove", delivery: "settled", completed: ["destroy", "prune"], next: [] },
    });
    expect(result.snapshots).toBeUndefined();
    expect(result.receipt?.workspace).toBeUndefined();
    expect(details).toMatchObject({ name: workspace, refCommit: head, branch: "absent" });
    expect(git(projectRoot, "rev-parse", ref)).toBe(head);
    expect(await exists(dirname(folder))).toBe(false);
    expect(fixture.volumes.size).toBe(0);
    expect(fixture.appliedPlans).toEqual([]);
    expect(await row()).toBeUndefined();
  }));

test("commits the project already has get no ref", () =>
  withWorkspace({}, async ({ removed }) => {
    expect((await removed()).result).toMatchObject({ kept: [] });
    expect((await removed().catch((error) => error))._tag).toBe("WorkspaceNotFoundError");
  }));

test("what the project keeps is listed whichever command brought it, until a branch or tag has it", () =>
  withWorkspace({}, async ({ fixture, folder, ref, local, removed, commit }) => {
    const { git, projectRoot } = fixture;
    await commit("one");
    const make = (message: string) =>
      git(folder, "commit-tree", "-p", "HEAD~1", "-m", message, "HEAD^{tree}");
    const [branch, tagged, unnamed] = [make("branch"), make("tagged"), make("unnamed")];
    git(folder, "branch", "side", branch);
    git(folder, "tag", "v1", tagged);
    git(folder, "branch", "gone", unnamed);
    await Effect.runPromise(fixture.provide(local.fetch(workspace)));
    git(folder, "branch", "-qD", "gone");
    git(projectRoot, "tag", "mine", `${ref}.${tagged}`);
    const { result } = await removed();
    expect(result.kept.toSorted((a, b) => a.name.length - b.name.length)).toEqual([
      { name: unnamed.slice(0, 7), commit: unnamed, ref: `${ref}.${unnamed}` },
      { name: "refs/heads/side", commit: branch, ref: `${ref}.${branch}` },
    ]);
  }));

test("130 tips all come home", () =>
  withWorkspace({}, async ({ fixture, folder, removed }) => {
    const { git, projectRoot } = fixture;
    const tips = Array.from({ length: 130 }, (_, at) => {
      const tip = git(folder, "commit-tree", "-p", "HEAD", "-m", `tip ${at}`, "HEAD^{tree}");
      git(folder, "update-ref", `refs/heads/tip-${at}`, tip);
      return tip;
    });
    expect((await removed()).result.kept.map(({ commit }) => commit).toSorted()).toEqual(tips.toSorted());
    for (const tip of tips) git(projectRoot, "cat-file", "-e", `${tip}^{commit}`);
  }));

test("the question names what goes, and a yes covers only that", () =>
  withWorkspace({}, async ({ fixture, folder, refused, removed, row, commit }) => {
    const { git } = fixture;
    await commit("node_modules/\n.env\nvendor/\n*.log\n", ".gitignore");
    git(folder, "branch", "spike");
    await commit("lost");
    git(folder, "reset", "-q", "--hard", "spike");
    await mkdir(join(folder, "node_modules"));
    await writeFile(join(folder, "node_modules", "index.js"), "");
    await writeFile(join(folder, ".env"), "KEY=1");
    await mkdir(join(folder, "vendor", "acme"), { recursive: true });
    git(join(folder, "vendor", "acme"), "init", "-q");

    const asked: RemovalPreview[] = [];
    const refusal = await refused({
      flags: ["--yes"],
      confirm: (preview) => Effect.sync(() => void asked.push(preview)).pipe(Effect.as([".env"])),
    });
    expect(asked).toEqual([
      {
        name: workspace,
        folder: expect.stringContaining(folder),
        folderState: "created",
        running: false,
        volumes: [...fixture.volumes.keys()],
        volumesUnlisted: false,
        entries: [".env", "node_modules", "vendor"],
        repositories: ["vendor/acme"],
        reflogCommits: [expect.stringMatching(/^[0-9a-f]{40}$/u)],
        leavesLfsContent: false,
      },
    ]);
    expect(refusal).toMatchObject({
      _tag: "WorkspaceRemoveRefusedError",
      reason: "ignored",
      items: ["node_modules", "vendor", "vendor/acme"],
      remediation: `${again} --yes --include-ignored`,
    });
    expect(refusal.message).toEndWith("Nothing was removed.");
    expect((await row())?.state).toBe("stopped");

    // The guard names what appeared after the question.
    const late = await refused({
      confirm: ({ entries, repositories }) =>
        Effect.promise(() => writeFile(join(folder, "debug.log"), "")).pipe(
          Effect.as([...entries, ...repositories]),
        ),
    });
    expect(late).toMatchObject({
      reason: "ignored",
      items: ["debug.log"],
      remediation: `${again} --include-ignored`,
      receipt: { delivery: "settled" },
    });
    await removed();
  }));

test("every refusal of the preview changes nothing, and its commands lead on", () =>
  withWorkspace({}, async ({ fixture, folder, refused, removed, row, paste }) => {
    const { git, projectRoot } = fixture;
    const before = await row();
    await writeFile(join(folder, "cart.php"), "mine");
    const refusal = await refused();
    expect(refusal).toMatchObject({ reason: "untracked", items: ["cart.php"] });
    expect(refusal.remediation.split("\n").at(-1)).toBe(again);
    expect(refusal.message).toEndWith("Nothing was removed.");
    expect(refusal.receipt).toBeUndefined();
    expect(await row()).toEqual(before);
    paste(refusal.remediation);
    const { result } = await removed();
    expect(git(projectRoot, "show", `${result.ref}:cart.php`)).toBe("mine");
  }));

test.skipIf((process.getuid?.() ?? 0) === 0)(
  "folders that belong to another user are named before anything is asked",
  () =>
    withWorkspace({}, async ({ folder, refused, removed, commit, paste }) => {
      await commit("var/\n", ".gitignore");
      const cache = join(folder, "var", "cache");
      await mkdir(cache, { recursive: true });
      await writeFile(join(cache, "page"), "");
      await chmod(cache, 0o500);
      const own = process.getuid?.() ?? 0;
      // Lando's own private files have to stay ours, so only the check of the folder sees another user.
      const user = spyOn(process, "getuid").mockImplementation(() =>
        /folder-deletion\.ts|removal-folder\.ts/u.test(new Error().stack ?? "") ? own + 1 : own,
      );
      const refusal = await refused({ confirm: () => Effect.die("asked") }).finally(() => user.mockRestore());
      expect(refusal).toMatchObject({ reason: "not-deletable", items: ["var/cache"] });
      expect(refusal.message).toBe(
        "Your user cannot delete these folders in workspace fix-cart: var/cache. Nothing was removed.",
      );
      const [chown, chmodAgain = "", ...rest] = refusal.remediation.split("\n");
      expect(chown).toBe(`sudo chown -R ${own + 1}:${process.getgid?.()} ${cache}`);
      expect(rest).toEqual([again]);
      paste(chmodAgain);
      await removed();
      expect(await exists(folder)).toBe(false);
    }),
);

test("a branch without a commit, and a commit Git cannot read, both have a way out", () =>
  withWorkspace({}, async ({ fixture, folder, refused, removed, paste, commit }) => {
    const { git } = fixture;
    git(folder, "switch", "-q", "--orphan", "scratch");
    const unborn = await refused();
    expect(unborn).toMatchObject({ reason: "dirty", message: expect.stringContaining("scratch") });
    paste(unborn.remediation);

    const lost = await commit("lost");
    git(folder, "branch", "damaged");
    git(folder, "reset", "-q", "--hard", "HEAD~1");
    await rm(join(folder, ".git", "objects", lost.slice(0, 2), lost.slice(2)), { force: true });
    const unmerged = await refused();
    expect(unmerged).toMatchObject({ reason: "unmerged", items: ["refs/heads/damaged"] });
    expect(unmerged.message).toContain("Nothing was removed.");
    paste(unmerged.remediation);
    await removed();
  }));

test("a linked worktree's own commit and a rebase's autostash are never deleted unseen", () =>
  withWorkspace({}, async ({ fixture, folder, refused, paste, removed, commit }) => {
    const { git } = fixture;
    const linked = join(fixture.parent, "linked");
    git(folder, "worktree", "add", "-q", "--detach", linked);
    await writeFile(join(linked, "work"), "detached");
    git(linked, "add", "-A");
    git(linked, "commit", "-qm", "detached");
    const refusal = await refused();
    expect(refusal).toMatchObject({ reason: "linked-worktree", items: ["linked"] });
    paste(refusal.remediation);

    await commit("ours\n", "same");
    git(folder, "switch", "-qc", "other", "HEAD~1");
    await commit("theirs\n", "same");
    await writeFile(join(folder, "same"), "theirs\nand more\n");
    expect(() => git(folder, "rebase", "--autostash", workspace)).toThrow();
    const rebase = await refused();
    expect(rebase).toMatchObject({
      reason: "dirty",
      message: expect.stringContaining("unfinished git rebase"),
    });
    paste(rebase.remediation);
    expect(await readFile(join(folder, "same"), "utf8")).toBe("theirs\nand more\n");
    paste((await refused()).remediation);
    await removed();
  }));

test("a deleted folder is named in the question, with what the project has of it", () =>
  withWorkspace({}, async ({ fixture, folder, removed, row }) => {
    await rm(folder, { recursive: true });
    let asked: RemovalPreview | undefined;
    const { result } = await removed({
      confirm: (preview) => {
        asked = preview;
        return Effect.succeed([]);
      },
    });
    expect(asked).toMatchObject({
      folderState: "absent",
      lastCommit: { commit: fixture.commit, inProject: true },
    });
    expect(result.removed).toEqual([expect.stringMatching(/^volume /u)]);
    expect(await row()).toBeUndefined();
  }));

test("a record with nothing left to delete goes without a question", () =>
  withLocalFixture({ services: "  web:\n    type: nginx\n", routes: false }, async (fixture) => {
    const reached = Deferred.makeUnsafe<void>();
    const { remove, row } = removalContext(fixture, "");
    const fiber = Effect.runFork(
      fixture.provide(
        Effect.gen(function* () {
          const runner = yield* ProcessRunner;
          const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
          yield* local.create({ name: workspace, ...claim }).pipe(
            Effect.provideService(ProcessRunner, {
              ...runner,
              run: (request) =>
                request.args.includes("init")
                  ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
                  : runner.run(request),
            }),
          );
        }),
      ),
    );
    await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("20 seconds")));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect((await row())?.checkout).toBeUndefined();
    const { result } = await Effect.runPromise(remove({ confirm: () => Effect.die("asked") }));
    expect(result.removed).toEqual([]);
    expect(await row()).toBeUndefined();
  }));

test("a workspace whose app never started is removed like any other", () => {
  let failing = true;
  return withLocalFixture(
    {
      services: "  web:\n    type: nginx\n",
      routes: false,
      onApply: (phase) =>
        failing && phase === "before"
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: "test",
                operation: "apply",
                message: "Off.",
                remediation: "Turn it on.",
              }),
            )
          : Effect.void,
    },
    async (fixture) => {
      const { removed, row } = removalContext(fixture, "");
      await Effect.runPromise(
        Effect.flip(
          fixture.provide(
            Effect.gen(function* () {
              const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
              yield* local.create({ name: workspace, ...claim });
            }),
          ),
        ),
      );
      failing = false;
      const folder = (await row())?.checkout?.root ?? "";
      expect((await removed()).result.removed).toEqual([folder]);
      expect(await exists(folder)).toBe(false);
    },
  );
});

test("a copy at the path is refused until it is moved away", () =>
  withWorkspace({}, async ({ folder, refused, removed, paste }) => {
    await rename(folder, `${folder}.moved`);
    const copied = Bun.spawnSync(["cp", "-r", `${folder}.moved`, folder]);
    expect(copied.success).toBe(true);
    const refusal = await refused();
    expect(refusal).toMatchObject({ reason: "replaced" });
    expect(refusal).not.toHaveProperty("items");
    paste(refusal.remediation);
    expect(await exists(`${folder}.kept`)).toBe(true);
    await removed();
    expect(await exists(`${folder}.kept`)).toBe(true);
  }));

test("a folder that is not the workspace's is left alone, and the person is told", () => {
  const events: LandoEvent[] = [];
  return withWorkspace({ onEvent: (event) => void events.push(event) }, async ({ folder, removed }) => {
    await rm(folder, { recursive: true });
    await mkdir(folder);
    await writeFile(join(folder, "theirs"), "");
    expect((await removed()).result.removed).not.toContain(folder);
    expect(await exists(join(folder, "theirs"))).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ code: "LANDO_WORKSPACE_FOLDER_KEPT" }));
  });
});

test("a link in the folder's place is moved away, and what it leads to is kept", () =>
  withWorkspace({}, async ({ fixture, folder, refused, removed, paste }) => {
    const elsewhere = join(fixture.parent, "elsewhere");
    await rename(dirname(folder), elsewhere);
    await symlink(elsewhere, dirname(folder));
    const refusal = await refused();
    expect(refusal).toMatchObject({ reason: "replaced", message: expect.stringContaining(dirname(folder)) });
    paste(refusal.remediation);
    await removed();
    expect(await exists(join(elsewhere, folder.split("/").at(-1) ?? "", ".lando.yml"))).toBe(true);
  }));

test("a workspace made through a link to another disk is removed there", () =>
  withLocalFixture({ services: "  web:\n    type: nginx\n", routes: false }, async (fixture) => {
    const disk = join(fixture.parent, "disk");
    await mkdir(disk);
    await symlink(disk, `${fixture.projectRoot}.workspaces`);
    const { receipt } = await Effect.runPromise(
      fixture.provide(
        Effect.gen(function* () {
          const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
          const created = yield* local.create({ name: workspace, ...claim });
          yield* local.stop({ workspace });
          return created;
        }),
      ),
    );
    const folder = receipt.workspace?.directory ?? "";
    expect(folder).toStartWith(disk);
    const { removed } = removalContext(fixture, folder);
    expect((await removed()).result.removed).toContain(folder);
    expect(await exists(folder)).toBe(false);
  }));

test("a stash made while the commits come home stops the removal before anything is deleted", () =>
  withWorkspace({}, async ({ fixture, folder, refused, removed, row, commit }) => {
    const { git, projectRoot } = fixture;
    await commit("one");
    const refusal = await refused({
      race: {
        at: "update-ref",
        run: async () => {
          await writeFile(join(folder, "work"), "stashed");
          git(folder, "stash");
        },
      },
    });
    expect(refusal).toMatchObject({
      reason: "changed",
      remediation: again,
      receipt: { delivery: "settled" },
    });
    expect(refusal.message).toEndWith("Nothing was removed.");
    expect(await row()).toMatchObject({ state: "stopped" });
    expect(fixture.volumes.size).toBe(1);
    const { result } = await removed();
    const stash = result.kept.find(({ name }) => name === "refs/stash" || name === "stash@{0}");
    expect(git(projectRoot, "show", `${stash?.ref}:work`)).toBe("stashed");
  }));

test("a name that moves while the commits come home is a change, and never deleted for it", () =>
  withWorkspace({}, async ({ fixture, folder, ref, commit, refused, removed }) => {
    const { git, projectRoot } = fixture;
    await commit("one");
    const make = (message: string) =>
      git(folder, "commit-tree", "-p", "HEAD~1", "-m", message, "HEAD^{tree}");
    git(folder, "branch", "side", make("first"));
    const good = make("good");
    // Right before the fetch reads the names.
    const refusal = await refused({
      race: { at: ref, run: async () => git(folder, "branch", "-f", "side", good) },
    });
    expect(refusal).toMatchObject({ reason: "changed", remediation: again });

    const lost = make("a tag that goes");
    git(folder, "tag", "gone", lost);
    await removed({
      race: { at: ref, run: async () => git(folder, "tag", "-d", "gone") },
    });
    git(projectRoot, "cat-file", "-e", `${good}^{commit}`);
  }));

test("a commit made after the app is gone stops the removal before the folder goes", () => {
  let whileDestroying = async () => {};
  return withWorkspace(
    { beforeBringDown: Effect.suspend(() => Effect.promise(whileDestroying)) },
    async ({ fixture, refused, removed, row, commit }) => {
      let late = "";
      whileDestroying = async () => {
        late = await commit("late");
      };
      const refusal = await refused();
      whileDestroying = async () => {};
      const requestId = refusal.receipt?.requestId ?? "";
      expect(refusal).toMatchObject({
        reason: "changed",
        remediation: again,
        receipt: { delivery: "unfinished", completed: ["destroy"] },
      });
      expect(refusal.message).not.toContain("Nothing was removed.");
      expect((await row())?.state).toBe("partial");
      const { result } = await removed();
      expect(result.receipt).toMatchObject({ requestId, delivery: "settled" });
      expect(fixture.git(fixture.projectRoot, "rev-parse", result.ref ?? "")).toBe(late);
      expect((await removed({ requestId })).result.receipt).toMatchObject({ requestId, delivery: "settled" });
    },
  );
});

test("a runtime that stops answering before the app goes is not called a change, and the request goes on", () => {
  let answering = true;
  const off = new ProviderUnavailableError({
    providerId: "test",
    operation: "list",
    message: "Off.",
    remediation: "Turn it on.",
  });
  return withWorkspace(
    { observeServices: (rows) => (answering ? Effect.succeed(rows) : Effect.fail(off)) },
    async ({ fixture, folder, commit, refused, removed, row }) => {
      await commit("one");
      const refusal = await refused({
        race: {
          at: "update-ref",
          run: async () => {
            answering = false;
          },
        },
      });
      const requestId = refusal.receipt?.requestId ?? "";
      expect(refusal).toMatchObject({
        reason: "not-stopped",
        message: expect.stringContaining("it got no complete answer from provider test."),
        remediation: `lando doctor\n${again}`,
        receipt: { delivery: "unfinished", completed: [] },
      });
      expect(fixture.volumes.size).toBe(1);
      expect(await exists(folder)).toBe(true);
      expect(await refused()).toMatchObject({ reason: "not-stopped" });
      expect(await refused({ requestId })).toMatchObject({ remediation: `lando doctor\n${again}` });

      answering = true;
      expect((await removed()).result.receipt?.requestId).toBe(requestId);
      expect(await row()).toBeUndefined();
      expect(await exists(folder)).toBe(false);
    },
  );
});

test("a resume looks and asks again, and a change after a failed deletion keeps it unfinished", () => {
  let failing = true;
  return withWorkspace(
    {
      beforeBringDown: Effect.suspend(() =>
        failing
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: "test",
                operation: "bringDown",
                message: "Off.",
                remediation: "Turn it on.",
              }),
            )
          : Effect.void,
      ),
      running: true,
    },
    async ({ fixture, folder, refused, removed, commit, local }) => {
      failing = false;
      await Effect.runPromise(fixture.provide(local.stop({ workspace })));
      await commit("*.log\n", ".gitignore");
      failing = true;
      const { receipt } = await refused();
      expect(receipt).toMatchObject({ delivery: "unfinished", completed: [] });
      failing = false;
      const requestId = receipt?.requestId ?? "";
      await commit("two");
      const refusal = await refused({
        race: { at: "update-ref", run: () => writeFile(join(folder, "new.txt"), "") },
      });
      expect(refusal).toMatchObject({
        reason: "changed",
        receipt: { requestId, delivery: "unfinished" },
        remediation: again,
      });
      await rm(join(folder, "new.txt"));
      await writeFile(join(folder, "debug.log"), "");
      const asked: string[] = [];
      await removed({
        confirm: ({ entries }) => {
          asked.push(...entries);
          return Effect.succeed(entries);
        },
      });
      expect(asked).toEqual(["debug.log"]);
      expect(await exists(folder)).toBe(false);
    },
  );
});

test("a second removal at the same time is told to look first", () => {
  const reached = Deferred.makeUnsafe<void>();
  const go = Deferred.makeUnsafe<void>();
  let holding = false;
  return withWorkspace(
    {
      beforeBringDown: Effect.suspend(() =>
        holding ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(go))) : Effect.void,
      ),
    },
    async ({ remove, refused, removed, row }) => {
      holding = true;
      const first = Effect.runFork(remove());
      await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("20 seconds")));
      const requestId = (await row())?.currentRequest ?? "";
      const lookFirst = {
        _tag: "WorkspaceAdmissionError",
        reason: "in-progress",
        remediation: "lando workspace:status fix-cart",
      };
      expect(await refused({ confirm: () => Effect.die("asked") })).toMatchObject(lookFirst);
      expect(await refused({ requestId })).toMatchObject(lookFirst);
      await Effect.runPromise(Deferred.succeed(go, undefined));
      await Effect.runPromise(Fiber.join(first));
      expect((await removed({ requestId })).result.receipt).toMatchObject({ requestId, delivery: "settled" });
    },
  );
});

test("inside the folder, the person is sent to the project first", () =>
  withWorkspace({}, async ({ fixture, folder, refused }) => {
    expect(await refused({ from: folder })).toMatchObject({
      _tag: "WorkspaceSourceError",
      reason: "not-main-worktree",
      remediation: `cd ${fixture.projectRoot}\n${again}`,
    });
  }));

test("a removal that Lando only knows from its request names an unknown one", () =>
  withWorkspace({}, async ({ refused }) => {
    expect(await refused({ requestId: "req_unknown" })).toMatchObject({ reason: "unknown-request" });
  }));

test("a replaced project repository lets the person keep the workspace and remove its app", () =>
  withWorkspace({}, async ({ fixture, folder, refused, removed, row, commit, paste }) => {
    const { git, projectRoot } = fixture;
    const head = await commit("mine");
    await rename(join(projectRoot, ".git"), join(projectRoot, "previous.git"));
    git(projectRoot, "init", "-q");
    const before = await row();
    const refusal = await refused({ confirm: () => Effect.die("asked") });
    expect(await row()).toEqual(before);
    expect(refusal.reason).toBe("replaced");
    expect(refusal.remediation).toEndWith(again);
    paste(refusal.remediation);
    await removed();
    expect(git(`${folder}.kept`, "rev-parse", "HEAD")).toBe(head);
    expect(fixture.volumes.size).toBe(0);
    expect(await row()).toBeUndefined();
  }));

test("a replaced project repository requires stopping writers before moving the folder", () =>
  withWorkspace({ running: true }, async ({ fixture, folder, refused, local }) => {
    const { git, projectRoot } = fixture;
    await rename(join(projectRoot, ".git"), join(projectRoot, "previous.git"));
    git(projectRoot, "init", "-q");
    const refusal = await refused({ confirm: () => Effect.die("asked") });
    expect(refusal.remediation).toBe(`lando workspace:stop ${workspace}\n${again}`);
    await Effect.runPromise(fixture.provide(local.stop({ workspace })));
    expect((await refused()).remediation).toContain("mv ");
    expect(await exists(folder)).toBe(true);
  }));
