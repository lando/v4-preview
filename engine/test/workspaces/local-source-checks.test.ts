import { expect, test } from "bun:test";
import { access, chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitRepositoryError } from "@lando/git/repository-error";
import {
  CommandInputValidationError,
  HostApprovalRequiredError,
  LandofileValidationError,
  WorkspaceSourceError,
} from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { checkWorkspaceSource } from "../../src/workspaces/local/source-checks.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

const check = (fixture: LocalFixture, overrides: { name?: string; ref?: string } = {}) =>
  fixture.provide(
    checkWorkspaceSource({
      host: fixture.host,
      root: AbsolutePath.make(fixture.projectRoot),
      name: overrides.name ?? fixture.workspaceName,
      ...(overrides.ref === undefined ? {} : { ref: overrides.ref }),
    }),
  );

const commitAll = async (fixture: LocalFixture, files: Readonly<Record<string, string>>) => {
  for (const [name, content] of Object.entries(files)) await fixture.projectFile(name, content);
  fixture.git(fixture.projectRoot, "add", "-A");
  fixture.git(fixture.projectRoot, "commit", "-qm", "files");
  return fixture.git(fixture.projectRoot, "rev-parse", "HEAD");
};

test("accepts a clean checkout and returns its HEAD without asking", () =>
  withLocalFixture({ interactive: true }, async (fixture) => {
    fixture.interaction.answer = true;
    expect(await Effect.runPromise(check(fixture))).toEqual({ commit: fixture.commit });
    expect(fixture.interaction.confirmCalls).toEqual([]);
    expect(fixture.planCalls.at(-1)).toMatchObject({
      root: fixture.projectRoot,
      options: { capabilities: "available", purpose: "existing", readOnly: true },
    });
  }));

test.each([
  ["modified tracked file", "modified"],
  ["untracked file", "untracked"],
] as const)("refuses a checkout with a %s unless --ref names a commit", async (_label, kind) => {
  await withLocalFixture({}, async (fixture) => {
    if (kind === "modified") await writeFile(join(fixture.projectRoot, ".lando.yml"), "name: shop\n# edit\n");
    else await fixture.projectFile("new-file", "untracked\n");
    const dirty = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(dirty).toBeInstanceOf(WorkspaceSourceError);
    expect(dirty).toMatchObject({
      reason: "source-dirty",
      message: "This checkout has uncommitted changes or untracked files. A workspace starts from a commit.",
      remediation: "Commit or stash them, or pass --ref HEAD to use the last commit as it is.",
    });
    expect(await Effect.runPromise(check(fixture, { ref: "HEAD" }))).toEqual({
      commit: fixture.commit,
    });
  });
});

test("refuses a commit missing at the requested ref", () =>
  withLocalFixture({}, async (fixture) => {
    const failure = await Effect.runPromise(Effect.flip(check(fixture, { ref: "missing-ref" })));
    expect(failure).toBeInstanceOf(WorkspaceSourceError);
    expect(failure).toMatchObject({ reason: "commit-missing" });
  }));

test.each([".lando.local.yml", ".lando.local.ts"] as const)(
  "refuses a commit that tracks %s as a ref input error",
  (path) =>
    withLocalFixture({}, async (fixture) => {
      const commit = await commitAll(fixture, { [path]: "name: shop\n" });
      for (const ref of [undefined, commit]) {
        const failure = await Effect.runPromise(
          Effect.flip(check(fixture, ref === undefined ? {} : { ref })),
        );
        expect(failure).toBeInstanceOf(CommandInputValidationError);
        expect(failure).toMatchObject({ field: "ref", kind: "flag", reason: "invalid" });
      }
    }),
);

test("refuses a commit that holds .lando/plugins", () =>
  withLocalFixture({}, async (fixture) => {
    await commitAll(fixture, { ".lando/plugins/host.ts": "export default {};\n" });
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBeInstanceOf(WorkspaceSourceError);
    expect(failure).toMatchObject({ reason: "app-plugins" });
  }));

