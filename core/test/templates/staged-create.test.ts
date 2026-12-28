import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { TemplatePlanInput } from "../../src/cli/templates/pipeline.ts";
import { setupWorkspace } from "./fixtures/workspace.ts";

const manifest = `id: starter
title: Starter
description: Staged create
version: 1.0.0
target: either
`;
const privateRule = `rules:
  - match: private.txt
    mode: "0600"
`;

const starterWorkspace = async (rules = privateRule) => {
  const ws = await setupWorkspace();
  const files = join(ws.starter, "files");
  await writeFile(join(ws.starter, "template.yml"), manifest + rules);
  await mkdir(join(files, "docs"));
  await writeFile(join(files, "a.txt.tmpl"), '{{ length(glob("**/*")) }}\n');
  await writeFile(join(files, "docs", "c.txt"), "c\n");
  await writeFile(join(files, "private.txt"), "private\n");
  const run = (input: Partial<TemplatePlanInput> = {}, remote = false) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { planned, dryRun, apply } = yield* ws.planNew(input, remote);
        return dryRun ? planned : yield* apply;
      }).pipe(Effect.result, Effect.scoped, Effect.provide(ws.layer)),
    );
  /** What a create killed while it built its project leaves in the destination. */
  const leaveStage = async () => {
    const name = `.lando-create-${randomUUID()}`;
    await mkdir(join(ws.site, name, "docs"), { recursive: true });
    await writeFile(join(ws.site, name, "docs", "old.txt"), "old");
    return name;
  };
  return { ...ws, run, leaveStage };
};

const tree = async (root: string) => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(
    await Promise.all(
      files.sort().map(async (path) => [path.slice(root.length + 1), await readFile(path, "utf8")] as const),
    ),
  );
};

const complete = { "a.txt": "0\n", [join("docs", "c.txt")]: "c\n", "private.txt": "private\n" };
const ordinaryRefusal = (destination: string) => ({
  _tag: "Failure",
  failure: {
    _tag: "TemplateTargetError",
    destination,
    remediation: expect.stringContaining("--add"),
  },
});

test("a folder that holds only a killed create's leftovers is empty for a preview and a create", async () => {
  await using ws = await starterWorkspace();
  const clean = await ws.run({ dryRun: true });
  expect(clean._tag).toBe("Success");
  const stage = await ws.leaveStage();
  // The preview reads the same project as before, and leaves the leftovers for a create to remove.
  expect(await ws.run({ dryRun: true })).toEqual(clean);
  expect(await readdir(ws.site)).toEqual([stage]);
  expect(await ws.run()).toMatchObject({ _tag: "Success", success: { status: "created", messages: [] } });
  expect(await tree(ws.site)).toEqual(complete);
  expect(await ws.run()).toMatchObject(ordinaryRefusal(ws.site));
});

test("a remote template's approved plan survives a killed create", async () => {
  // A remote template declares no file rules and reads no project files.
  await using ws = await starterWorkspace("");
  await writeFile(join(ws.starter, "files", "a.txt.tmpl"), "0\n");
  await ws.leaveStage();
  const preview = await ws.run({ dryRun: true }, true);
  if (preview._tag === "Failure" || preview.success.status !== "planned") throw new Error("Expected a plan.");
  const { approval } = preview.success;
  if (approval.requirement !== "consent" || approval.planDigest === undefined)
    throw new Error("Expected a plan digest.");
  await ws.leaveStage();
  const created = await ws.run(
    {
      interaction: { noPrompt: true, mode: "non-interactive", yes: false },
      approval: { yes: false, trust: false, approve: approval.planDigest },
    },
    true,
  );
  expect(created).toMatchObject({ _tag: "Success", success: { status: "created", consent: "approved" } });
  expect(await tree(ws.site)).toEqual(complete);
});

