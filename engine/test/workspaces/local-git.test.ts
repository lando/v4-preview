import { expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { probeSource, quarantine, repository } from "../../src/workspaces/local/git.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";

test("repositories and probes the main checkout", () =>
  withLocalFixture({}, async (fixture) => {
    const pin = await Effect.runPromise(repository(fixture.host, fixture.projectRoot));
    expect(pin.root).toBe(fixture.projectRoot);
    expect(pin.gitDir).toBe(pin.commonDir);
    expect(await Effect.runPromise(probeSource(fixture.host, pin, fixture.commit))).toEqual({
      objects: "present",
    });
    expect(await Effect.runPromise(probeSource(fixture.host, pin, "f".repeat(40)))).toEqual({
      objects: "missing",
      have: [],
    });
  }));

test("refuses a linked worktree and a folder with no Git checkout", () =>
  withLocalFixture({}, async (fixture) => {
    const linked = join(fixture.parent, "linked");
    fixture.git(fixture.projectRoot, "worktree", "add", "-q", "-b", "feature", linked);
    const linkedError = await Effect.runPromise(Effect.flip(repository(fixture.host, linked)));
    expect(linkedError).toMatchObject({ _tag: "WorkspaceSourceError", reason: "not-main-worktree" });

    const outside = join(fixture.parent, "outside");
    await mkdir(outside);
    const missingError = await Effect.runPromise(Effect.flip(repository(fixture.host, outside)));
    expect(missingError).toMatchObject({ _tag: "GitRepositoryError", reason: "not-a-repository" });
  }));

test("refuses a commit that holds app plugins", () =>
  withLocalFixture({}, async (fixture) => {
    const plugin = join(fixture.projectRoot, ".lando", "plugins");
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "host.ts"), "export default {};\n");
    fixture.git(fixture.projectRoot, "add", "-A");
    fixture.git(fixture.projectRoot, "commit", "-qm", "plugins");
    const commit = fixture.git(fixture.projectRoot, "rev-parse", "HEAD");
    const pin = await Effect.runPromise(repository(fixture.host, fixture.projectRoot));
    expect(await Effect.runPromise(Effect.flip(probeSource(fixture.host, pin, commit)))).toMatchObject({
      _tag: "WorkspaceSourceError",
      reason: "app-plugins",
    });
  }));

test("refuses a shallow clone with the incomplete-history remedy", () =>
  withLocalFixture({}, async (fixture) => {
    const source = join(fixture.parent, "origin");
    await mkdir(source);
    fixture.git(source, "init", "-q", "--initial-branch=main");
    for (const name of ["one", "two"]) {
      await writeFile(join(source, name), `${name}\n`);
      fixture.git(source, "add", "-A");
      fixture.git(source, "commit", "-qm", name);
    }
    const clone = join(fixture.parent, "clone");
    fixture.git(
      fixture.parent,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--depth=1",
      `file://${source}`,
      clone,
    );
    const pin = await Effect.runPromise(repository(fixture.host, await realpath(clone)));
    const commit = fixture.git(clone, "rev-parse", "HEAD");
    const error = await Effect.runPromise(Effect.flip(probeSource(fixture.host, pin, commit)));
    expect(error).toMatchObject({
      _tag: "GitRepositoryError",
      reason: "incomplete-history",
      remediation: expect.stringContaining("git fetch --unshallow"),
    });
  }));

test("quarantine is unavailable in this local adapter", async () => {
  const error = await Effect.runPromise(Effect.flip(quarantine()));
  expect(error).toMatchObject({ _tag: "WorkspaceUnavailableError", reason: "prerequisite-missing" });
});