test("refuses a checkout root that is not the app root", () =>
  withLocalFixture({}, async (fixture) => {
    await rm(join(fixture.projectRoot, ".lando.yml"));
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBeInstanceOf(WorkspaceSourceError);
    expect(failure).toMatchObject({ reason: "not-an-app" });
  }));

test.each([
  "Bad Name",
  "a".repeat(47),
  "-leading",
  "trailing-",
  "two--hyphens",
  "a".repeat(46).replace("a", "A"),
])("refuses the invalid workspace name %s", (name) =>
  withLocalFixture({}, async (fixture) => {
    const failure = await Effect.runPromise(Effect.flip(check(fixture, { name })));
    expect(failure).toBeInstanceOf(CommandInputValidationError);
    expect(failure).toMatchObject({ field: "name", kind: "arg", reason: "invalid" });
  }),
);

test("accepts a 46-character workspace name", () =>
  withLocalFixture({}, async (fixture) => {
    expect(await Effect.runPromise(check(fixture, { name: "a".repeat(46) }))).toEqual({
      commit: fixture.commit,
    });
  }));

test("reports the earlier of two failing conditions", () =>
  withLocalFixture({}, async (fixture) => {
    await rm(join(fixture.projectRoot, ".lando.yml"));
    const notApp = await Effect.runPromise(Effect.flip(check(fixture, { name: "Bad Name" })));
    expect(notApp).toMatchObject({ _tag: "WorkspaceSourceError", reason: "not-an-app" });
  }));

test("checks a dirty checkout before a commit that tracks a local file, and that before app plugins", async () => {
  await withLocalFixture({}, async (fixture) => {
    await commitAll(fixture, { ".lando.local.yml": "name: shop\n" });
    await fixture.projectFile("untracked", "x\n");
    const dirty = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(dirty).toMatchObject({ _tag: "WorkspaceSourceError", reason: "source-dirty" });
  });
  await withLocalFixture({}, async (fixture) => {
    await commitAll(fixture, {
      ".lando.local.yml": "name: shop\n",
      ".lando/plugins/host.ts": "export default {};\n",
    });
    const local = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(local).toMatchObject({ _tag: "CommandInputValidationError", field: "ref" });
  });
});

test("passes an unapproved project's error unchanged and stores nothing", () =>
  withLocalFixture({}, async (fixture) => {
    const approval = new HostApprovalRequiredError({
      appRoot: fixture.projectRoot,
      items: [{ kind: "plan-exposure", file: join(fixture.projectRoot, ".lando.ts"), path: [] }],
      message: "This project needs your approval to use your computer.",
      remediation: "Review the listed items, then run `lando app:trust`.",
    });
    fixture.setProjectPlanError(approval);
    const beforeTarget = await readFile(fixture.targetPath, "utf8");
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBe(approval);
    expect(await readFile(fixture.targetPath, "utf8")).toBe(beforeTarget);
    await expect(access(fixture.clientPath)).rejects.toMatchObject({ code: "ENOENT" });
  }));

test("passes a broken project's error unchanged, stores nothing, and the same name works when fixed", () =>
  withLocalFixture({}, async (fixture) => {
    const broken = new LandofileValidationError({
      message: "The Landofile is broken.",
      file: join(fixture.projectRoot, ".lando.yml"),
      issues: [],
      remediation: "Fix the Landofile.",
    });
    fixture.setProjectPlanError(broken);
    const beforeTarget = await readFile(fixture.targetPath, "utf8");
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBe(broken);
    expect(await readFile(fixture.targetPath, "utf8")).toBe(beforeTarget);
    await expect(access(fixture.clientPath)).rejects.toMatchObject({ code: "ENOENT" });

    fixture.setProjectPlanError(undefined);
    expect(await Effect.runPromise(check(fixture))).toEqual({ commit: fixture.commit });
  }));

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "refuses an unwritable workspace parent before reading the plan and creates nothing",
  () =>
    withLocalFixture({}, async (fixture) => {
      const before = fixture.planCalls.length;
      await chmod(fixture.parent, 0o555);
      try {
        const failure = await Effect.runPromise(Effect.flip(check(fixture)));
        expect(failure).toBeInstanceOf(GitRepositoryError);
        expect(failure).toMatchObject({
          reason: "git-failed",
          message: expect.stringContaining(fixture.parent),
          remediation: expect.stringContaining(fixture.parent),
        });
        expect(fixture.planCalls).toHaveLength(before);
        await expect(access(`${fixture.projectRoot}.workspaces`)).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(access(fixture.workspaceRoot)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await chmod(fixture.parent, 0o755);
      }
    }),
);