test.each([
  ["file", (path: string) => writeFile(path, "mine")],
  ["folder with another name", (path: string) => mkdir(`${path}-mine`)],
])("a %s that resembles leftovers keeps the folder occupied", async (_kind, make) => {
  await using ws = await starterWorkspace("");
  await mkdir(ws.site);
  await make(join(ws.site, `.lando-create-${randomUUID()}`));
  const before = await readdir(ws.site);
  for (const remote of [false, true])
    for (const dryRun of [false, true])
      expect(await ws.run({ dryRun }, remote)).toMatchObject(ordinaryRefusal(ws.site));
  expect(await readdir(ws.site)).toEqual(before);
});

test.each(["", "docs/"])(
  "refuses a template that writes a leftover's name in its %p folder",
  async (parent) => {
    await using ws = await starterWorkspace("");
    const name = `${parent}.lando-create-${randomUUID()}`;
    await mkdir(join(ws.starter, "files", name));
    await writeFile(join(ws.starter, "files", name, "data.txt"), "data");
    for (const dryRun of [true, false])
      expect(await ws.run({ dryRun })).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "TemplatePolicyError", message: expect.stringContaining(`${name}/data.txt`) },
      });
    expect(await readdir(ws.base)).not.toContain("site");
  },
);

test("--add removes a killed create's leftovers from a folder that holds nothing else", async () => {
  await using ws = await starterWorkspace("");
  await ws.leaveStage();
  const added = await Effect.runPromise(
    ws.planAdd({ cwd: ws.site }).pipe(
      Effect.flatMap(({ apply }) => apply),
      Effect.result,
      Effect.scoped,
      Effect.provide(ws.layer),
    ),
  );
  expect(added).toMatchObject({ _tag: "Success" });
  expect((await readdir(ws.site)).sort()).toEqual(["a.txt", "docs", "private.txt"]);
});

test("a second create waits for a running one, then gets the ordinary refusal", async () => {
  await using ws = await starterWorkspace();
  const { enforce } = ws.privateFileAccess;
  const building = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  ws.privateFileAccess.enforce = async (path) => {
    if (path.endsWith("private.txt")) {
      building.resolve();
      await release.promise;
    }
    await enforce(path);
  };
  const running = ws.run();
  await building.promise;
  const second = ws.run();
  const early = await Promise.race([second.then(() => "settled"), Bun.sleep(300).then(() => "waiting")]);
  release.resolve();
  expect(await running).toMatchObject({ _tag: "Success" });
  expect(await second).toMatchObject(ordinaryRefusal(ws.site));
  expect(early).toBe("waiting");
  expect(await tree(ws.site)).toEqual(complete);
});

test("a file the user adds while the project is built is kept and named", async () => {
  await using ws = await starterWorkspace();
  const { enforce } = ws.privateFileAccess;
  const added = join(ws.site, "notes.txt");
  ws.privateFileAccess.enforce = async (path) => {
    if (path.endsWith("private.txt")) await writeFile(added, "mine");
    await enforce(path);
  };
  expect(await ws.run()).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateConflictError", path: added, message: expect.stringContaining(added) },
  });
  expect(await tree(ws.site)).toEqual({ "notes.txt": "mine" });
});

