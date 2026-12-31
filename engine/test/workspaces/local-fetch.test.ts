import { expect, setDefaultTimeout, test } from "bun:test";
import { appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { shellArg } from "@lando/paths/shell-quote";
import { type LandoEvent, ProcessRunner } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, type LocalFixtureOptions, withLocalFixture } from "./local-adapters-fixture.ts";

setDefaultTimeout(30_000);

const workspace = "fix-cart";
const claim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };

const withWorkspace = (
  options: LocalFixtureOptions,
  body: (context: Awaited<ReturnType<typeof createWorkspace>>) => Promise<void>,
) =>
  withLocalFixture({ services: "  web:\n    type: nginx\n", routes: false, ...options }, async (fixture) =>
    body(await createWorkspace(fixture)),
  );

const createWorkspace = async (fixture: LocalFixture) => {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const local = await run(
    fixture.provide(Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces)),
  );
  const { receipt } = await run(fixture.provide(local.create({ name: workspace, ...claim })));
  const folder = receipt.workspace?.directory;
  if (folder === undefined) throw new Error("The workspace has no folder.");
  const slug = folder.split(/[\\/]/u).at(-1);
  const ref = `refs/lando/workspaces/${slug}`;
  const commit = async (content: string) => {
    await writeFile(join(folder, "work"), content);
    fixture.git(folder, "add", "work");
    fixture.git(folder, "commit", "-qm", content);
    return fixture.git(folder, "rev-parse", "HEAD");
  };
  const refCommit = () => fixture.git(fixture.projectRoot, "rev-parse", ref);
  /** Fetch while something else happens just before Git moves a ref. */
  const fetchRacing = (race: Effect.Effect<unknown>) =>
    fixture.provide(
      Effect.gen(function* () {
        const runner = yield* ProcessRunner;
        return yield* local.fetch(workspace).pipe(
          Effect.provideService(ProcessRunner, {
            ...runner,
            run: (request) =>
              request.args.includes("update-ref")
                ? Effect.andThen(race, runner.run(request))
                : runner.run(request),
          }),
        );
      }),
    );
  return {
    fixture,
    local,
    receipt,
    folder,
    ref,
    commit,
    refCommit,
    fetchRacing,
    fetch: () => run(fixture.provide(local.fetch(workspace))),
    refuse: () => run(Effect.flip(fixture.provide(local.fetch(workspace)))),
    stop: () => run(fixture.provide(local.stop({ workspace }))),
    start: () => run(fixture.provide(local.start({ workspace }))),
  };
};

test("fetches from a running workspace, and says what a stopped one holds that is not a commit", () =>
  withWorkspace({}, async ({ fixture, receipt, folder, ref, commit, refCommit, fetch, stop }) => {
    const { git, projectRoot } = fixture;
    const head = await commit("one");
    const running = await fetch();
    expect(running.result).toEqual({
      workspaceId: receipt.workspaceId,
      projectRoot,
      baseCommit: fixture.commit,
      headCommit: head,
      commits: 1,
      ref,
      bytes: expect.any(Number),
      sha256: expect.any(String),
      kept: [],
      failed: [],
      left: 0,
    });
    expect(running.details).toEqual({
      name: workspace,
      directory: folder,
      takenNames: ["main"],
      branch: "absent",
    });
    expect(refCommit()).toBe(head);
    expect(git(projectRoot, "rev-parse", "HEAD")).toBe(fixture.commit);
    const recorded = await Effect.runPromise(
      fixture.provide(Effect.flatMap(workspaceClient(projectRoot), (client) => client.lookup(workspace))),
    );
    expect(recorded).toMatchObject({ lastFetchedCommit: head, info: { headCommit: head } });

    await stop();
    git(projectRoot, "branch", workspace, fixture.commit);
    expect((await fetch()).details.branch).toBe("behind");
    git(projectRoot, "branch", "-f", workspace, head);
    expect((await fetch()).details.branch).toBe("current");
    expect((await fetch()).result).toMatchObject({ commits: 0, dirty: false, omitted: [] });
    await writeFile(join(folder, "work"), "changed");
    await writeFile(join(folder, "notes.txt"), "mine");
    await appendFile(join(folder, ".lando.local.yml"), "# edited\n");
    const { result, details } = await fetch();
    expect(result).toMatchObject({
      dirty: true,
      omitted: [
        { path: "notes.txt", reason: "untracked" },
        { path: ".lando.local.yml", reason: "ignored" },
      ],
    });
    expect(details.uncommitted).toEqual({ changed: 1, untracked: 1 });
  }));