test("refuses a clean checkout whose submodule hides its status, and accepts --ref HEAD", () =>
  withLocalFixture({}, async (fixture) => {
    const library = join(fixture.parent, "library");
    await mkdir(library);
    fixture.git(library, "init", "-q", "--initial-branch=main");
    await writeFile(join(library, "book.txt"), "pages\n");
    fixture.git(library, "add", "-A");
    fixture.git(library, "commit", "-qm", "library");
    fixture.git(
      fixture.projectRoot,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      library,
      "library",
    );
    fixture.git(fixture.projectRoot, "add", "-A");
    fixture.git(fixture.projectRoot, "commit", "-qm", "submodule");
    const head = fixture.git(fixture.projectRoot, "rev-parse", "HEAD");
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBeInstanceOf(WorkspaceSourceError);
    expect(failure).toMatchObject({
      reason: "source-dirty",
      message:
        "Lando can't tell whether this checkout has uncommitted changes, for example because it has submodules.",
      remediation: "Pass --ref HEAD to use the last commit as it is, or specify another commit.",
    });
    expect(await Effect.runPromise(check(fixture, { ref: "HEAD" }))).toEqual({ commit: head });
  }));

test("a repository without commits fails as commit-missing rather than uncommitted changes", () =>
  withLocalFixture({}, async (fixture) => {
    await rm(join(fixture.projectRoot, ".git"), { recursive: true, force: true });
    fixture.git(fixture.projectRoot, "init", "-q", "--initial-branch=main");
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBeInstanceOf(WorkspaceSourceError);
    expect(failure).toMatchObject({ reason: "commit-missing" });
    expect(failure.message).not.toContain("uncommitted changes");
  }));

test("refuses a file in the workspace destination before reading the project plan", () =>
  withLocalFixture({}, async (fixture) => {
    const path = `${fixture.projectRoot}.workspaces`;
    await writeFile(path, "keep me");
    const before = fixture.planCalls.length;
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBeInstanceOf(GitRepositoryError);
    expect(failure).toMatchObject({ paths: [path], remediation: expect.stringContaining("Move") });
    expect(fixture.planCalls).toHaveLength(before);
    expect(await readFile(path, "utf8")).toBe("keep me");
  }));

test("accepts a workspace destination that links to a folder elsewhere", () =>
  withLocalFixture({}, async (fixture) => {
    const elsewhere = `${fixture.projectRoot}-elsewhere`;
    await mkdir(elsewhere);
    await symlink(elsewhere, `${fixture.projectRoot}.workspaces`, "junction");
    expect(await Effect.runPromise(check(fixture))).toEqual({ commit: fixture.commit });
  }));

test.each([
  ["a folder that is gone", (fixture: LocalFixture) => join(fixture.parent, "gone"), /doesn't lead/u],
  ["itself", (fixture: LocalFixture) => `${fixture.projectRoot}.workspaces`, /doesn't lead/u],
  ["the project itself", (fixture: LocalFixture) => fixture.projectRoot, /link into the project/u],
] as const)("refuses a workspace destination that links to %s", (_name, target, message) =>
  withLocalFixture({}, async (fixture) => {
    const folder = `${fixture.projectRoot}.workspaces`;
    await symlink(target(fixture), folder, "junction");
    const before = fixture.planCalls.length;
    const failure = await Effect.runPromise(Effect.flip(check(fixture)));
    expect(failure).toBeInstanceOf(GitRepositoryError);
    expect(failure).toMatchObject({ reason: "git-failed", message: expect.stringMatching(message) });
    expect(failure.message).toContain(folder);
    expect(fixture.planCalls).toHaveLength(before);
  }),
);
