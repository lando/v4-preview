import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProcessExecError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { setWorkspaceRef } from "../src/ref-mutation.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

setDefaultTimeout(30_000);

const run = Effect.runPromise;

describe.skipIf(Bun.which("git") === null)("verified ref publication", () => {
  test.each(["publication", "undo"] as const)(
    "warns that a ref may have moved when the %s result is lost",
    (lost) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        const commit = f.commit(source);
        const pin = await run(pinGitWorktree(f.host, source));
        const ref = "refs/lando/workspaces/received";
        let published = false;
        const runner = f.host.runner;
        const host = {
          ...f.host,
          runner: {
            ...runner,
            run: (request: Parameters<typeof runner.run>[0]) =>
              Effect.gen(function* () {
                const update = request.args.includes("update-ref") && request.args.includes(ref);
                const undo = update && request.args.includes("-d");
                const result = undo ? undefined : yield* runner.run(request);
                if (update && !undo) published = true;
                if (lost === "publication" ? !update : !(undo || (published && !update)))
                  return result ?? (yield* runner.run(request));
                return yield* new ProcessExecError({
                  cmd: request.cmd,
                  message: "Lost the Git process result.",
                  remediation: "Retry.",
                });
              }),
          },
        };

        await expect(run(setWorkspaceRef({ host, pin, ref, commit }))).rejects.toMatchObject({
          reason: "git-failed",
          message: expect.stringMatching(/refs\/lando\/workspaces\/received.*may have been updated/iu),
        });
        expect(f.git(source, "rev-parse", ref)).toBe(commit);
      }),
  );

  test.each([
    { during: "lookup", winner: "same" },
    { during: "lookup", winner: "other" },
    { during: "update", winner: "same" },
    { during: "update", winner: "other" },
  ] as const)("names the commit when a fetch of the $winner commit wins during the $during", (race) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      const commits = { other: "", same: "" };
      for (const name of ["other", "same"] as const) {
        await f.file(source, "file", name);
        commits[name] = f.commit(source);
      }
      const pin = await run(pinGitWorktree(f.host, source));
      const ref = "refs/lando/workspaces/received";
      const runner = f.host.runner;
      let raced = false;
      const win = Effect.sync(() => {
        raced = true;
        f.git(source, "update-ref", ref, commits[race.winner]);
      });
      const host = {
        ...f.host,
        runner: {
          ...runner,
          run: (request: Parameters<typeof runner.run>[0]) => {
            const at = race.during === "lookup" ? "show-ref" : "update-ref";
            if (raced || !request.args.includes(at)) return runner.run(request);
            return race.during === "lookup"
              ? runner.run(request).pipe(Effect.tap(() => win))
              : win.pipe(Effect.andThen(runner.run(request)));
          },
        },
      };

      await run(setWorkspaceRef({ host, pin, ref, commit: commits.same }));

      expect(raced).toBe(true);
      expect(f.git(source, "rev-parse", ref)).toBe(commits.same);
    }),
  );

  test("reports a ref that Git cannot update instead of trying again", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const pin = await run(pinGitWorktree(f.host, source));
      const directory = join(source, ".git", "refs", "lando", "workspaces");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "received.lock"), "");

      await expect(
        run(setWorkspaceRef({ host: f.host, pin, ref: "refs/lando/workspaces/received", commit })),
      ).rejects.toMatchObject({ reason: "git-failed", message: expect.stringContaining("received.lock") });
    }));

  test("refuses names outside the workspace namespace and commits the repository does not hold", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const pin = await run(pinGitWorktree(f.host, source));
      const ref = "refs/lando/workspaces/received";

      for (const name of ["refs/heads/main", `${ref}/base`, "refs/lando/workspaces/-x~1", "HEAD"])
        await expect(run(setWorkspaceRef({ host: f.host, pin, ref: name, commit }))).rejects.toMatchObject({
          reason: "ref-conflict",
        });
      await expect(
        run(setWorkspaceRef({ host: f.host, pin, ref, commit: `${"0".repeat(39)}1` })),
      ).rejects.toMatchObject({ reason: "commit-missing" });
      f.git(source, "symbolic-ref", ref, "refs/heads/main");
      await expect(run(setWorkspaceRef({ host: f.host, pin, ref, commit }))).rejects.toMatchObject({
        reason: "ref-conflict",
      });
      expect(f.git(source, "for-each-ref", "--format=%(refname) %(symref)")).toBe(
        `refs/heads/main \n${ref} refs/heads/main`,
      );
    }));
});