test("a commit that cannot come is reported, and the fetch of HEAD still counts", () =>
  withWorkspace({}, async ({ fixture, folder, ref, commit, fetch }) => {
    const { git, projectRoot } = fixture;
    const other = await commit("other");
    git(folder, "branch", "other");
    git(folder, "reset", "-q", "--hard", fixture.commit);
    const head = await commit("one");
    git(projectRoot, "update-ref", `${ref}.${other}`, fixture.commit);
    expect((await fetch()).result).toMatchObject({
      headCommit: head,
      kept: [],
      failed: [{ name: "refs/heads/other", commit: other, reason: expect.any(String) }],
      left: 0,
    });
    const recorded = await Effect.runPromise(
      fixture.provide(Effect.flatMap(workspaceClient(projectRoot), (client) => client.lookup(workspace))),
    );
    expect(recorded).toMatchObject({ lastFetchedCommit: head });
  }));

test("a stopped workspace whose folder cannot be checked still gives its commits, with a warning", () => {
  const warnings: LandoEvent[] = [];
  const onEvent = (event: LandoEvent) => {
    if (event._tag === "message.warn") warnings.push(event);
  };
  return withWorkspace({ onEvent }, async ({ folder, fixture, commit, refCommit, fetch, stop }) => {
    const head = await commit("one");
    await stop();
    await writeFile(join(fixture.git(folder, "rev-parse", "--absolute-git-dir"), "index"), "broken");
    warnings.length = 0;
    const { result, details } = await fetch();
    expect(refCommit()).toBe(head);
    expect(result.dirty).toBeUndefined();
    expect(details.uncommitted).toBeUndefined();
    expect(warnings).toMatchObject([
      { code: "LANDO_WORKSPACE_NOT_INSPECTED", body: expect.stringContaining(folder) },
    ]);
  });
});

test("two fetches at once both succeed, and the ref ends at the newer HEAD", () =>
  withWorkspace({}, async ({ commit, refCommit, fetch, fetchRacing }) => {
    await commit("one");
    let second = "";
    const first = await Effect.runPromise(
      fetchRacing(
        Effect.promise(async () => {
          if (second !== "") return;
          second = await commit("two");
          expect((await fetch()).result.headCommit).toBe(second);
        }),
      ),
    );
    expect(first.result.headCommit).toBe(second);
    expect(refCommit()).toBe(second);
  }));

test("a fetch that loses the ref five times answers busy and overwrites nothing", () =>
  withWorkspace({}, async ({ fixture, ref, commit, refCommit, fetchRacing }) => {
    await commit("mine");
    const { git, projectRoot } = fixture;
    let races = 0;
    let latest = "";
    const error = await Effect.runPromise(
      Effect.flip(
        fetchRacing(
          Effect.sync(() => {
            races++;
            latest = git(projectRoot, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `race ${races}`);
            git(projectRoot, "update-ref", ref, latest);
          }),
        ),
      ),
    );
    expect(error).toMatchObject({
      _tag: "WorkspaceAdmissionError",
      reason: "busy",
      remediation: "lando workspace:status fix-cart",
    });
    expect(races).toBe(5);
    expect(refCommit()).toBe(latest);
  }));

test("answers busy while the workspace stops", () => {
  const reached = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  return withWorkspace(
    { beforeBringDown: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)) },
    async ({ fixture, local, refuse }) => {
      const stopping = Effect.runFork(fixture.provide(local.stop({ workspace })));
      await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("10 seconds")));
      try {
        expect(await refuse()).toMatchObject({
          _tag: "WorkspaceAdmissionError",
          reason: "busy",
          remediation: "lando workspace:status fix-cart",
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await Effect.runPromise(Fiber.join(stopping));
      }
    },
  );
});

test("an unfinished start is refused with the start command, after which the fetch works", () => {
  const reached = Deferred.makeUnsafe<void>();
  let armed = false;
  return withWorkspace(
    {
      onApply: (phase) =>
        phase === "before" && armed
          ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
          : Effect.void,
    },
    async ({ fixture, local, commit, fetch, refuse, start, stop }) => {
      const head = await commit("one");
      await stop();
      armed = true;
      const starting = Effect.runFork(fixture.provide(local.start({ workspace })));
      await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("10 seconds")));
      await Effect.runPromise(Fiber.interrupt(starting));
      armed = false;

      expect(await refuse()).toMatchObject({
        _tag: "WorkspaceRequestError",
        reason: "invalid-state",
        remediation: "lando workspace:start fix-cart",
      });
      await start();
      expect((await fetch()).result.headCommit).toBe(head);
    },
  );
});

test("a workspace without its folder is refused with the remove command", () =>
  withWorkspace({}, async ({ folder, refuse, stop }) => {
    await stop();
    await rm(folder, { recursive: true });
    expect(await refuse()).toMatchObject({
      _tag: "WorkspaceRequestError",
      reason: "invalid-state",
      remediation: "lando workspace:remove fix-cart",
    });
  }));