describe("a filesystem failure names the destination and what to do about it", () => {
  const unwritable = test.skipIf(process.platform === "win32" || process.getuid?.() === 0);
  const refusal = (path: string) => ({
    _tag: "Failure",
    failure: {
      _tag: "FileIoError",
      operation: "persist",
      reason: "permission-denied",
      path,
      message: `Failed to persist file at ${path}: Permission denied.`,
      remediation: expect.stringContaining("ownership and permissions"),
    },
  });

  unwritable("a parent folder nobody can write to", async () => {
    await using ws = await starterWorkspace();
    const parent = join(ws.base, "ro");
    await mkdir(parent, { mode: 0o555 });
    expect(await ws.run({ destination: join("ro", "site") })).toMatchObject(refusal(join(parent, "site")));
    expect(await readdir(parent)).toEqual([]);
  });

  unwritable("an empty destination nobody can write to", async () => {
    await using ws = await starterWorkspace();
    await mkdir(ws.site, { mode: 0o555 });
    expect(await ws.run()).toMatchObject(refusal(ws.site));
    expect(await readdir(ws.site)).toEqual([]);
  });

  test.each(["missing", "empty"])("a disk that fills up, with a %s destination", async (state) => {
    await using ws = await starterWorkspace();
    if (state === "empty") await mkdir(ws.site);
    const before = await readdir(ws.base);
    const { enforce } = ws.privateFileAccess;
    ws.privateFileAccess.enforce = async (path) => {
      if (path.endsWith("private.txt")) throw Object.assign(new Error(`ENOSPC: ${path}`), { code: "ENOSPC" });
      await enforce(path);
    };
    const path = join(ws.site, "private.txt");
    const failed = await ws.run();
    expect(failed).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "FileIoError",
        operation: "persist",
        reason: "no-space",
        path,
        message: `Failed to persist file at ${path}: The filesystem has no free space.`,
        remediation: expect.stringContaining("Free space"),
      },
    });
    expect(JSON.stringify(failed)).not.toContain(".lando-create-");
    expect(await readdir(ws.base)).toEqual(before);
    if (state === "empty") expect(await readdir(ws.site)).toEqual([]);
  });

  test("a destination replaced while files are written is still a conflict", async () => {
    await using ws = await starterWorkspace();
    const { enforce } = ws.privateFileAccess;
    ws.privateFileAccess.enforce = async (path) => {
      if (path.endsWith("private.txt")) {
        await rename(ws.site, `${ws.site}-moved`);
        await mkdir(ws.site);
      }
      await enforce(path);
    };
    expect(await ws.run()).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TemplateConflictError", path: ws.site },
    });
    expect(await readdir(ws.site)).toEqual([]);
  });
});

const interruptAdd = async (ws: Awaited<ReturnType<typeof starterWorkspace>>) => {
  await mkdir(ws.site);
  await writeFile(join(ws.site, "mine.txt"), "mine");
  const stopped = await Effect.runPromise(
    ws.planAdd({ cwd: ws.site }).pipe(
      Effect.flatMap(({ apply }) => ws.stopAfter(1, apply)),
      Effect.result,
      Effect.scoped,
      Effect.provide(ws.layer),
    ),
  );
  expect(stopped).toMatchObject({ _tag: "Failure", failure: { phase: "commit" } });
  expect(Object.keys(await tree(ws.site))).toEqual(["a.txt", "mine.txt"]);
};

test("a project that holds an interrupted --add is only an occupied folder", async () => {
  await using ws = await starterWorkspace();
  await interruptAdd(ws);
  const before = await tree(ws.site);
  for (const dryRun of [false, true])
    expect(await ws.run({ dryRun })).toMatchObject(ordinaryRefusal(ws.site));
  expect(await tree(ws.site)).toEqual(before);
});

test.each(["deleted", "emptied"])(
  "an interrupted --add in a %s project does not come back",
  async (state) => {
    await using ws = await starterWorkspace();
    await interruptAdd(ws);
    await rm(ws.site, { recursive: true });
    if (state === "emptied") await mkdir(ws.site);

    for (const name of ["a.txt.tmpl", "private.txt", join("docs", "c.txt")])
      await rm(join(ws.starter, "files", name));
    await writeFile(join(ws.starter, "files", "new.txt"), "new\n");
    expect(await ws.run()).toMatchObject({ _tag: "Success" });

    await rm(join(ws.starter, "files", "new.txt"));
    await writeFile(join(ws.starter, "files", "added.txt"), "added\n");
    const added = await Effect.runPromise(
      ws.planAdd({ cwd: ws.site }).pipe(
        Effect.flatMap(({ apply }) => apply),
        Effect.result,
        Effect.scoped,
        Effect.provide(ws.layer),
      ),
    );
    expect(added, JSON.stringify(added)).toMatchObject({ _tag: "Success" });
    expect(await tree(ws.site)).toEqual({ "new.txt": "new\n", "added.txt": "added\n" });
  },
);