test("a branch without a commit is refused with the command that leaves it", () =>
  withWorkspace({}, async ({ fixture, folder, commit, fetch, refuse }) => {
    const { git } = fixture;
    const head = await commit("one");
    git(folder, "switch", "-q", "--orphan", "scratch");
    expect(await refuse()).toMatchObject({
      _tag: "WorkspaceSourceError",
      reason: "commit-missing",
      message: "Workspace fix-cart is on a branch that has no commit yet (scratch).",
      remediation: `git -C ${shellArg(folder)} switch fix-cart`,
    });
    git(folder, "branch", "-D", "fix-cart");
    expect(await refuse()).toMatchObject({
      remediation: `git -C ${shellArg(folder)} switch --detach ${fixture.commit}`,
    });
    git(folder, "switch", "-q", "--detach", head);
    expect((await fetch()).result.headCommit).toBe(head);
  }));

test("a workspace that lost its HEAD commit is not called empty", () =>
  withWorkspace({}, async ({ folder, commit, refuse }) => {
    const head = await commit("one");
    await rm(join(folder, ".git", "objects", head.slice(0, 2), head.slice(2)));
    expect(await refuse()).toMatchObject({
      _tag: "GitRepositoryError",
      reason: "commit-missing",
      message: expect.stringContaining("Git could not read all the history of workspace fix-cart."),
      remediation: `git -C ${shellArg(folder)} fsck`,
    });
  }));

test("a workspace whose HEAD commit lost its parent or a file is named with the check to run", () =>
  withWorkspace({}, async ({ fixture, folder, commit, refuse }) => {
    const parent = await commit("one");
    await commit("two");
    const file = fixture.git(folder, "rev-parse", "HEAD:work");
    for (const id of [file, parent]) {
      const path = join(folder, ".git", "objects", id.slice(0, 2), id.slice(2));
      await rm(path);
      await writeFile(path, "");
      expect(await refuse()).toMatchObject({
        _tag: "GitRepositoryError",
        reason: "incomplete-history",
        message: expect.stringMatching(/^Git could not read all the history of workspace fix-cart\./u),
        remediation: `git -C ${shellArg(folder)} fsck`,
      });
    }
  }));

test("a project that cannot read its own copy of the HEAD commit is named with the check to run", () =>
  withWorkspace({}, async ({ fixture, folder, commit, refuse }) => {
    const { git, projectRoot } = fixture;
    const head = await commit("one");
    git(projectRoot, "fetch", "-q", folder, "HEAD");
    const path = join(projectRoot, ".git", "objects", head.slice(0, 2), head.slice(2));
    await rm(path);
    await writeFile(path, "");
    expect(await refuse()).toMatchObject({
      _tag: "GitRepositoryError",
      message: expect.stringMatching(/^Git could not read all the history of the project\./u),
      remediation: `git -C ${shellArg(projectRoot)} fsck`,
    });
  }));

test("a HEAD commit that Git rejects is named, with the ways on", () =>
  withWorkspace({}, async ({ fixture, folder, commit, fetch, refuse }) => {
    const { git } = fixture;
    await commit("one");
    const path = join(folder, ".git", "rejected");
    const good = git(folder, "cat-file", "commit", "HEAD");
    await writeFile(path, `${good.replace(/^author .*$/mu, "author Me 1 +0000")}\n`);
    const bad = git(folder, "hash-object", "-t", "commit", "-w", "--literally", path);
    git(folder, "switch", "-qc", "bad", bad);
    expect(await refuse()).toMatchObject({
      _tag: "GitRepositoryError",
      reason: "invalid-bundle",
      side: "workspace",
      message: expect.stringContaining(bad),
      remediation: expect.stringContaining("lando workspace:fetch fix-cart"),
    });
    git(folder, "switch", "-q", workspace);
    expect((await fetch()).result.failed).toMatchObject([{ name: "refs/heads/bad", commit: bad }]);
  }));

test("a shallow workspace is refused with the command that completes it", () =>
  withWorkspace({}, async ({ fixture, folder, commit, fetch, refuse }) => {
    const { git, projectRoot } = fixture;
    git(projectRoot, "commit", "-q", "--allow-empty", "-m", "newer");
    git(folder, "remote", "add", "origin", pathToFileURL(projectRoot).href);
    git(folder, "fetch", "-q", "--depth", "1", "origin", "main");
    const head = await commit("one");
    expect(await refuse()).toMatchObject({
      _tag: "WorkspaceSourceError",
      reason: "incomplete-history",
      remediation: `git -C ${shellArg(folder)} fetch --unshallow origin`,
    });
    git(folder, "remote", "remove", "origin");
    expect(await refuse()).toMatchObject({
      remediation: `Fetch the older history into ${folder} first. It has no usable Git remote to fetch it from.`,
    });
    git(folder, "remote", "add", "origin", pathToFileURL(projectRoot).href);
    git(folder, "fetch", "--unshallow");
    expect((await fetch()).result.headCommit).toBe(head);
  }));
