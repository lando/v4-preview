import { describe, expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { captureCheckpointTree } from "@lando/git/checkpoint";
import { BATCH_JOURNAL_KEY } from "@lando/managed-file/batch-journal";
import { managedStateDirForRoot } from "@lando/managed-file/publish";
import { sha256Hex } from "@lando/sdk/digest";
import { appIdentityKey } from "@lando/sdk/schema";
import { runCaptured } from "./fixtures/host-execution-process.ts";
import { runPrompt } from "./fixtures/opentui-prompt.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
const cli =
  suppliedBinary === undefined
    ? [process.execPath, resolve(import.meta.dir, "../../bin/lando.ts")]
    : [resolve(suppliedBinary)];

async function fixture(extraEnv: NodeJS.ProcessEnv = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-create-")));
  const starter = join(root, "starter");
  const files = join(starter, "files");
  await mkdir(files, { recursive: true });
  const destination = join(root, "site-news");
  const dataRoot = join(root, "data");
  const env = {
    ...process.env,
    LANDO_PROVIDER: "no-such-provider",
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
    LANDO_USER_DATA_ROOT: dataRoot,
    ...extraEnv,
  };
  const run = async (exit: number, command: string, template: string, ...args: string[]) => {
    const result = await runCaptured([...cli, command, template, ...args, "--format=json"], root, env);
    expect(result.exitCode, result.stdout + result.stderr).toBe(exit);
    return JSON.parse(result.stdout);
  };
  return {
    destination,
    dataRoot,
    root,
    env,
    file: (name: string, text: string) => writeFile(join(files, name), text),
    removeFile: (name: string) => rm(join(files, name)),
    manifest: (text: string) =>
      writeFile(
        join(starter, "template.yml"),
        `id: starter
title: Starter
description: Create a site
version: 1.0.0
${text}`,
      ),
    version: async () => {
      const result = await runCaptured([resolve(suppliedBinary ?? ""), "--version"], root, env);
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout.trim();
    },
    run: (exit: number, command: string, ...args: string[]) => run(exit, command, "./starter", ...args),
    runFor: run,
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

test("local and pinned Git create materialize the same common file plan", async () => {
  await using site = await fixture();
  const starter = join(site.root, "starter");
  await site.manifest("");
  await site.file("README.md.tmpl", "# {{ template.id }}\n");
  await writeFile(join(starter, "files", "icon.bin"), new Uint8Array([0, 255, 32]));
  const git = async (...args: string[]) => {
    const result = await runCaptured(["git", ...args], starter, {
      PATH: process.env.PATH,
      HOME: site.root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(site.root, "empty.gitconfig"),
    });
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  await git("init", "-q", "-b", "main");
  await git("add", ".");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Starter");
  const locator = Bun.pathToFileURL(starter).href;
  const pinned = `${locator}@${await git("rev-parse", "HEAD")}`;
  const planned = await site.run(0, "create", "local-out", "--yes", "--dry-run");
  const remotePlan = await site.runFor(0, "create", pinned, "git-out", "--yes", "--dry-run");
  const evidence = (result: { files: readonly { path: string; digest: string }[] }) =>
    result.files.map(({ path, digest }) => [path, digest]).sort();
  const expected = [
    ["README.md", sha256Hex("# starter\n")],
    ["icon.bin", sha256Hex(new Uint8Array([0, 255, 32]))],
  ];
  expect(evidence(planned.result)).toEqual(expected);
  expect(evidence(remotePlan.result)).toEqual(expected);
  for (const name of ["local-out", "git-out"]) {
    await expect(lstat(join(site.root, name))).rejects.toMatchObject({ code: "ENOENT" });
  }
  const denied = await site.runFor(1, "create", pinned, "git-out", "--no-interactive");
  expect(denied.error._tag).toBe("TemplateConsentRequiredError");
  await expect(lstat(join(site.root, "git-out"))).rejects.toMatchObject({ code: "ENOENT" });
  await site.run(0, "create", "local-out", "--yes");
  await site.runFor(0, "create", pinned, "git-out", "--yes");
  for (const name of ["README.md", "icon.bin"]) {
    expect(await readFile(join(site.root, "git-out", name))).toEqual(
      await readFile(join(site.root, "local-out", name)),
    );
  }
  await site.manifest("steps:\n  - run: unsupported\n");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-qam",
    "Unsupported",
  );
  const unsupported = `${locator}@${await git("rev-parse", "HEAD")}`;
  const replay = await site.runFor(0, "create", pinned, "old-pin-out", "--yes", "--dry-run");
  expect(evidence(replay.result)).toEqual(expected);
  await expect(lstat(join(site.root, "old-pin-out"))).rejects.toMatchObject({ code: "ENOENT" });
  const refused = await site.runFor(1, "create", unsupported, "unsafe-out", "--yes");
  expect(refused.error._tag).toBe("TemplateManifestError");
  await expect(lstat(join(site.root, "unsafe-out"))).rejects.toMatchObject({ code: "ENOENT" });
}, 120_000);

test.skipIf(process.platform === "win32")(
  "native create grants only the approved initial checkpoint and preserves unrelated entries",
  async () => {
    await using site = await fixture();
    await site.manifest("");
    await site.file("created.txt", "ordinary create output");
    await mkdir(site.destination);
    await mkdir(join(site.destination, "empty"));
    await chmod(join(site.destination, "empty"), 0o750);
    await writeFile(join(site.destination, "README.md"), "approved", { mode: 0o644 });
    await chmod(join(site.destination, "README.md"), 0o644);
    await mkdir(join(site.destination, "nonempty"));
    await writeFile(join(site.destination, "nonempty", "excluded.txt"), "unreviewed");
    const invoke = (...args: string[]) =>
      runCaptured([...cli, "create", ...args, "--format=json"], site.root, site.env);
    const result = await invoke(
      "./starter",
      "site-news",
      "--yes",
      "--checkpoint-for-export",
      "--approve-export-file",
      "README.md",
      "--approve-export-empty-directory",
      "empty",
    );
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(await readFile(join(site.destination, "created.txt"), "utf8")).toBe("ordinary create output");
    expect(await readFile(join(site.destination, "nonempty", "excluded.txt"), "utf8")).toBe("unreviewed");
    const inspected = await invoke("--inspect-checkpoint", "site-news");
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    expect(JSON.parse(inspected.stdout).result).toMatchObject({
      phase: "export-completed",
      exportScope: { status: "authorized", allowed: 2 },
      emptyDirectories: ["empty"],
      entries: [
        { path: "README.md", kind: "file", mode: 0o644 },
        { path: "empty", kind: "directory", mode: 0o750 },
      ],
    });
    const doctor = await runCaptured(
      [...cli, "doctor", "--section", "template-runs", "--format=json"],
      site.root,
      site.env,
    );
    expect(doctor.exitCode, doctor.stdout + doctor.stderr).toBe(0);
    expect(doctor.stdout).toContain('"exportEligibility":"approved"');
    expect(doctor.stdout).toContain('"exportWriter":"unavailable"');
    expect(doctor.stdout).not.toContain("--export-checkpoint");
    const ordinary = await invoke("./starter", "site-news", "--yes", "--dry-run");
    expect(JSON.parse(ordinary.stdout).error._tag).toBe("TemplateTargetError");
    const unnamed = await invoke(
      "./starter",
      "--yes",
      "--checkpoint-for-export",
      "--approve-export-file",
      "README.md",
    );
    expect(unnamed.exitCode, unnamed.stdout + unnamed.stderr).toBe(1);
    expect(JSON.parse(unnamed.stdout).error).toMatchObject({
      _tag: "InvalidCliInvocationError",
      message: "Export checkpoint approval requires an existing destination.",
    });

    const other = join(site.root, "other");
    await mkdir(join(other, "nested"), { recursive: true });
    await writeFile(join(other, "nested", "protected.txt"), "unreviewed");
    const rejected = await invoke(
      "./starter",
      "other",
      "--yes",
      "--checkpoint-for-export",
      "--approve-export-empty-directory",
      "nested",
    );
    expect(rejected.exitCode).toBe(1);
    expect(await readdir(other)).toEqual(["nested"]);
    expect((await invoke("--inspect-checkpoint", "other")).exitCode).toBe(1);

    const noReader = join(site.root, "no-reader");
    const ownerOnly = join(noReader, "private");
    await mkdir(ownerOnly, { recursive: true });
    await chmod(ownerOnly, 0o700);
    const unsupportedMode = await invoke(
      "./starter",
      "no-reader",
      "--yes",
      "--checkpoint-for-export",
      "--approve-export-empty-directory",
      "private",
    );
    expect(unsupportedMode.exitCode).toBe(1);
    expect(await readdir(noReader)).toEqual(["private"]);
    expect((await invoke("--inspect-checkpoint", "no-reader")).exitCode).toBe(1);

    const renderedRoot = join(site.root, "rendered");
    await mkdir(renderedRoot);
    await writeFile(join(renderedRoot, "README.md"), "approved", { mode: 0o644 });
    await chmod(join(renderedRoot, "README.md"), 0o644);
    await site.removeFile("created.txt");
    await site.file("created.txt.tmpl", "{{ destination.name }}");
    const rendered = await invoke(
      "./starter",
      "rendered",
      "--yes",
      "--checkpoint-for-export",
      "--approve-export-file",
      "README.md",
    );
    expect(rendered.exitCode, rendered.stdout + rendered.stderr).toBe(1);
    expect(JSON.parse(rendered.stdout).error.message).toContain("publicly readable static root files");
    expect(await readdir(renderedRoot)).toEqual(["README.md"]);
    expect(
      await Bun.file(
        join(site.dataRoot, "template-runs", appIdentityKey("owner", renderedRoot), "journal.json"),
      ).exists(),
    ).toBe(false);
    await site.removeFile("created.txt.tmpl");
    await site.file("created.txt", "private synthetic asset");
    await site.manifest('rules:\n  - match: created.txt\n    mode: "0600"\n');
    const privateMode = await invoke(
      "./starter",
      "rendered",
      "--yes",
      "--checkpoint-for-export",
      "--approve-export-file",
      "README.md",
    );
    expect(privateMode.exitCode).toBe(1);
    expect(JSON.parse(privateMode.stdout).error.message).toContain("publicly readable static root files");
    expect(await readdir(renderedRoot)).toEqual(["README.md"]);
    expect((await invoke("--inspect-checkpoint", "rendered")).exitCode).toBe(1);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "native capture grants only explicitly approved ordinary files",
  async () => {
    await using site = await fixture();
    const readme = join(site.destination, "README.md");
    const protectedPath = join(site.destination, "LICENSE");
    const ignoredPath = join(site.destination, "CHANGELOG.md");
    const gitConfig = join(site.destination, ".git", "config");
    await mkdir(join(site.destination, ".git"), { recursive: true });
    await writeFile(gitConfig, "inert project metadata");
    await writeFile(readme, "inert approved contents", { mode: 0o644 });
    await chmod(readme, 0o644);
    await writeFile(protectedPath, "inert protected contents", { mode: 0o600 });
    await writeFile(ignoredPath, "inert ignored contents", { mode: 0o644 });
    await chmod(ignoredPath, 0o644);
    await writeFile(join(site.destination, ".gitignore"), "CHANGELOG.md\n");
    const run = (...args: string[]) =>
      runCaptured([...cli, "create", ...args, "--format=json"], site.root, site.env);
    const capture = (...files: string[]) =>
      run(
        "site-news",
        "--capture-export-checkpoint",
        ...files.flatMap((file) => ["--approve-export-file", file]),
      );
    const journal = join(
      site.dataRoot,
      "template-runs",
      appIdentityKey("owner", site.destination),
      "journal.json",
    );
    const noApproval = await capture();
    expect(noApproval.exitCode, noApproval.stdout + noApproval.stderr).toBe(2);
    expect(await Bun.file(journal).exists()).toBe(false);

    const result = await capture("README.md");
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).result).toMatchObject({
      phase: "captured",
      entries: [{ kind: "file", path: "README.md", mode: 0o644 }],
      emptyDirectories: [],
      exportScope: { status: "authorized", allowed: 1, excluded: 3, protected: 0 },
    });
    expect(result.stdout).not.toContain("inert");
    expect(result.stdout).not.toContain("LICENSE");
    expect(result.stdout).not.toContain("CHANGELOG");
    const retained = await readFile(journal, "utf8");
    const initial = JSON.parse(retained).data.initial;
    await site.manifest("");
    await site.file("index.txt", "inert template text");
    const preview = await run("./starter", "site-news", "--dry-run", "--yes");
    expect(preview.exitCode, preview.stdout + preview.stderr).toBe(1);
    expect(JSON.parse(preview.stdout).error).toMatchObject({ _tag: "TemplateTargetError" });
    expect(initial.exportScope.approvedFiles).toEqual(["README.md"]);
    expect(retained).not.toContain("inert");
    const inspected = await run("site-news", "--inspect-checkpoint");
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    expect(JSON.parse(inspected.stdout).result).toEqual(JSON.parse(result.stdout).result);
    const unconfigured = await run("site-news", "--export-checkpoint", "review-copy");
    expect(unconfigured.exitCode, unconfigured.stdout + unconfigured.stderr).toBe(1);
    expect(JSON.parse(unconfigured.stdout).error).toMatchObject({
      _tag: "TemplateRunStateError",
      message: "A managed checkpoint export writer is unavailable.",
    });
    const arbitraryPath = await run("site-news", "--export-checkpoint", "./review-copy");
    expect(arbitraryPath.exitCode).toBe(1);
    expect(JSON.parse(arbitraryPath.stdout).error).toMatchObject({
      _tag: "TemplateRunStateError",
      message: "Choose a managed export folder name.",
    });
    await expect(lstat(join(site.root, "review-copy"))).rejects.toMatchObject({ code: "ENOENT" });
    const second = await capture("README.md");
    expect(second.exitCode).toBe(1);
    expect(await readFile(journal, "utf8")).toBe(retained);
    expect(await readFile(gitConfig, "utf8")).toBe("inert project metadata");
    expect(await readFile(readme, "utf8")).toBe("inert approved contents");
    expect(await readFile(protectedPath, "utf8")).toBe("inert protected contents");
    expect(await readFile(ignoredPath, "utf8")).toBe("inert ignored contents");

    for (const [rootName, file, mode, ignored] of [
      ["protected", "LICENSE", 0o600, false],
      ["ignored", "CHANGELOG.md", 0o644, true],
      ["unclassified", ".env", 0o644, false],
    ] as const) {
      const root = join(site.root, rootName);
      await mkdir(root);
      const path = join(root, file);
      await writeFile(path, "inert withheld contents", { mode });
      await chmod(path, mode);
      if (ignored) await writeFile(join(root, ".gitignore"), `${file}\n`);
      const denied = await run(rootName, "--capture-export-checkpoint", "--approve-export-file", file);
      expect(denied.exitCode, denied.stdout + denied.stderr).toBe(1);
      expect(denied.stdout).not.toContain("inert withheld contents");
      expect(await readFile(path, "utf8")).toBe("inert withheld contents");
      expect(
        await Bun.file(
          join(site.dataRoot, "template-runs", appIdentityKey("owner", root), "journal.json"),
        ).exists(),
      ).toBe(false);
    }
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "create verifies a retained checkpoint without exporting or changing the original run",
  async () => {
    await using site = await fixture();
    await mkdir(join(site.destination, ".git"), { recursive: true });
    await mkdir(join(site.destination, "empty"));
    await chmod(join(site.destination, "empty"), 0o750);
    const gitFile = join(site.destination, ".git", "config");
    const file = join(site.destination, "README");
    await writeFile(file, "captured synthetic text");
    await chmod(file, 0o640);
    await writeFile(gitFile, "untouched synthetic project metadata");
    const excluded = join(site.destination, "not-for-export.txt");
    const ignored = join(site.destination, ".gitignore");
    await writeFile(ignored, "not-for-export.txt\n");
    await chmod(ignored, 0o644);
    await writeFile(excluded, "synthetic excluded text");

    const runRoot = join(site.dataRoot, "template-runs", appIdentityKey("owner", site.destination));
    const gitdir = join(runRoot, "snapshot.git");
    await mkdir(gitdir, { recursive: true, mode: 0o700 });
    const { checkpoint } = await captureCheckpointTree({ root: site.destination, gitdir, managedPaths: [] });
    const journal = join(runRoot, "journal.json");
    const journalFrame = {
      version: 1,
      data: {
        runId: crypto.randomUUID(),
        revision: 1,
        destination: site.destination,
        inputs: {
          templateDigest: "1".repeat(64),
          planDigest: "2".repeat(64),
          answerDigest: "3".repeat(64),
          mode: "new",
        },
        steps: [{ id: "files" }],
        state: { phase: "running", checkpoint, keepFailed: false },
        initial: checkpoint,
        completed: [],
        ownedResources: [],
        notRestored: [],
      },
    };
    const journalBytes = JSON.stringify(journalFrame);
    await writeFile(journal, journalBytes, { mode: 0o600 });
    const stage = join(runRoot, "file-stage");
    await mkdir(stage, { mode: 0o700 });
    const evidence = join(stage, "0");
    await writeFile(evidence, "retained staging evidence");
    await writeFile(file, "subsequent user edit");

    const inspect = async () =>
      runCaptured(
        [...cli, "create", "--inspect-checkpoint", "site-news", "--format=json"],
        site.root,
        site.env,
      );
    const verified = await inspect();
    expect(verified.exitCode, verified.stderr + verified.stdout).toBe(0);
    expect(JSON.parse(verified.stdout).result).toEqual({
      inspection: "verified",
      destination: site.destination,
      phase: "running",
      entries: [
        { kind: "file", path: ".gitignore", mode: 0o644 },
        { kind: "file", path: "README", mode: 0o640 },
        { kind: "directory", path: "empty", mode: 0o750 },
      ],
      emptyDirectories: ["empty"],
      exportScope: { status: "inspection-only", allowed: 0, excluded: 1, protected: 3 },
    });
    expect(verified.stdout).not.toContain("captured synthetic text");
    expect(verified.stdout).not.toContain("not-for-export.txt");
    expect(verified.stdout).not.toContain("synthetic excluded text");

    const { exportScope: _scope, ...olderCheckpoint } = checkpoint;
    const olderJournal = JSON.stringify({
      ...journalFrame,
      data: {
        ...journalFrame.data,
        initial: olderCheckpoint,
        state: { ...journalFrame.data.state, checkpoint: olderCheckpoint },
      },
    });
    await writeFile(journal, olderJournal);
    const legacy = await inspect();
    expect(legacy.exitCode, legacy.stderr + legacy.stdout).toBe(0);
    expect(JSON.parse(legacy.stdout).result.exportScope).toEqual({ status: "unrecorded" });
    const ineligible = await runCaptured(
      [...cli, "create", "site-news", "--export-checkpoint", "review-copy", "--format=json"],
      site.root,
      site.env,
    );
    expect(ineligible.exitCode, ineligible.stdout + ineligible.stderr).toBe(1);
    expect(JSON.parse(ineligible.stdout).error).toMatchObject({
      _tag: "TemplateRunStateError",
      message: "This destination has no export-authorized checkpoint.",
    });
    const upgrade = await runCaptured(
      [
        ...cli,
        "create",
        "site-news",
        "--capture-export-checkpoint",
        "--approve-export-file",
        "README",
        "--format=json",
      ],
      site.root,
      site.env,
    );
    expect(upgrade.exitCode, upgrade.stdout + upgrade.stderr).toBe(1);
    expect(await readFile(journal, "utf8")).toBe(olderJournal);
    await writeFile(journal, journalBytes);

    // Corrupt only an inert retained object in this disposable fixture.
    const object = join(gitdir, "objects", checkpoint.ref.slice(0, 2), checkpoint.ref.slice(2));
    await writeFile(object, "invalid synthetic object");
    const rejected = await inspect();
    expect(rejected.exitCode, rejected.stderr + rejected.stdout).toBe(1);
    expect(JSON.parse(rejected.stdout).error).toMatchObject({ _tag: "TemplateRunStateError" });
    expect(await readFile(journal, "utf8")).toBe(journalBytes);
    expect(await readFile(evidence, "utf8")).toBe("retained staging evidence");
    expect(await readFile(file, "utf8")).toBe("subsequent user edit");
    expect(await readFile(gitFile, "utf8")).toBe("untouched synthetic project metadata");
    expect(await readFile(excluded, "utf8")).toBe("synthetic excluded text");
    expect((await readdir(site.root)).filter((name) => name.startsWith("site-"))).toEqual(["site-news"]);
  },
  60_000,
);

test("reports an unusable source cache as a public template source failure", async () => {
  const blocker = join(await realpath(await mkdtemp(join(tmpdir(), "lando-create-cache-"))), "cache");
  await writeFile(blocker, "not a directory");
  try {
    await using site = await fixture({ LANDO_USER_CACHE_ROOT: blocker });
    const refused = await site.runFor(
      1,
      "create",
      `https://example.invalid/starter.git@${"1".repeat(40)}`,
      "out",
    );
    expect(refused.error).toMatchObject({ _tag: "TemplateSourceError", kind: "cache" });
    await expect(lstat(join(site.root, "out"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(join(blocker, ".."), { recursive: true, force: true });
  }
});

test("create and doctor preserve a held private publication and its destination", async () => {
  await using site = await fixture();
  await site.manifest("");
  await site.file("README", "template bytes");
  await mkdir(site.destination);
  const target = join(site.destination, "README");
  await writeFile(target, "independent user bytes");
  const before = await lstat(target, { bigint: true });
  const runRoot = join(site.dataRoot, "template-runs", appIdentityKey("owner", site.destination));
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  const staged = join(runRoot, "file-stage", "0");
  await mkdir(join(runRoot, "file-stage"), { mode: 0o700 });
  await writeFile(staged, "independent staging bytes", { mode: 0o600 });
  const journal = join(runRoot, "journal.json");
  const checkpoint = { ref: "empty", modes: {}, emptyDirectories: [] };
  const identity = { device: "1", inode: "2", birth: "3" };
  const data = JSON.stringify({
    version: 1,
    data: {
      runId: crypto.randomUUID(),
      revision: 4,
      destination: site.destination,
      inputs: {
        templateDigest: "1".repeat(64),
        planDigest: "2".repeat(64),
        answerDigest: "3".repeat(64),
        mode: "new",
      },
      steps: [{ id: "files" }],
      state: { phase: "running", checkpoint, keepFailed: false },
      initial: checkpoint,
      completed: [],
      ownedResources: [],
      notRestored: [],
      publication: {
        parent: identity,
        root: { ...identity, inode: "4" },
        staging: { ...identity, inode: "5" },
        snapshot: { root: { ...identity, inode: "6" }, entries: [] },
        files: [{ path: "README", identity: { ...identity, inode: "7" } }],
      },
    },
  });
  await writeFile(journal, data, { mode: 0o600 });

  const create = await site.run(1, "create", "site-news", "--no-interactive");
  expect(create.error).toMatchObject({
    _tag: "TemplateRunStateError",
    message: "This template publication is held for safety. No files were restored.",
  });
  const doctor = await runCaptured(
    [...cli, "doctor", "--section", "template-runs", "--format=json"],
    site.root,
    site.env,
  );
  expect(doctor.exitCode, doctor.stderr).toBe(0);
  expect(JSON.parse(doctor.stdout).result.checks).toContainEqual(
    expect.objectContaining({
      name: "template-run-publication-held",
      context: expect.objectContaining({
        phase: "running",
        completedSteps: "0",
        totalSteps: "1",
        initialCheckpoint: "recorded",
      }),
      solutions: expect.arrayContaining([
        expect.objectContaining({
          kind: "manual",
          description:
            "Doctor reads the checkpoint record in the journal. Use lando create --inspect-checkpoint <destination> to verify the saved initial checkpoint.",
        }),
      ]),
    }),
  );
  const inspection = await site.runFor(1, "create", "site-news", "--inspect-checkpoint");
  expect(inspection.error).toMatchObject({ _tag: "TemplateRunStateError" });
  expect(doctor.stdout).not.toContain("exportEligibility");
  expect(doctor.stdout).not.toContain("exportWriter");
  expect(doctor.stdout).not.toContain("Rerun the original");
  expect(doctor.stdout).not.toContain("3".repeat(64));

  const after = await lstat(target, { bigint: true });
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeNs).toBe(before.mtimeNs);
  expect(await readFile(target, "utf8")).toBe("independent user bytes");
  expect(await readFile(staged, "utf8")).toBe("independent staging bytes");
  expect(await readFile(journal, "utf8")).toBe(data);

  // A held publication cannot carry an approved export scope.
  const hybrid = JSON.parse(data);
  hybrid.data.initial = {
    ref: "empty",
    modes: { "README.md": 0o644 },
    emptyDirectories: [],
    exportScope: { allowed: 1, excluded: 0, protected: 0, approvedFiles: ["README.md"] },
  };
  const hybridBytes = JSON.stringify(hybrid);
  await writeFile(journal, hybridBytes);
  const invalid = await runCaptured(
    [...cli, "doctor", "--section", "template-runs", "--format=json"],
    site.root,
    site.env,
  );
  expect(invalid.exitCode, invalid.stderr).toBe(0);
  expect(JSON.parse(invalid.stdout).result.checks).toContainEqual(
    expect.objectContaining({ name: "template-run-journal", status: "warn" }),
  );
  expect(invalid.stdout).not.toContain("exportEligibility");
  expect(invalid.stdout).not.toContain("exportWriter");
  expect(await readFile(journal, "utf8")).toBe(hybridBytes);
}, 60_000);

test("explicit local create reports a pending file update and preserves the interrupted publication", async () => {
  await using site = await fixture();
  await site.manifest(`questions:
  - name: title
    message: Enter a title
    type: text
`);
  await site.file("first.txt", "first.txt");
  await site.file("second.txt", "second.txt");
  await mkdir(join(site.root, "other", "files"), { recursive: true });
  await writeFile(
    join(site.root, "other", "template.yml"),
    "id: other\ntitle: Other\ndescription: A different template\nversion: 1.0.0\n",
  );
  await writeFile(join(site.root, "other", "files", "other.txt"), "different template");

  const interrupt = async (destination: string, stopAt: "prepared" | "after-mutation") => {
    const child = await runCaptured(
      [
        process.execPath,
        resolve(import.meta.dir, "../templates/fixtures/interrupted-files.ts"),
        site.root,
        destination,
        stopAt,
      ],
      site.root,
      site.env,
    );
    expect(child.exitCode, child.stderr).toBe(73);
  };
  await interrupt(site.destination, "after-mutation");
  expect(await readdir(site.destination)).toEqual(["first.txt"]);
  expect(await readFile(join(site.destination, "first.txt"), "utf8")).toBe("first.txt");

  const state = managedStateDirForRoot(site.destination, site.dataRoot);
  const snapshot = async (root: string) =>
    Promise.all(
      ["", ...(await readdir(root, { recursive: true })).sort()].map(async (path) => {
        const absolute = join(root, path);
        const info = await lstat(absolute, { bigint: true });
        const { mode, dev, ino, size, mtimeNs } = info;
        return {
          path,
          mode,
          dev,
          ino,
          size,
          mtimeNs,
          bytes: info.isFile() ? await readFile(absolute) : undefined,
        };
      }),
    );
  const files = await snapshot(site.destination);
  const privateState = await snapshot(state);
  expect(await Bun.file(join(state, BATCH_JOURNAL_KEY)).json()).toMatchObject({
    data: { root: site.destination, state: "committing" },
  });

  const pending = {
    _tag: "TemplateConflictError",
    path: site.destination,
    message: "Lando recorded a pending file update for this path. The update may have written files.",
    remediation:
      "Leave the destination and Lando's private state in place. To continue now, choose another empty directory.",
  };
  for (const [reference, ...flags] of [
    ["./starter"],
    ["./starter", "--dry-run"],
    ["./other", "--dry-run"],
  ] as const) {
    const result = await site.runFor(1, "create", reference, "site-news", "--no-interactive", ...flags);
    expect(result.error).toEqual(pending);
    expect(await snapshot(site.destination)).toEqual(files);
    expect(await snapshot(state)).toEqual(privateState);
  }

  const refused = (destination: string) => ({
    _tag: "TemplateTargetError",
    destination,
    message: "The template destination must be a missing or empty directory, without symlinks.",
    remediation: "Choose a new writable project directory and retry.",
  });
  const described = await site.run(0, "create", "site-news", "--describe");
  expect(described.result).toMatchObject({ template: { id: "starter", title: "Starter" } });
  const validated = await site.run(1, "templates:validate", "site-news", "--no-interactive");
  expect(validated.error).toEqual(pending);
  const add = await site.run(1, "create", "site-news", "--add", "--no-interactive");
  expect(add.error).toMatchObject({ _tag: "TemplateTargetError" });
  expect(await snapshot(site.destination)).toEqual(files);
  expect(await snapshot(state)).toEqual(privateState);

  const moved = join(site.root, "previous-site");
  await rename(site.destination, moved);
  await mkdir(site.destination);
  await writeFile(join(site.destination, "unrelated.txt"), "independent replacement");
  const replacement = await snapshot(site.destination);
  const atOldPath = await site.runFor(1, "create", "./other", "site-news", "--no-interactive");
  expect(atOldPath.error).toEqual(pending);
  expect(await snapshot(site.destination)).toEqual(replacement);
  expect(await snapshot(moved)).toEqual(files);
  expect(await snapshot(state)).toEqual(privateState);

  const staged = join(site.root, "staging-only");
  await interrupt(staged, "prepared");
  expect(await readdir(staged)).toEqual([]);
  const stagingState = managedStateDirForRoot(staged, site.dataRoot);
  expect(await Bun.file(join(stagingState, BATCH_JOURNAL_KEY)).json()).toMatchObject({
    data: { root: staged, state: "staging" },
  });
  // An unrelated occupant refuses the destination even though the transaction only staged files.
  await writeFile(join(staged, "unrelated.txt"), "keep staged destination occupied");
  const stagedFiles = await snapshot(staged);
  const stagedPrivateState = await snapshot(stagingState);
  const stagedResult = await site.run(1, "create", "staging-only", "--dry-run", "--no-interactive");
  expect(stagedResult.error).toMatchObject(refused(staged));
  expect(await snapshot(staged)).toEqual(stagedFiles);
  expect(await snapshot(stagingState)).toEqual(stagedPrivateState);

  const occupied = join(site.root, "ordinary-conflict");
  await mkdir(occupied);
  await writeFile(join(occupied, "keep.txt"), "keep me");
  const before = await snapshot(occupied);
  const result = await site.run(1, "create", "ordinary-conflict", "--no-interactive");
  expect(result.error).toMatchObject(refused(occupied));
  expect(await snapshot(occupied)).toEqual(before);
  const occupiedState = managedStateDirForRoot(occupied, site.dataRoot);
  await expect(lstat(occupiedState)).rejects.toMatchObject({ code: "ENOENT" });

  await mkdir(occupiedState, { mode: 0o700, recursive: true });
  await writeFile(join(occupiedState, BATCH_JOURNAL_KEY), "synthetic broken private journal", {
    mode: 0o600,
  });
  const unreadable = await snapshot(occupiedState);
  const repeated = await site.run(1, "create", "ordinary-conflict", "--no-interactive");
  expect(repeated.error).toEqual(result.error);
  expect(await snapshot(occupied)).toEqual(before);
  expect(await snapshot(occupiedState)).toEqual(unreadable);
}, 60_000);

describe.skipIf(suppliedBinary === undefined)("local template creation in the compiled CLI", () => {
  test("does not read caller files as project context for a missing destination", async () => {
    await using site = await fixture();
    await site.manifest("");
    await writeFile(join(site.root, "input.txt"), "caller");
    await writeFile(join(site.root, "starter", "input.txt"), "template");
    await site.file(
      "README.md.tmpl",
      '{{ if fs.exists("input.txt") }}{{ text(load("input.txt")) }}{{ else }}' +
        '{{ default(project.landofile.name, "new") }}:{{ length(glob("**/*.txt")) }}{{ end }}\n',
    );
    const preview = await site.run(0, "create", "site-news", "--dry-run", "--yes");
    const validation = await site.run(0, "templates:validate", "site-news", "--yes");
    expect(validation.result).toEqual(preview.result);
    expect(preview.result.files).toEqual([
      expect.objectContaining({ path: "README.md", action: "render", digest: sha256Hex("new:0\n") }),
    ]);
    await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await site.run(0, "create", "site-news", "--yes");
    expect(applied.result.files).toEqual(preview.result.files);
    expect(await readFile(join(site.destination, "README.md"), "utf8")).toBe("new:0\n");
  }, 60_000);

  test("rejects conflicting preview modes before resolving any template source", async () => {
    await using site = await fixture();
    for (const template of ["./missing-starter", "drupal-module", "https://example.invalid/starter.git"]) {
      const result = await site.runFor(2, "create", template, "site-news", "--describe", "--dry-run");
      expect(result.error).toMatchObject({
        _tag: "CommandInputValidationError",
        field: "dry-run",
        reason: "conflict",
        message: "Choose either --describe or --dry-run.",
      });
    }
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("applies the last explicit source-path mode when a later rule renders the file", async () => {
    await using site = await fixture();
    await site.manifest(`rules:
  - match: bin/check.tmpl
    mode: "0640"
  - match: bin/check.tmpl
    mode: "0755"
  - match: bin/check.tmpl
    render: lando
`);
    const source = join(site.root, "starter", "files", "bin", "check.tmpl");
    await mkdir(join(site.root, "starter", "files", "bin"));
    await writeFile(source, "fixture for {{ template.id }}\n");
    if (process.platform !== "win32") await chmod(source, 0o644);
    await site.file("README.md", "fixture readme\n");

    const preview = await site.run(0, "create", "site-news", "--yes", "--dry-run");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await site.run(0, "create", "site-news", "--yes");
    expect(applied.result.files).toEqual(preview.result.files);
    const check = join(site.destination, "bin", "check");
    const readme = join(site.destination, "README.md");
    expect(await readFile(check)).toEqual(Buffer.from("fixture for starter\n"));
    expect(await readFile(readme)).toEqual(Buffer.from("fixture readme\n"));
    if (process.platform !== "win32") {
      expect((await stat(source)).mode & 0o7777).toBe(0o644);
      expect((await stat(check)).mode & 0o7777).toBe(0o755);
      expect((await stat(readme)).mode & 0o7777).toBe(0o644);
    }
  }, 60_000);

  test("preserves the source rule mode through additive merges into a planned file", async () => {
    await using site = await fixture();
    await site.manifest(`rules:
  - match: settings.json.tmpl
    mode: "0400"
merges:
  - path: settings.json
    format: json
    set:
      enabled: true
  - path: settings.json
    format: json
    set:
      count: 2
`);
    await site.file("settings.json.tmpl", '{"name":"{{ template.id }}"}\n');
    const preview = await site.run(0, "create", "site-news", "--yes", "--dry-run");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await site.run(0, "create", "site-news", "--yes");
    expect(applied.result.files).toEqual(preview.result.files);
    const target = join(site.destination, "settings.json");
    expect(await readFile(target, "utf8")).toBe(
      '{\n  "name": "starter",\n  "enabled": true,\n  "count": 2\n}\n',
    );
    if (process.platform !== "win32") expect((await stat(target)).mode & 0o7777).toBe(0o400);
  }, 60_000);

  test("rejects a secret declaration alongside a file mode and merge", async () => {
    await using site = await fixture();
    await site.file("settings.json", "{}\n");
    await site.manifest(`rules:
  - match: settings.json
    mode: "0755"
    secret: true
merges:
  - path: settings.json
    format: json
    set:
      enabled: true
`);
    const result = await site.run(1, "create", "site-news", "--yes");
    expect(result.error).toMatchObject({ _tag: "TemplateManifestError" });
    expect(result.error.message).toContain("rules[0].secret");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  test.each(['"0788"', '"755"', "0755", '"1755"', '"2755"', '"4755"', '"0000"', '"0044"', '"0200"'])(
    "rejects file rule mode %s before creating the destination",
    async (mode) => {
      await using site = await fixture();
      await site.file("README.md", "fixture readme\n");
      await site.manifest(`rules:
  - match: README.md
  - match: README.md
    mode: ${mode}
`);
      const result = await site.run(1, "create", "site-news", "--yes");
      expect(result.error).toMatchObject({ _tag: "TemplateManifestError" });
      expect(result.error.message).toContain("rules[1].mode");
      expect(result.error.message).toContain('"0755"');
      expect(result.error.message).toContain("verify the file after an interruption");
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    },
    60_000,
  );

  test("appends local files and messages to a bundled parent", async () => {
    await using site = await fixture();
    await site.manifest(`extends: drupal-module
steps:
  - files: {}
  - message: 'Created {{ answers.project }}'
`);
    await site.file("README.md.tmpl", "# {{ answers.project }}\n");
    const described = await site.run(0, "templates:describe");
    expect(described.result).toMatchObject({ extends: { id: "drupal-module", source: "bundled" } });
    const bundledText = await runCaptured([...cli, "templates:describe", "./starter"], site.root, site.env);
    expect(bundledText.exitCode, bundledText.stderr).toBe(0);
    expect(bundledText.stdout).toContain("Extends bundled template: drupal-module");
    expect(described.result.questions).toEqual([
      expect.objectContaining({ name: "project", flag: "project" }),
    ]);
    const preview = await site.run(0, "create", "site-news", "--project=site_news", "--yes", "--dry-run");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const defaults = await site.run(0, "create", "site-news", "--yes", "--dry-run");
    expect(defaults.result.answers).toEqual({ project: "site_news" });
    expect(defaults.result.files).toEqual(preview.result.files);
    const applied = await site.run(0, "create", "site-news", "--project=site_news", "--yes");
    expect(applied.result.files).toEqual(preview.result.files);
    expect(applied.result.files.map(({ path }: { path: string }) => path)).toEqual([
      "site_news.info.yml",
      "README.md",
    ]);
    expect(applied.result.messages).toEqual(["Created site_news"]);
    const standalone = await site.runFor(0, "create", "drupal-module", "plain/site-news", "--yes");
    expect(applied.result.files[0]).toEqual(standalone.result.files[0]);
    expect(await readFile(join(site.destination, "site_news.info.yml"))).toEqual(
      await readFile(join(standalone.result.destination, "site_news.info.yml")),
    );
    expect(await readFile(join(site.destination, "README.md"), "utf8")).toBe("# site_news\n");
  }, 60_000);

  test("places local files around a named bundled step without changing asset owners", async () => {
    await using site = await fixture();
    await site.manifest(`extends: hugo
steps:
  - id: local-files
    files: {}
    before: site-files
  - id: first-message
    message: Preparing local additions.
    before: site-files
  - id: local-message
    message: Local additions are ready.
    after: site-files
  - id: last-message
    message: Continuing with Hugo.
    after: site-files
`);
    await site.file("local.txt.tmpl", "Local {{ destination.name }}\n");
    const described = await site.run(0, "templates:describe");
    expect(described.result.steps.slice(0, 5)).toEqual([
      { id: "local-files", files: { directory: "files" } },
      { id: "first-message", message: "Preparing local additions." },
      { id: "site-files", files: { directory: "files" } },
      { id: "local-message", message: "Local additions are ready." },
      { id: "last-message", message: "Continuing with Hugo." },
    ]);
    const preview = await site.run(0, "create", "site-news", "--yes", "--dry-run");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await site.run(0, "create", "site-news", "--yes");
    const order = (result: { steps: readonly { id: string; kind: string }[] }) =>
      result.steps.map(({ id, kind }) => [id, kind]);
    expect(order(applied.result)).toEqual([
      ["local-files", "files"],
      ["first-message", "message"],
      ["site-files", "files"],
      ["local-message", "message"],
      ["last-message", "message"],
      ["6", "message"],
      ["7", "message"],
    ]);
    expect(order(preview.result)).toEqual(order(applied.result));
    expect(applied.result.files).toEqual(preview.result.files);
    expect(applied.result.files[0]).toMatchObject({ path: "local.txt", action: "render" });
    expect(applied.result.messages.slice(0, 3)).toEqual([
      "Preparing local additions.",
      "Local additions are ready.",
      "Continuing with Hugo.",
    ]);
    expect(await readFile(join(site.destination, "local.txt"), "utf8")).toBe("Local site-news\n");
    const standalone = await site.runFor(0, "create", "hugo", "plain/site-news", "--yes");
    for (const { path } of standalone.result.files as { path: string }[]) {
      expect(await readFile(join(site.destination, path))).toEqual(
        await readFile(join(standalone.result.destination, path)),
      );
    }
  }, 60_000);

  test.each([
    ["before: site-files\n    after: site-files", "not both"],
    ["before: missing", 'Available parent anchors: "site-files".'],
    ["after: '2'", "explicitly named parent step"],
    ["before: site-files\n    id: site-files", "cannot anchor to itself"],
    ["before: site-files\n    id: '3'", "must be unique"],
  ])(
    "rejects local placement %j without creating the destination",
    async (placement, message) => {
      await using site = await fixture();
      await site.manifest(`extends: hugo\nsteps:\n  - files: {}\n    ${placement}`);
      await site.file("README.md", "local only");
      const result = await site.run(1, "create", "site-news", "--yes");
      expect(result.error).toMatchObject({ _tag: "TemplateManifestError" });
      expect(result.error.message).toContain(message);
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    },
    60_000,
  );

  test("keeps placement attached to a relocated parent step and refuses a cycle", async () => {
    await using site = await fixture();
    const parent = join(site.root, "starter", "parent");
    await mkdir(parent);
    await writeFile(
      join(parent, "template.yml"),
      `id: parent
title: Parent
description: Named steps for placement
version: 1.0.0
steps:
  - id: first
    message: First
  - id: middle
    message: Middle
  - id: last
    message: Last
`,
    );
    const child = `extends: ./parent
steps:
  - id: first
    message: Relocated first
    after: last
  - id: follower
    message: Follow first
    after: first
`;
    await site.manifest(child);
    const args = ["create", "site-news", "--yes", "--dry-run"] as const;
    const preview = await site.run(0, ...args);
    expect(preview.result.steps.map(({ id }: { id: string }) => id)).toEqual([
      "middle",
      "last",
      "first",
      "follower",
      "5",
    ]);
    await site.manifest(`${child}  - id: last
    message: Relocated last
    after: first
`);
    const refused = await site.run(1, ...args);
    expect(refused.error).toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("cycle"),
    });
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("refuses a standalone local placement without writing", async () => {
    await using site = await fixture();
    await site.manifest("steps:\n  - files: {}\n    before: site-files");
    await site.file("README.md", "local only");
    const result = await site.run(1, "create", "site-news", "--yes");
    expect(result.error).toMatchObject({ _tag: "TemplateManifestError" });
    expect(result.error.message).toContain("before:");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  test.each(["before", "after"])(
    "refuses placed child output conflicts (%s) without writing",
    async (position) => {
      await using site = await fixture();
      await site.manifest(`extends: hugo\nsteps:\n  - files: {}\n    ${position}: site-files`);
      await site.file("hugo.toml", "not the parent");
      const args = ["create", "site-news", "--yes"] as const;
      const missing = await site.run(1, ...args);
      expect(missing.error).toMatchObject({ _tag: "TemplateConflictError" });
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
      await mkdir(site.destination);
      const empty = await site.run(1, ...args);
      expect(empty.error).toMatchObject({ _tag: "TemplateConflictError" });
      expect(await readdir(site.destination)).toEqual([]);
    },
    60_000,
  );

  test.each([
    ["plugin child", "steps:\n  - id: add-plugin\n    template: plugin", "must be created directly"],
    ["missing parent", "extends: no-such-bundled-template", "No parent template is named"],
    ["missing local parent", "extends: ./other", "Missing template.yml"],
    ["multiple parents", "extends: [drupal-module, another]", "extends:"],
    [
      "placement",
      "extends: drupal-module\nsteps:\n  - files: {}\n    before: scaffold",
      "The parent has no explicitly named steps.",
    ],
  ])(
    "rejects %s in local inheritance without writing",
    async (_name, manifest, error) => {
      await using site = await fixture();
      await site.manifest(manifest);
      await site.file("README.md", "unchanged");
      const result = await site.run(1, "create", "site-news", "--yes");
      expect(result.error).toMatchObject({ _tag: "TemplateManifestError" });
      expect(result.error.message).toContain(error);
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    },
    60_000,
  );

  test("rejects overlapping inherited outputs and invalid answers before publishing", async () => {
    await using site = await fixture();
    await site.manifest("extends: drupal-module\nsteps:\n  - files: {}");
    const args = ["create", "site-news", "--yes"] as const;
    // .tmpl keeps the two authored paths distinct on case-insensitive filesystems.
    for (const name of ["site_news.info.yml", "SITE_NEWS.info.yml.tmpl"]) {
      await site.file(name, "must not replace embedded parent bytes");
      const duplicate = await site.run(1, ...args, "--project=site_news");
      expect(duplicate.error._tag).toBe("TemplateConflictError");
      expect(duplicate.error.path).toBe(name.replace(/\.tmpl$/u, ""));
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
      await site.removeFile(name);
    }

    const answer = await site.run(1, ...args, "--project=not-a-machine-name");
    expect(answer.error.message).toContain("lowercase");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });

    await mkdir(site.destination);
    const unrelated = join(site.destination, "unrelated");
    await writeFile(unrelated, "keep me");
    const occupied = await site.run(1, ...args, "--project=site_news");
    expect(occupied.error).toMatchObject({ _tag: "TemplateTargetError" });
    expect(await readdir(site.destination)).toEqual(["unrelated"]);
    expect(await readFile(unrelated, "utf8")).toBe("keep me");
  }, 60_000);

  test("names the invalid --name flag without suggesting --add", async () => {
    await using site = await fixture();
    await site.manifest("");
    const description = await site.run(0, "templates:describe");
    expect(description.result).not.toHaveProperty("requires");
    expect(description.result).not.toHaveProperty("landoCompatibility");
    const body = await site.run(1, "create", "site-news", "--name", "not valid", "--yes");
    expect(body.error).toMatchObject({
      _tag: "TemplateTargetError",
      message: "Invalid project name.",
    });
    expect(body.error.remediation).toContain("--name");
    expect(body.error.remediation).not.toContain("--add");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.skipIf(process.platform === "win32")(
    "suggests a name when the destination basename is invalid",
    async () => {
      await using site = await fixture();
      await site.manifest("");
      const body = await site.run(1, "create", "site\nnews", "--yes");
      expect(body.error).toMatchObject({
        _tag: "TemplateTargetError",
        message: "The destination does not provide a valid project name.",
      });
      expect(body.error.remediation).toContain("--name");
      expect(body.error.remediation).not.toContain("--add");
    },
  );

  test("refuses ambiguous or lossy JSON in planned files before publication", async () => {
    await using site = await fixture();
    await site.manifest(`merges:
  - path: package.json
    format: json
    set:
      enabled: true
`);
    await site.file("README", "publish together");
    for (const data of ['{"externalId":9007199254740993}', '{"config":{"name":1,"name":2}}']) {
      await site.file("package.json", data);
      for (const args of [["--dry-run"], []]) {
        const body = await site.run(1, "create", "site-news", "--yes", ...args);
        expect(body.error).toMatchObject({ _tag: "TemplateConflictError", path: "package.json" });
        await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
  }, 60_000);

  test("checks prior YAML numbers before comparing merge additions", async () => {
    await using site = await fixture();
    await site.file("README", "publish together");
    await site.manifest(`merges:
  - path: site.yml
    format: yaml
    set:
      externalId: 9007199254740992
      enabled: true
`);
    for (const prior of [
      "# keep\nexternalId: 9007199254740993 # exact identifier\n",
      "# keep\nsource: &id 9007199254740993\nexternalId: *id # exact identifier\n",
    ]) {
      await site.file("site.yml", prior);
      for (const args of [["--dry-run"], []]) {
        const body = await site.run(1, "create", "site-news", "--yes", ...args);
        expect(body.error).toMatchObject({ _tag: "TemplateConflictError", path: "site.yml" });
        await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
    const prior =
      "# keep\nsource: &id 9007199254740992 # exact identifier\nexternalId: *id\nordinary: 0001.2500\n";
    await site.file("site.yml", prior);
    const preview = await site.run(0, "create", "site-news", "--yes", "--dry-run");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await site.run(0, "create", "site-news", "--yes");
    expect(applied.result.files).toEqual(preview.result.files);
    expect(await readFile(join(site.destination, "site.yml"), "utf8")).toBe(`${prior}enabled: true\n`);
    expect(await readFile(join(site.destination, "README"), "utf8")).toBe("publish together");
  }, 60_000);

  // Blocking the off-tree staging workspace causes batch preparation to fail after recording staging.
  test("keeps an absent destination absent on a staging failure", async () => {
    await using site = await fixture();
    await site.manifest("");
    await site.file("README", "publish together");
    const stateDir = managedStateDirForRoot(site.destination, site.dataRoot);
    const stagingBlocker = join(stateDir, "staging");
    await mkdir(stateDir, { recursive: true });
    await writeFile(stagingBlocker, "block off-tree staging workspace");
    await site.run(0, "create", "site-news", "--yes", "--dry-run");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const body = await site.run(1, "create", "site-news", "--yes");
    expect(body.error).toMatchObject({ _tag: "ManagedFileTransactionError", phase: "prepare" });
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    await rm(stagingBlocker);
    await site.run(0, "create", "site-news", "--yes");
    expect(await readdir(site.destination)).toEqual(["README"]);
    expect(await readFile(join(site.destination, "README"), "utf8")).toBe("publish together");
  }, 60_000);

  test.each([true, false])(
    "checks authored JSON numbers before publication (prior JSON: %s)",
    async (prior) => {
      await using site = await fixture();
      await site.file("README", "publish together");
      if (prior) await site.file("package.json", '{"keep":true}');
      const merge = `merges:
  - path: package.json
    format: json
    set:
`;
      for (const manifest of [
        `${merge}      externalId: 9007199254740993\n`,
        `${merge}      nested: [0.1234567890123456789]\n`,
        `questions:
  - name: count
    type: number
    message: Count?
    default: &count 9007199254740993
` +
          merge +
          "      externalId: *count\n",
      ]) {
        await site.manifest(manifest);
        for (const [command, ...flags] of [
          ["templates:validate"],
          ["create", "--dry-run"],
          ["create"],
        ] as const) {
          const body = await site.run(1, command, "site-news", "--yes", ...flags);
          expect(body.error).toMatchObject({ _tag: "TemplateManifestError" });
          expect(body.error.message).toContain("cannot be represented without loss");
          await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
      await site.manifest(
        merge +
          `      externalId: "9007199254740993"
      amount: &amount 0001.2500
      nested: [*amount, -0001.500, 0.1]
`,
      );
      const preview = await site.run(0, "create", "site-news", "--yes", "--dry-run");
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
      const applied = await site.run(0, "create", "site-news", "--yes");
      expect(applied.result.files).toEqual(preview.result.files);
      expect(await Bun.file(join(site.destination, "package.json")).json()).toEqual({
        ...(prior ? { keep: true } : {}),
        externalId: "9007199254740993",
        amount: 1.25,
        nested: [1.25, -1.5, 0.1],
      });
      expect(await readFile(join(site.destination, "README"), "utf8")).toBe("publish together");
    },
    60_000,
  );

  test("refuses --add before questions and preserves occupied destinations", async () => {
    await using site = await fixture();
    await site.manifest(`target: either
questions:
  - name: required
    type: text
    message: Required?
`);
    await site.file("README", "new");
    expect((await site.run(1, "templates:validate", "../outside", "--add", "--yes")).error._tag).toBe(
      "TemplateTargetError",
    );
    expect((await site.run(1, "create", "../outside", "--add", "--yes")).error._tag).toBe(
      "TemplateTargetError",
    );
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(site.destination);
    expect((await site.run(1, "create", "site-news", "--add", "--yes")).error._tag).toBe(
      "TemplateTargetError",
    );
    const file = join(site.destination, "package.json");
    const original = '{"externalId":9007199254740993}';
    await writeFile(file, original);
    for (const flags of [[], ["--dry-run"]]) {
      const denied = await site.run(1, "create", "site-news", "--add", "--yes", ...flags);
      expect(denied.error._tag).toBe("TemplateTargetError");
    }
    for (const command of ["templates:validate", "create"]) {
      expect((await site.run(1, command, "site-news", "--yes")).error._tag).toBe("TemplateTargetError");
    }
    await site.manifest(`target: new
merges:
  - path: package.json
    format: json
    set:
      enabled: true
`);
    expect((await site.run(1, "create", "site-news", "--yes")).error._tag).toBe("TemplateTargetError");
    expect(await readdir(site.destination)).toEqual(["package.json"]);
    expect(await readFile(file, "utf8")).toBe(original);
  }, 60_000);

  test("keeps independent rule overrides and merges in order", async () => {
    await using site = await fixture();
    await site.manifest(`rules:
  - match: hidden.tmpl
    when: "{{ false }}"
  - match: "*.tmpl"
    render: false
  - match: README.tmpl
    replace: true
  - match: README.tmpl
    render: lando
  - match: literal.tmpl
    replace: true
merges:
  - path: package.json
    format: json
    set:
      config:
        first: 1
  - path: package.json
    format: json
    set:
      config:
        second: 2
`);
    for (const name of ["README", "README.tmpl", "hidden.tmpl", "literal.tmpl"]) {
      await site.file(name, "{{ template.id }}");
    }
    await mkdir(site.destination);
    const preview = await site.run(0, "create", "site-news", "--dry-run", "--yes");
    expect(await readdir(site.destination)).toEqual([]);
    const applied = await site.run(0, "create", "site-news", "--yes");
    expect(applied.result.files).toEqual(preview.result.files);
    expect(applied.result.files).toContainEqual(expect.objectContaining({ path: "README", replaced: true }));
    expect((await readdir(site.destination)).sort()).toEqual(["README", "literal.tmpl", "package.json"]);
    expect(await readFile(join(site.destination, "README"), "utf8")).toBe("starter");
    expect(await readFile(join(site.destination, "literal.tmpl"), "utf8")).toBe("{{ template.id }}");
    expect(await Bun.file(join(site.destination, "package.json")).json()).toEqual({
      config: { first: 1, second: 2 },
    });
  }, 60_000);

  test("description and execution reject the same duplicate question flag", async () => {
    await using site = await fixture();
    await site.manifest(`questions:
  - name: first
    flag: flavor
    message: First
    type: text
  - name: flavor
    message: Second
    type: text
`);
    for (const command of ["templates:describe", "templates:validate", "create"]) {
      expect((await site.run(1, command)).error._tag).toBe("TemplateManifestError");
    }
  }, 60_000);

  test("validates applicable answers in order and keeps warnings across later failures", async () => {
    await using site = await fixture();
    await site.manifest(`questions:
  - name: enabled
    type: confirm
    message: Enabled?
    default: true
  - name: count
    type: number
    message: Count?
    default: 8
    validate:
      min: 0
  - name: retry
    type: number
    message: Retry?
    when: "{{ answers.enabled }}"
  - name: copied
    type: number
    message: Copied?
    default: "{{ values.total }}"
  - name: final
    type: text
    message: Last?
values:
  total: "{{ answers.count }}"
`);
    const flags = ["site-news", "--dry-run", "--yes", "--enabled=false", "--count=0", "--retry=invalid"];
    const missing = await site.run(1, "create", ...flags);
    expect(missing.error).toMatchObject({ _tag: "InteractionRequiredError", promptName: "final" });
    expect(missing.warnings).toMatchObject([{ code: "LANDO_TEMPLATE_ANSWER_IGNORED" }]);
    const valid = await site.run(0, "create", ...flags, "--final=done");
    expect(valid.result.answers).toEqual({ enabled: false, count: 0, copied: 0, final: "done" });
    const bad = await site.run(1, "create", "site-news", "--yes", "--count=-1");
    expect(bad.error).toMatchObject({ _tag: "PromptValidationError", promptName: "count" });
  }, 60_000);

  test("explains how to override an invalid destination-derived default", async () => {
    await using site = await fixture();
    await site.manifest(`questions:
  - name: project
    type: text
    message: Machine name
    default: "{{ destination.name }}"
    validate:
      pattern: "^[a-z_]+$"
`);
    const invalid = await site.run(1, "create", "site-news", "--yes");
    expect(invalid.error.remediation).toContain("--project=site_news");
    const valid = await site.run(0, "create", "site-news", "--yes", "--dry-run", "--project=site_news");
    expect(valid.result.answers.project).toBe("site_news");
  }, 60_000);

  test("describes an incompatible requirement and checks it before the destination or questions", async () => {
    await using site = await fixture({ LANDO_SKIP_VERSION_CONSTRAINT: "1" });
    const version = await site.version();
    await site.manifest(`requires:
  lando: ">9999.0.0"
questions:
  - name: title
    type: text
    message: What is the title?
`);
    await site.file("README.tmpl", "{{ answers.title }}");
    await mkdir(site.destination);
    await writeFile(join(site.destination, "keep.txt"), "keep");
    for (const [command, args] of [
      ["templates:describe", []],
      ["create", ["site-news", "--describe"]],
    ] as const) {
      const description = await site.run(0, command, ...args);
      expect(description.result).toMatchObject({
        requires: { lando: ">9999.0.0" },
        landoCompatibility: { runningVersion: version, satisfied: false },
      });
    }
    for (const [command, args] of [
      ["templates:validate", ["site-news", "--no-interactive"]],
      ["create", ["site-news", "--yes", "--dry-run"]],
      ["create", ["site-news", "--yes"]],
    ] as const) {
      const body = await site.run(1, command, ...args);
      expect(body.error).toMatchObject({
        _tag: "TemplateRequirementError",
        message: expect.stringContaining("This template requires Lando >9999.0.0"),
        remediation: expect.stringContaining("Lando version"),
      });
      expect(await readdir(site.destination)).toEqual(["keep.txt"]);
      expect(await readFile(join(site.destination, "keep.txt"), "utf8")).toBe("keep");
    }
    const missing = await site.run(1, "create", "another-site", "--no-interactive");
    expect(missing.error._tag).toBe("TemplateRequirementError");
    await expect(readdir(join(site.destination, "..", "another-site"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }, 60_000);

  test("a compatible Lando requirement leaves preview and publication unchanged", async () => {
    await using site = await fixture();
    const version = await site.version();
    const stableVersion = version.split(/[-+]/u)[0];
    expect(stableVersion).toMatch(/^\d+\.\d+\.\d+$/u);
    await site.manifest(`requires:
  lando: ">=${stableVersion}"
`);
    await site.file("README", "hello");
    const description = await site.run(0, "templates:describe");
    expect(description.result).toMatchObject({
      requires: { lando: `>=${stableVersion}` },
      landoCompatibility: { runningVersion: version, satisfied: true },
    });
    const preview = await site.run(0, "create", "site-news", "--yes", "--dry-run");
    const validated = await site.run(0, "templates:validate", "site-news", "--yes");
    expect(validated.result.files).toEqual(preview.result.files);
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await site.run(0, "create", "site-news", "--yes");
    expect(applied.result.files).toEqual(preview.result.files);
    expect(await readFile(join(site.destination, "README"), "utf8")).toBe("hello");
  }, 60_000);

  test("describes checks, validates answers without writing, and refuses before publication", async () => {
    await using site = await fixture();
    await site.manifest(`questions:
  - name: enabled
    type: confirm
    message: Enable the project?
    default: false
checks:
  - assert: "{{ answers.enabled }}"
    message: "Enable {{ answers.enabled }} to continue."
  - assert: "{{ ne(answers.enabled, false) }}"
    message: "This failure is reported only if reached."
`);
    await site.file("README.tmpl", "{{ answers.enabled }}");
    const described = await site.run(0, "templates:describe");
    expect(described.result.checks).toEqual([
      { assert: "{{ answers.enabled }}", message: "Enable {{ answers.enabled }} to continue." },
      { assert: "{{ ne(answers.enabled, false) }}", message: "This failure is reported only if reached." },
    ]);
    for (const flags of [[], ["--dry-run"]]) {
      const denied = await site.run(1, "create", "site-news", "--add", "--yes", ...flags);
      expect(denied.error._tag).toBe("TemplateTargetError");
    }
    for (const command of ["templates:validate", "create"]) {
      const body = await site.run(1, command, "site-news", "--yes");
      expect(body.error).toMatchObject({
        _tag: "TemplateRequirementError",
        message: "Enable {{ answers.enabled }} to continue.",
      });
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    }
    const preview = await site.run(0, "create", "site-news", "--yes", "--dry-run");
    expect(preview.result.answers).toEqual({ enabled: false });
    expect(preview.result.files).toMatchObject([{ path: "README" }]);
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });

    await mkdir(site.destination);
    const valid = await site.run(0, "templates:validate", "site-news", "--yes", "--enabled");
    const matchingPreview = await site.run(0, "create", "site-news", "--yes", "--enabled", "--dry-run");
    expect(valid.result.files).toEqual(matchingPreview.result.files);
    expect(await readdir(site.destination)).toEqual([]);
    const applied = await site.run(0, "create", "site-news", "--yes", "--enabled");
    expect(applied.result.files).toEqual(valid.result.files);
    expect(await readFile(join(site.destination, "README"), "utf8")).toBe("true");
  }, 60_000);

  test("reports indexed manifest errors without echoing answers or assertion source", async () => {
    await using site = await fixture();
    for (const [assertion, issue] of [
      ["{{ answers.label }}", "The assertion must return a boolean."],
      ["{{ answers.skipped }}", "A referenced answer was not collected."],
      ["{{ startsWith(answers.label, false) }}", "Could not evaluate the assertion."],
    ] as const) {
      await site.manifest(`questions:
  - name: label
    type: text
    message: Label
    default: hidden-answer
  - name: skipped
    type: confirm
    message: Skipped
    when: "{{ false }}"
checks:
  - assert: "{{ true }}"
    message: First check
  - assert: "${assertion}"
    message: Not a failed requirement
`);
      const { error } = await site.run(1, "templates:validate", "site-news", "--yes");
      expect(error).toMatchObject({
        _tag: "TemplateManifestError",
        message: `Invalid template.yml. checks[1].assert: ${issue}`,
      });
      expect(JSON.stringify(error)).not.toContain("hidden-answer");
      expect(JSON.stringify(error)).not.toContain(assertion);
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 60_000);

  test("plans files before evaluating checks, but compiles checks even for previews", async () => {
    await using site = await fixture();
    const merge = `merges:
  - path: package.json
    format: json
    set:
      enabled: true
`;
    await site.file("package.json", "invalid JSON");
    await site.manifest(`${merge}checks:\n  - assert: '{{ false }}'\n    message: Check failed.\n`);
    for (const command of ["create", "templates:validate"]) {
      const { error } = await site.run(1, command, "site-news", "--yes");
      expect(error).toMatchObject({ _tag: "TemplateConflictError", path: "package.json" });
    }
    await site.manifest(
      `${merge}checks:\n  - assert: '{{ destination.path }}'\n    message: Invalid check.\n`,
    );
    for (const [command, ...args] of [
      ["templates:describe"],
      ["templates:validate", "site-news", "--yes"],
      ["create", "site-news", "--yes", "--dry-run"],
    ] as const) {
      const { error } = await site.run(1, command, ...args);
      expect(error).toMatchObject({
        _tag: "TemplateManifestError",
        message: expect.stringContaining("checks[0].assert:"),
      });
    }
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);
});

describe.skipIf(suppliedBinary === undefined)("Hugo template in the compiled CLI", () => {
  test("previews, creates and adopts all seven files without a provider or host Hugo", async () => {
    await using site = await fixture();
    const binary = resolve(suppliedBinary ?? "");
    const destination = join(site.root, "my-site");
    const env = { ...site.env, PATH: site.root };
    const run = async (cwd: string, ...args: string[]) => {
      const output = await runCaptured([binary, ...args, "--format=json"], cwd, env);
      expect(output.exitCode, output.stdout + output.stderr).toBe(0);
      return JSON.parse(output.stdout).result;
    };
    const files = [
      "archetypes/default.md",
      "content/_index.md",
      "hugo.toml",
      "layouts/baseof.html",
      "layouts/home.html",
      "layouts/list.html",
      "layouts/single.html",
    ] as const;
    expect((await run(site.root, "templates")).templates).toContainEqual({ id: "hugo", title: "Hugo site" });
    const args = ["create", "hugo", "my-site", "--yes"];
    const preview = await run(site.root, ...args, "--dry-run");
    expect(preview).toMatchObject({
      status: "planned",
      template: { id: "hugo" },
      source: { kind: "bundled" },
    });
    expect(preview).not.toHaveProperty("started");
    expect(preview.files).toEqual(
      files.map((path) => ({
        path,
        action: path === "hugo.toml" ? "render" : "copy",
        digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        byteLength: expect.any(Number),
        mode: "0644",
        replaced: false,
      })),
    );
    await expect(readdir(destination)).rejects.toMatchObject({ code: "ENOENT" });

    const created = await run(site.root, ...args);
    expect(created).toMatchObject({ status: "created", started: false, files: preview.files });
    expect(created.messages).toEqual([
      expect.stringMatching(/Hugo Extended 0\.167\.0.*hugo server/u),
      expect.stringMatching(/^Otherwise, run lando init \. --recipe hugo --yes.*lando start.*provider/u),
    ]);
    const before = await readdir(destination, { recursive: true });
    expect(before.map((path) => path.replaceAll("\\", "/")).sort()).toEqual(
      [...files, "archetypes", "content", "layouts"].sort(),
    );
    const digests = () =>
      Promise.all(files.map(async (path) => sha256Hex(await readFile(join(destination, path)))));
    const hashes = await digests();
    expect(preview.files.map(({ digest }: { digest: string }) => digest)).toEqual(hashes);
    for (const [index, path] of files.entries()) {
      if (path === "hugo.toml") continue;
      const source = new URL(`../../../templates/hugo/files/${path}`, import.meta.url);
      expect(hashes[index], path).toBe(sha256Hex(await readFile(source)));
    }
    expect(Bun.TOML.parse(await readFile(join(destination, "hugo.toml"), "utf8"))).toEqual({
      baseURL: "/",
      locale: "en-us",
      title: "my-site",
    });

    await run(destination, "init", ".", "--recipe", "hugo", "--yes");
    expect((await readdir(destination, { recursive: true })).sort()).toEqual(
      [".lando.yml", ...before].sort(),
    );
    expect(await digests()).toEqual(hashes);
    expect(Bun.YAML.parse(await readFile(join(destination, ".lando.yml"), "utf8"))).toMatchObject({
      name: "my-site",
      recipe: { id: "hugo" },
      services: { builder: { type: "node:lts" }, web: { type: "static:nginx", webroot: "public" } },
      tooling: { hugo: { service: "builder" } },
    });
  }, 60_000);

  test("refuses to create a Hugo site in an occupied directory", async () => {
    await using site = await fixture();
    await mkdir(site.destination);
    const existing = join(site.destination, "hugo.toml");
    await writeFile(existing, 'title = "Keep this site"\n');
    const refused = await site.runFor(1, "create", "hugo", "site-news", "--yes");
    expect(refused.error._tag).toBe("TemplateTargetError");
    expect(await readdir(site.destination)).toEqual(["hugo.toml"]);
    expect(await readFile(existing, "utf8")).toBe('title = "Keep this site"\n');
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "escapes destination names as TOML basic strings",
    async () => {
      await using site = await fixture();
      const name = 'My "Hugo" site\u007f';
      const created = await site.runFor(0, "create", "hugo", name, "--yes");
      const config = await readFile(join(created.result.destination, "hugo.toml"), "utf8");
      expect(config).toContain('title = "My \\"Hugo\\" site\\u007f"');
      expect(Bun.TOML.parse(config)).toMatchObject({ title: name });
    },
    60_000,
  );
});

describe.skipIf(suppliedBinary === undefined)("bundled template selection in the compiled CLI", () => {
  test("previews and applies bundled MEAN defaults and Node 22 with Redis", async () => {
    for (const redis of [false, true]) {
      await using site = await fixture({ LANDO_PROVIDER: "disabled" });
      const args = [site.destination, "--yes", ...(redis ? ["--answer=node=22", "--answer=redis=true"] : [])];
      const preview = await site.runFor(0, "create", "mean", ...args, "--dry-run");
      expect(preview).toMatchObject({
        ok: true,
        result: { status: "planned", template: { id: "mean" }, source: { kind: "bundled" } },
      });
      await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });

      const applied = await site.runFor(0, "create", "mean", ...args);
      expect(applied).toMatchObject({
        ok: true,
        result: { status: "created", template: { id: "mean" }, source: { kind: "bundled" }, started: false },
      });
      expect(applied.result.files).toEqual(preview.result.files);
      const paths = [".lando.yml", "package.json", "server.js", "welcome.html"];
      expect((await readdir(site.destination)).sort()).toEqual(paths);
      expect(applied.result.files.map(({ path }: { path: string }) => path).sort()).toEqual(paths);
      for (const { path, digest } of applied.result.files) {
        expect(sha256Hex(await readFile(join(site.destination, path)))).toBe(digest);
      }

      const config = await runCaptured([...cli, "app:config", "--format=json"], site.destination, site.env);
      expect(config.exitCode, config.stdout + config.stderr).toBe(0);
      const landofile = JSON.parse(config.stdout).result.landofile;
      expect(landofile).toMatchObject({
        recipe: { id: "mean", options: { node: redis ? "22" : "lts", redis } },
        services: {
          api: {
            type: redis ? "node:22" : "node:lts",
            depends_on: redis ? ["database", "cache"] : ["database"],
          },
          database: { type: "mongodb" },
        },
      });
      if (redis) {
        expect(landofile).toMatchObject({
          services: { cache: { type: "redis" }, api: { environment: { REDIS_URL: "redis://cache:6379" } } },
        });
      } else {
        expect(landofile).not.toHaveProperty("services.cache");
        expect(landofile).not.toHaveProperty("services.api.environment.REDIS_URL");
      }
    }
  }, 30_000);

  test("shows a picker in a terminal and does not write on cancellation", async () => {
    await using site = await fixture();
    const cmd = [resolve(suppliedBinary ?? "")];
    const output = await runPrompt(cmd, site.root, ["create", "--describe"], {
      ...site.env,
      LANDO_NO_OPENTUI_PROMPTS: "1",
    });
    expect(output).toContain("Pick a template");
    expect(output).toContain("Drupal module");
    expect(output).toContain("drupal-module");
    expect(output).toContain("Hugo site (hugo)");
    expect(output).not.toContain("Where should Lando create the project?");
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  test("previews and applies the bundled Rails SQLite starter from a relocated binary", async () => {
    await using site = await fixture();
    const binary = join(site.root, process.platform === "win32" ? "lando.exe" : "lando");
    await copyFile(resolve(suppliedBinary ?? ""), binary);
    if (process.platform !== "win32") await chmod(binary, 0o755);
    const args = [
      binary,
      "create",
      "rails",
      site.destination,
      "--yes",
      "--answer=database=sqlite",
      "--format=json",
    ];
    const preview = await runCaptured([...args, "--dry-run"], site.root, site.env);
    expect(preview.exitCode, preview.stdout + preview.stderr).toBe(0);
    const planned = JSON.parse(preview.stdout);
    expect(planned).toMatchObject({
      ok: true,
      result: { status: "planned", source: { kind: "bundled" }, template: { id: "rails" } },
    });
    await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });

    const apply = await runCaptured(args, site.root, site.env);
    expect(apply.exitCode, apply.stdout + apply.stderr).toBe(0);
    const applied = JSON.parse(apply.stdout);
    expect(applied).toMatchObject({
      ok: true,
      result: { status: "created", source: { kind: "bundled" }, consent: "exempt", started: false },
    });
    expect(applied.result.files).toEqual(planned.result.files);
    const landofile = await readFile(join(site.destination, ".lando.yml"), "utf8");
    const gemfile = await readFile(join(site.destination, "Gemfile"));
    expect(applied.result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ".lando.yml", digest: sha256Hex(landofile) }),
        expect.objectContaining({ path: "Gemfile", digest: sha256Hex(gemfile) }),
      ]),
    );
    expect(Bun.YAML.parse(landofile)).toMatchObject({
      recipe: { id: "rails", options: { database: "sqlite" } },
    });
  }, 30_000);

  test.skipIf(process.platform === "win32")(
    "keeps the selected template when a mistyped destination already contains files",
    async () => {
      await using site = await fixture();
      const projects = join(site.root, "projects");
      await mkdir(projects);
      await writeFile(join(projects, "keep.txt"), "untouched");
      let output = "";
      const decoder = new TextDecoder();
      const child = Bun.spawn({
        cmd: [resolve(suppliedBinary ?? ""), "create", "--dry-run"],
        cwd: projects,
        env: { ...site.env, TERM: "xterm-256color", LANDO_NO_OPENTUI_PROMPTS: "1" },
        signal: AbortSignal.timeout(45_000),
        terminal: {
          rows: 34,
          cols: 100,
          data: (_terminal, data) => {
            output += decoder.decode(data, { stream: true });
          },
        },
      });
      const enter = async (prompt: string, line: string) => {
        for (let n = 0; n < 500 && child.exitCode === null; n++) {
          if (output.includes(prompt)) {
            child.terminal?.write(`${line}\r`);
            return;
          }
          await Bun.sleep(20);
        }
        throw new Error(`Missing prompt "${prompt}": ${Bun.stripANSI(output).slice(-2000)}`);
      };
      try {
        await enter("(value or index):", "drupal-module");
        await enter("Where should Lando create the project?", ".");
        await enter("That folder is not empty.", "site-news");
        await enter("Module machine name", "");
        expect(await child.exited, Bun.stripANSI(output)).toBe(0);
        expect(Bun.stripANSI(output)).toContain("site_news.info.yml");
        expect(await readdir(projects)).toEqual(["keep.txt"]);
        expect(await readFile(join(projects, "keep.txt"), "utf8")).toBe("untouched");
      } finally {
        child.terminal?.close();
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
    },
    50_000,
  );

  test("returns the missing template diagnostic in JSON without prompting or writing", async () => {
    await using site = await fixture();
    const result = await runCaptured(
      [resolve(suppliedBinary ?? ""), "create", "--format=json"],
      site.root,
      site.env,
    );
    expect(result.exitCode, result.stderr + result.stdout).toBe(1);
    expect(result.stderr).not.toContain("Pick a template");
    expect(JSON.parse(result.stdout).error).toMatchObject({
      _tag: "InteractionRequiredError",
      remediation: expect.stringContaining("lando templates"),
    });
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);
});

test
  .skipIf(process.platform === "win32")
  .each([
    "accept",
    "editor failure",
    "default no",
    "no with --yes",
    "yaml",
    "json",
    "redirected accept",
    "redirected default no",
    "plain pipes",
    "redirected stderr",
  ] as const)(
  "local editor questions require consent and clean up their buffer (%s)",
  async (mode) => {
    const failed = mode === "editor failure";
    const stderrRedirected = mode === "redirected stderr";
    const machine = mode === "yaml" || mode === "json";
    const defaultNo = mode === "default no" || mode === "redirected default no";
    const decline = defaultNo || mode === "no with --yes";
    const redirected = mode === "redirected accept" || mode === "redirected default no";
    await using site = await fixture();
    await site.manifest(`questions:
  - name: notes
    type: editor
    message: Release notes
    default: machine-default
`);
    await site.file("README.md.tmpl", "{{ answers.notes }}");
    const editor = join(site.root, "test-editor");
    const receipt = join(site.root, "editor-buffer-path");
    const resultFile = join(site.root, "create-result");
    await writeFile(
      editor,
      '#!/bin/sh\nset -eu\ntest "$PWD" = "$EXPECTED_CWD"\ntest ! -e site-news\n' +
        'printf "%s" "$1" > "$EDITOR_RECEIPT"\nprintf "inert editor chrome\\n"\nif [ "$EDITOR_FAIL" = 1 ]; then exit 7; fi\nprintf "first line\\nsecond line\\n" > "$1"\n',
    );
    await chmod(editor, 0o700);
    const env = {
      ...site.env,
      LANDO_NO_OPENTUI_PROMPTS: "1",
      VISUAL: editor,
      EDITOR_RECEIPT: receipt,
      EDITOR_RESULT: resultFile,
      EXPECTED_CWD: site.root,
      EDITOR_FAIL: failed ? "1" : "0",
    };
    const args = ["create", "./starter", "site-news"];
    if (mode === "accept") {
      const preview = await runCaptured(
        [...cli, ...args, "--dry-run", "--format=json", "--notes=explicit"],
        site.root,
        env,
      );
      expect(preview.exitCode, preview.stderr).toBe(0);
      await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    }
    if (mode === "plain pipes") {
      const result = await runCaptured([...cli, ...args, "--yes"], site.root, env);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain("Open your configured editor");
      await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(site.destination, "README.md"), "utf8")).toBe("machine-default");
      return;
    }
    let output = "";
    let confirmed = false;
    let fellBack = false;
    const outputFlags = mode === "yaml" ? ["--format=yaml"] : mode === "json" ? ["--format=json"] : [];
    const command = [
      ...cli,
      ...args,
      ...(machine || mode === "no with --yes" ? ["--yes"] : []),
      ...(stderrRedirected ? ["--interactive"] : []),
      ...outputFlags,
    ];
    const proc = Bun.spawn({
      cmd:
        redirected || stderrRedirected
          ? [
              "sh",
              "-c",
              stderrRedirected ? 'exec "$@" 2> "$EDITOR_RESULT"' : 'exec "$@" > "$EDITOR_RESULT"',
              "redirect-stream",
              ...command,
            ]
          : command,
      cwd: site.root,
      env,
      terminal: {
        cols: 100,
        rows: 30,
        data(terminal, data) {
          output += new TextDecoder().decode(data);
          if (!confirmed && output.includes("Open your configured editor")) {
            confirmed = true;
            terminal.write(defaultNo ? "\n" : decline || machine ? "n\n" : "y\n");
          }
          if (
            !fellBack &&
            ((failed && output.includes("Falling back to text input")) ||
              (decline && output.match(/Release notes/g)?.length === 2))
          ) {
            fellBack = true;
            terminal.write("fallback\n");
          }
        },
      },
    });
    const deadline = setTimeout(() => proc.kill(), 15_000);
    try {
      if (stderrRedirected) {
        while (proc.exitCode === null && proc.signalCode === null) {
          const prompts = await readFile(resultFile, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return "";
            throw error;
          });
          if (prompts.includes("Release notes")) {
            proc.terminal?.write("fallback\r");
            fellBack = true;
            break;
          }
          await Bun.sleep(20);
        }
      }
      expect(await proc.exited, output).toBe(0);
    } finally {
      clearTimeout(deadline);
      proc.terminal?.close();
    }
    expect(confirmed, output).toBe(!machine && !stderrRedirected);
    if (stderrRedirected) {
      const prompts = await readFile(resultFile, "utf8");
      expect(prompts).toContain("Release notes");
      expect(prompts).not.toContain("Open your configured editor");
      expect(output).toContain("Applied");
    }
    if (redirected) {
      const result = await readFile(resultFile, "utf8");
      expect(result).toContain("Applied");
      expect(result).not.toContain("inert editor chrome");
      expect(result).not.toContain("Open your configured editor");
      expect(output.includes("inert editor chrome")).toBe(!decline);
    }
    expect(await Bun.file(join(site.destination, "README.md")).exists(), output).toBe(true);
    expect(fellBack).toBe(failed || decline || stderrRedirected);
    if (decline || machine || stderrRedirected)
      await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    else {
      const buffer = await readFile(receipt, "utf8");
      await expect(lstat(dirname(buffer))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readFile(join(site.destination, "README.md"), "utf8")).toBe(
      machine
        ? "machine-default"
        : failed || decline || stderrRedirected
          ? "fallback"
          : "first line\nsecond line\n",
    );
  },
  30_000,
);

test("wraps a bundled API recipe and publishes the previewed fragment", async () => {
  await using site = await fixture();
  await site.manifest(`questions:
  - name: framework
    type: select
    message: Framework for this API
    choices:
      - fastify
      - hono
    default: fastify
lando:
  recipe: node-api
  options:
    framework: "{{ answers.framework }}"
    database: none
  fragment:
    agentEnv: false
    tooling:
      site-info:
        service: api
        cmds:
          - "node --version"
`);
  const defaults = await site.run(0, "create", site.destination, "--dry-run", "--yes");
  const mapped = ["--yes", "--framework=hono"];
  const planned = await site.run(0, "create", site.destination, "--dry-run", ...mapped);
  expect(planned.result.files).not.toEqual(defaults.result.files);
  await expect(stat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  const applied = await site.run(0, "create", site.destination, ...mapped);
  expect(applied.result.files).toEqual(planned.result.files);
  for (const file of applied.result.files) {
    expect(sha256Hex(await readFile(join(site.destination, file.path)))).toBe(file.digest);
  }
  const root = join(site.destination, ".lando.yml");
  const before = await readFile(root, "utf8");
  expect(before).toContain("recipeId: node-api");
  expect(before).toContain("framework: hono");
  expect(before).toContain("database: none");
  expect(before).toContain(".lando/site-news.yml");
  expect(await readFile(join(site.destination, ".lando/site-news.yml"), "utf8")).toContain("node --version");
  const merged = await runCaptured(
    [...cli, "app:config", "get", "tooling", "--source=merged"],
    site.destination,
    site.env,
  );
  expect(merged.exitCode, merged.stderr).toBe(0);
  expect(merged.stdout).toContain("site-info");
}, 60_000);

test("preserves valid create names in recipe roots and fragment filenames", async () => {
  await using site = await fixture();
  await site.manifest(`lando:
  recipe: node-api
  options:
    database: none
  fragment:
    agentEnv: false
`);
  for (const [folder, name, flags] of [
    ["named-api", "2_API", ["--name", "2_API"]],
    ["My API2", "My API2", []],
  ] as const) {
    const destination = join(site.root, folder);
    const created = await site.run(0, "create", destination, "--yes", ...flags);
    expect(created.result.lando).toEqual({
      app: name,
      root: ".lando.yml",
      fragments: [{ path: `.lando/${name}.yml`, included: true }],
    });
    const root = Bun.YAML.parse(await readFile(join(destination, ".lando.yml"), "utf8"));
    expect(root).toMatchObject({ name, includes: [`.lando/${name}.yml`] });
  }
  for (const [folder, name, tag] of [
    ["invalid-explicit", "bad/name", "TemplateTargetError"],
    ["reserved-fragment", "CON", "TemplateManifestError"],
    ["invalid%default", undefined, "TemplateTargetError"],
  ] as const) {
    const destination = join(site.root, folder);
    const args = name === undefined ? [] : ["--name", name];
    const refused = await site.run(1, "create", destination, "--yes", ...args);
    expect(refused.error._tag).toBe(tag);
    await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
  }

  // A recipe-only child uses the root app name, even if its own instance isn't a fragment filename.
  const child = join(site.root, "starter/recipe-only");
  await mkdir(child);
  await writeFile(
    join(child, "template.yml"),
    `id: recipe-only
title: Recipe only
description: Prepare the project recipe.
version: 1.0.0
lando:
  recipe: node-api
  options:
    database: none
`,
  );
  await site.manifest(`steps:
  - id: setup
    template: ./recipe-only
    path: docs/_assets
`);
  const destination = join(site.root, "recipe-only");
  const recipe = await site.run(0, "create", destination, "--name", "3_Root", "--yes");
  expect(recipe.result.lando).toEqual({ app: "3_Root", root: ".lando.yml", fragments: [] });
  expect(Bun.YAML.parse(await readFile(join(destination, ".lando.yml"), "utf8"))).toMatchObject({
    name: "3_Root",
  });
}, 60_000);

test("generates a minimal root for a fragment-only create", async () => {
  await using site = await fixture();
  await site.manifest(`target: either
lando:
  fragment:
    agentEnv: false
`);
  const result = await site.run(0, "create", site.destination, "--name", "policy-one", "--yes");
  expect(result.result.lando).toEqual({
    app: "policy-one",
    root: ".lando.yml",
    fragments: [{ path: ".lando/policy-one.yml", included: true }],
  });
  expect(Bun.YAML.parse(await readFile(join(site.destination, ".lando.yml"), "utf8"))).toEqual({
    name: "policy-one",
    runtime: 4,
    includes: [".lando/policy-one.yml"],
  });
  expect(Bun.YAML.parse(await readFile(join(site.destination, ".lando/policy-one.yml"), "utf8"))).toEqual({
    agentEnv: false,
  });
}, 60_000);

test("refuses declarative exposure for both preview and create without writing", async () => {
  await using site = await fixture();
  await site.manifest(`lando:
  fragment:
    services:
      service-key-sentinel:
        type: node:lts
        volumes:
          - "/fixture-only/outside:/container-path-sentinel"
    agent:
      sandboxes:
        sandbox-key-sentinel:
          mount: ro
`);
  for (const flags of [[], ["--dry-run"]]) {
    const denied = await site.run(1, "create", site.destination, "--yes", ...flags);
    expect(denied.error).toEqual({
      _tag: "TemplatePolicyError",
      message: "The Lando part requires project approval for its host exposure.",
      remediation: "Review the listed declarations before applying the fragment.",
      hostExposures: [
        "bind-mount: services.<redacted>.volumes.0",
        "agent-sandbox: agent.sandboxes.<redacted>",
      ],
    });
    const human = await runCaptured(
      [...cli, "create", "./starter", site.destination, "--yes", "--format=text", ...flags],
      site.root,
      site.env,
    );
    const output = Bun.stripANSI(human.stdout + human.stderr);
    expect(human.exitCode, output).toBe(1);
    for (const location of denied.error.hostExposures) expect(output).toContain(`  - ${location}`);
    expect(output).not.toContain("hostExposures:");
    expect(output).toContain("The template declares host exposure. Nothing was written.");
    expect(output).toContain("Remove the exposure from the template before applying it.");
    expect(output).not.toContain("requires project approval");
    for (const sentinel of [
      "/fixture-only/outside",
      "/container-path-sentinel",
      "service-key-sentinel",
      "sandbox-key-sentinel",
      "--yes",
      "--trust",
    ])
      expect(output).not.toContain(sentinel);
    await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  }
  const mounts = Array.from(
    { length: 8 },
    (_, index) => `          - "/fixture-only/outside-${index}:/example-${index}"`,
  );
  await site.manifest(`lando:
  fragment:
    services:
      service-key-sentinel:
        type: node:lts
        volumes:
${mounts.join("\n")}
`);
  const bounded = await runCaptured(
    [...cli, "create", "./starter", site.destination, "--yes", "--format=text", "--dry-run"],
    site.root,
    site.env,
  );
  const output = Bun.stripANSI(bounded.stdout + bounded.stderr);
  expect(bounded.exitCode, output).toBe(1);
  expect(output.match(/bind-mount: services\.<redacted>\.volumes\.\d+/gu)).toHaveLength(6);
  expect(output).toContain("Additional exposure locations omitted.");
  expect(output).not.toContain("/fixture-only/outside-");
  await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  for (const receipt of ["host-approvals.json", "template-consents.json"]) {
    await expect(lstat(join(site.root, "conf", receipt))).rejects.toMatchObject({ code: "ENOENT" });
  }
}, 60_000);

test("rejects a Git parent before acquiring anything", async () => {
  await using site = await fixture();
  let requests = 0;
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return new Response(null, { status: 404 });
    },
  });
  await site.manifest(`extends: git:${server.url}parent.git`);
  for (const args of [["templates:describe"], ["create", site.destination, "--yes"]] as const) {
    const [command, ...flags] = args;
    const denied = await site.run(1, command, ...flags);
    expect(denied.error).toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("extends"),
    });
  }
  expect(requests).toBe(0);
  await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

test("matches selected conflicts by resolved source rather than a shared manifest ID", async () => {
  await using site = await fixture();
  const starter = join(site.root, "starter");
  for (const directory of ["first", "second"]) {
    const child = join(starter, directory);
    await mkdir(child);
    await writeFile(
      join(child, "template.yml"),
      "id: shared\ntitle: Fixture\ndescription: Local template with a shared ID\nversion: 1.0.0\n",
    );
  }
  const declaration = `conflicts:
  - ./first
steps:
  - id: selected
    template: ./second
`;
  await site.manifest(declaration);
  const args = ["create", site.destination, "--yes", "--dry-run"] as const;
  const preview = await site.run(0, ...args);
  expect(preview.result.steps).toContainEqual({ id: "selected", kind: "template", status: "planned" });

  await site.manifest(declaration.replace("template: ./second", "template: ./first/../first"));
  const refused = await site.run(1, ...args);
  expect(refused.error).toMatchObject({
    _tag: "TemplateRequirementError",
    message: expect.stringContaining("./first"),
  });
  await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
});

test("rejects host tooling and mixed fragment scopes before writing", async () => {
  await using site = await fixture();
  await site.manifest(`lando:
  fragment:
    tooling:
      forbidden:
        service: ":host"
        cmds:
          - "echo fixture"
`);
  const host = await site.run(1, "create", site.destination);
  const human = await runCaptured(
    [...cli, "create", "./starter", site.destination, "--format=text"],
    site.root,
    site.env,
  );
  const output = human.stdout + human.stderr;
  expect(human.exitCode, output).toBe(1);
  expect(output).not.toContain("The template declares host exposure.");
  expect(output).not.toContain("Host exposure:");
  expect(output).not.toContain("echo fixture");
  expect(host.error._tag).toBe("TemplatePolicyError");
  await expect(stat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  await site.manifest(`lando:
  fragment:
    services:
      api:
        environment:
          LABEL: "{{ concat(instance, env.LABEL) }}"
`);
  const mixed = await site.run(1, "create", site.destination);
  expect(mixed.error._tag).toBe("TemplateManifestError");
  await expect(stat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

test.skipIf(process.platform !== "linux")(
  "applies a local dependency first and reports nested instance output in the parent run",
  async () => {
    await using site = await fixture();
    const starter = join(site.root, "starter");
    await rm(join(starter, "files"), { recursive: true });
    const dependency = join(starter, "base");
    const feature = join(starter, "feature");
    const manifest = (id: string, suffix: string) =>
      `id: ${id}\ntitle: ${id}\ndescription: A template used by the starter\nversion: 1.0.0\n${suffix}`;
    await mkdir(join(dependency, "files"), { recursive: true });
    await mkdir(join(feature, "files"), { recursive: true });
    await writeFile(
      join(dependency, "template.yml"),
      manifest(
        "base",
        `target: either
detect: '{{ fs.exists("package.json") }}'
`,
      ),
    );
    await writeFile(join(dependency, "files/package.json"), '{"private": true}\n');
    await writeFile(
      join(feature, "template.yml"),
      manifest(
        "feature",
        `questions:
  - name: badge
    type: text
    message: Feature badge
`,
      ),
    );
    await writeFile(join(feature, "files/badge.txt.tmpl"), "{{ answers.badge }} for {{ instance }}");
    await site.manifest(`requires:
  templates:
    - ./base
steps:
  - id: docs
    template: ./feature
    path: docs
    instance: api-docs
    answers:
      badge: API
`);
    const result = await site.run(0, "create", site.destination, "--yes");
    expect(result.result.steps.map(({ id }: { id: string }) => id)).toEqual([
      "require-1",
      "require-1.1",
      "docs",
      "docs.1",
    ]);
    expect(await readFile(join(site.destination, "docs/badge.txt"), "utf8")).toBe("API for api-docs");

    await site.manifest(`requires:
  templates:
    - ./base
conflicts:
  - ./base
`);
    const other = join(site.root, "new-project");
    const selected = await site.run(1, "create", other, "--yes");
    expect(selected.error._tag).toBe("TemplateRequirementError");
    await expect(lstat(other)).rejects.toMatchObject({ code: "ENOENT" });

    await site.manifest(`conflicts:
  - ./base
steps:
  - id: optional-base
    template: ./base
    when: "{{ false }}"
`);
    const inactive = await site.run(0, "create", other, "--yes");
    expect(inactive.result.steps[0]).toMatchObject({ id: "optional-base", status: "skipped" });
    await expect(lstat(join(other, "package.json"))).rejects.toMatchObject({ code: "ENOENT" });
  },
  90_000,
);

test("a missing plugin has an install command in non-interactive mode", async () => {
  await using site = await fixture();
  await site.manifest(`requires:
  plugins:
    - "@fixture/missing"
`);
  await site.file("README", "Do not write until the requirement is met.");
  const result = await site.run(1, "create", site.destination, "--yes");
  expect(result.error).toMatchObject({
    _tag: "TemplateRequirementError",
    remediation: "Run lando plugin:add @fixture/missing and retry.",
  });
  await expect(stat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

test("inherits, scopes, and overrides nested instance names independently of the root folder", async () => {
  await using site = await fixture();
  const child = join(site.root, "starter/child");
  await mkdir(join(child, "files"), { recursive: true });
  await writeFile(
    join(child, "template.yml"),
    `id: child
title: Child
description: Nested instance fixture
version: 1.0.0
lando:
  fragment:
    agentEnv: false
`,
  );
  await writeFile(join(child, "files/instance.txt.tmpl"), "{{ instance }}\n");
  await site.manifest(`steps:
  - id: same
    template: ./child
  - id: scoped
    template: ./child
    path: docs/path-default
  - id: explicit
    template: ./child
    path: extras
    instance: chosen-child
`);
  const applied = await site.run(0, "create", site.destination, "--name", "chosen-parent", "--yes");
  expect(applied.result.instance).toBe("chosen-parent");
  const expected = [
    ["instance.txt", "chosen-parent"],
    ["docs/path-default/instance.txt", "path-default"],
    ["extras/instance.txt", "chosen-child"],
  ] as const;
  expect(applied.result.lando).toEqual({
    app: "chosen-parent",
    root: ".lando.yml",
    fragments: expected.map(([, name]) => ({ path: `.lando/${name}.yml`, included: true })),
  });
  for (const [file, name] of expected) {
    expect(await readFile(join(site.destination, file), "utf8")).toBe(`${name}\n`);
    expect(await readFile(join(site.destination, ".lando", `${name}.yml`), "utf8")).toBe("agentEnv: false\n");
  }
  const root = await readFile(join(site.destination, ".lando.yml"), "utf8");
  expect(root).toContain("name: chosen-parent");
  for (const [, name] of expected)
    expect(root.match(new RegExp(`\\.lando/${name}\\.yml`, "g"))).toHaveLength(1);
}, 60_000);

test.skipIf(process.platform === "win32")(
  "accepts portable nested instance names at the terminal",
  async () => {
    await using site = await fixture();
    const child = join(site.root, "starter/child");
    await mkdir(child, { recursive: true });
    await writeFile(
      join(child, "template.yml"),
      `id: child
title: Child
description: Nested instance fixture
version: 1.0.0
lando:
  fragment:
    agentEnv: false
`,
    );
    await site.manifest(`steps:
  - id: inherited
    template: ./child
  - id: custom
    template: ./child
    path: extras
`);
    const name = "_My API.v2";
    const destination = join(site.root, name);
    let output = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn({
      cmd: [...cli, "create", "./starter", destination],
      cwd: site.root,
      env: { ...site.env, TERM: "xterm-256color", LANDO_NO_OPENTUI_PROMPTS: "1" },
      signal: AbortSignal.timeout(20_000),
      terminal: {
        rows: 30,
        cols: 100,
        data: (_terminal, data) => {
          output += decoder.decode(data, { stream: true });
        },
      },
    });
    const waitFor = async (message: string) => {
      for (let attempt = 0; attempt < 500 && proc.exitCode === null; attempt++) {
        if (output.includes(message)) return;
        await Bun.sleep(20);
      }
      throw new Error(`Missing terminal output "${message}": ${Bun.stripANSI(output)}`);
    };
    try {
      await waitFor(`Name the instance for template step inherited (default: ${name}):`);
      proc.terminal?.write("\r");
      await waitFor("Name the instance for template step custom (default: extras):");
      proc.terminal?.write("CoM1.txt\r");
      await waitFor("Enter an instance name that is a portable file name");
      await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
      proc.terminal?.write("Custom API.v2\r");
      expect(await proc.exited, Bun.stripANSI(output)).toBe(0);
      const root = await readFile(join(destination, ".lando.yml"), "utf8");
      for (const instance of [name, "Custom API.v2"]) {
        const fragment = `.lando/${instance}.yml`;
        expect(root).toContain(fragment);
        expect(await readFile(join(destination, fragment), "utf8")).toBe("agentEnv: false\n");
      }
    } finally {
      proc.terminal?.close();
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await proc.exited;
    }
  },
  30_000,
);

test("shares a default instance through files-only steps and refuses colliding fragment paths", async () => {
  await using site = await fixture();
  const wrapper = join(site.root, "starter/wrapper");
  const child = join(wrapper, "child");
  await mkdir(join(child, "files"), { recursive: true });
  await writeFile(
    join(wrapper, "template.yml"),
    `id: wrapper
title: Wrapper
description: Apply a local child in this destination.
version: 1.0.0
steps:
  - id: child
    template: ./child
`,
  );
  const childManifest = `id: child
title: Child
description: Write the inherited instance.
version: 1.0.0
`;
  await writeFile(join(child, "template.yml"), childManifest);
  await writeFile(join(child, "files/instance.txt.tmpl"), "{{ instance }}");
  await site.manifest(`lando:
  fragment:
    agentEnv: false
steps:
  - lando: true
  - id: wrapper
    template: ./wrapper
`);
  const applied = await site.run(0, "create", site.destination, "--name", "shared", "--yes");
  expect(await readFile(join(site.destination, "instance.txt"), "utf8")).toBe("shared");
  expect(applied.result.lando).toEqual({
    app: "shared",
    root: ".lando.yml",
    fragments: [{ path: ".lando/shared.yml", included: true }],
  });

  await writeFile(
    join(child, "template.yml"),
    `${childManifest}
lando:
  fragment:
    agentEnv: false
`,
  );
  const other = join(site.root, "fragment-conflict");
  const collision = await site.run(1, "create", other, "--name", "shared", "--yes");
  expect(collision.error).toMatchObject({ _tag: "TemplateConflictError", path: ".lando/shared.yml" });
  await expect(lstat(other)).rejects.toMatchObject({ code: "ENOENT" });

  await site.manifest(`steps:
  - id: lower
    template: ./wrapper
    path: lower/shared
  - id: upper
    template: ./wrapper
    path: upper/Shared
`);
  const caseCollision = await site.run(1, "create", other, "--yes");
  expect(caseCollision.error).toMatchObject({
    _tag: "TemplateConflictError",
    path: ".lando/Shared.yml",
  });
  await expect(lstat(other)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

test("resolves requirement identity before rejecting self or cyclic local dependencies", async () => {
  await using site = await fixture();
  const manifest = (id: string, dependency: string) => `id: ${id}
title: Requirement fixture
description: Check resolved requirement identity.
version: 1.0.0
requires:
  templates:
    - ${dependency}
`;
  const starter = join(site.root, "starter");
  const rootManifest = join(starter, "template.yml");
  await writeFile(rootManifest, manifest("drupal-module", "drupal-module"));
  const created = await site.run(0, "create", site.destination, "--yes");
  expect(created.result.steps[0]).toMatchObject({ id: "require-drupal-module", status: "completed" });
  expect(await readFile(join(site.destination, "site_news.info.yml"), "utf8")).toContain("type: module");

  await mkdir(join(starter, "dependency"));
  await writeFile(join(starter, "dependency/template.yml"), manifest("dependency", "../"));
  const other = join(site.root, "requirement-conflict");
  for (const dependency of ["./dependency/..", "./dependency"]) {
    await writeFile(rootManifest, manifest("drupal-module", dependency));
    const refused = await site.run(1, "create", other, "--yes");
    expect(refused.error).toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("applications cannot form a cycle"),
    });
    await expect(lstat(other)).rejects.toMatchObject({ code: "ENOENT" });
  }
}, 60_000);

test("composes local ancestors, replaces declarations by name, and drops inherited entries", async () => {
  await using site = await fixture();
  const middle = join(site.root, "starter/middle");
  const base = join(middle, "base");
  await mkdir(join(base, "files"), { recursive: true });
  await writeFile(
    join(base, "template.yml"),
    `id: base
title: Base
description: Base template
version: 1.0.0
questions:
  - name: title
    type: text
    message: Site title
    default: Original
  - name: obsolete
    type: confirm
    message: Old setting
    default: false
values:
  label: "{{ answers.title }}"
rules:
  - match: '*.tmpl'
    render: false
merges:
  - path: config.json
    format: json
    set:
      value: original
steps:
  - id: base-files
    files: {}
  - id: ready
    message: Original message
`,
  );
  await writeFile(join(base, "files/base.txt.tmpl"), "{{ values.label }}");
  await writeFile(
    join(middle, "template.yml"),
    `id: middle
title: Middle
description: Refine the base
version: 1.0.0
extends: ./base
questions:
  - name: obsolete
    drop: true
`,
  );
  await site.manifest(`extends: ./middle
questions:
  - name: title
    type: text
    message: Team title
    default: Team
rules:
  - match: '*.tmpl'
    drop: true
merges:
  - path: config.json
    format: json
    set:
      value: updated
steps:
  - id: own
    after: base-files
    files: {}
  - id: ready
    message: Updated message
`);
  await site.file("team.txt.tmpl", "{{ answers.title }}");
  const described = await site.run(0, "create", "--describe");
  expect(described.result).toMatchObject({ extends: { id: "middle", source: "local" } });
  const localText = await runCaptured([...cli, "create", "./starter", "--describe"], site.root, site.env);
  expect(localText.exitCode, localText.stderr).toBe(0);
  expect(localText.stdout).toContain("Extends local template: middle");
  expect(described.result.questions.map(({ name }: { name: string }) => name)).toEqual(["title"]);
  const applied = await site.run(0, "create", site.destination, "--yes");
  expect(applied.result.steps.map(({ id }: { id: string }) => id)).toEqual(["base-files", "own", "ready"]);
  expect(applied.result.messages).toEqual(["Updated message"]);
  expect(await readFile(join(site.destination, "base.txt"), "utf8")).toBe("Team");
  expect(await readFile(join(site.destination, "team.txt"), "utf8")).toBe("Team");
  expect(await Bun.file(join(site.destination, "config.json")).json()).toEqual({ value: "updated" });
}, 90_000);

test("prepares a Landofile from an inline recipe", async () => {
  await using site = await fixture();
  await site.manifest(`lando:
  recipe:
    id: inline-api
    title: Inline API
    description: Define a small Node service.
    version: 1.0.0
    config:
      runtime: 4
      services:
        api:
          type: node:lts
`);
  const created = await site.run(0, "create", site.destination, "--yes");
  expect(created.result.files.map(({ path }: { path: string }) => path)).toEqual([".lando.yml"]);
  const root = join(site.destination, ".lando.yml");
  const recipe = await readFile(root, "utf8");
  expect(recipe).toContain("id: inline-api");
  expect(recipe).toContain("type: node:lts");
}, 60_000);

test("replaces inherited recipe questions while preparing a Rails template", async () => {
  await using site = await fixture();
  const parent = join(site.root, "starter", "base");
  await mkdir(parent);
  const parentManifest = `id: base-api
title: Base API
description: Base with a different recipe
version: 1.0.0
questions:
  - name: label
    type: text
    message: Project label
    default: Fixture
lando:
  recipe: node-api
`;
  await writeFile(join(parent, "template.yml"), parentManifest);
  const declaration = `extends: ./base
target: either
questions:
  - name: storage
    type: select
    message: Rails storage
    choices: [postgres, sqlite]
    default: postgres
lando:
  recipe: rails
  options:
    database: "{{ answers.storage }}"
  fragment:
    agentEnv: false
`;
  await site.manifest(declaration);
  const description = await site.run(0, "templates:describe");
  expect(description.result.questions.map(({ name }: { name: string }) => name)).toEqual([
    "label",
    "storage",
  ]);
  const args = ["create", site.destination, "--name", "rails-demo", "--storage=sqlite", "--yes"] as const;
  const preview = await site.run(0, ...args, "--dry-run");
  await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
  const created = await site.run(0, ...args);
  expect(created.result.files).toEqual(preview.result.files);
  expect(created.result.started).toBe(false);
  const root = join(site.destination, ".lando.yml");
  const before = await readFile(root, "utf8");
  expect(before).toContain("recipeId: rails");
  expect(before).toContain("database: sqlite");
  expect(before).toContain("storage/development.sqlite3");
  const untouched = join(site.root, "untouched");
  await site.manifest(`extends: ./base
questions:
  - name: framework
    type: text
    message: Must map inherited recipe options explicitly
`);
  const inheritedConflict = await site.run(1, "create", untouched, "--yes", "--dry-run");
  expect(inheritedConflict.error).toMatchObject({
    _tag: "TemplateManifestError",
    message: expect.stringContaining("question framework conflicts"),
  });
  await writeFile(
    join(parent, "template.yml"),
    `${parentManifest.replace("name: label", "name: database")}  options:\n    database: none\n`,
  );
  await site.runFor(0, "templates:describe", "./starter/base");
  const unmapped = declaration.replace('  options:\n    database: "{{ answers.storage }}"\n', "");
  await site.manifest(unmapped);
  const replacementConflict = await site.run(1, "create", untouched, "--yes", "--dry-run");
  expect(replacementConflict.error).toMatchObject({
    _tag: "TemplateManifestError",
    message: expect.stringContaining("question database conflicts"),
  });
  await site.manifest(unmapped.replace("questions:\n", "questions:\n  - name: database\n    drop: true\n"));
  const dropped = await site.run(0, "templates:describe");
  expect(dropped.result.questions.find(({ name }: { name: string }) => name === "database")).toMatchObject({
    choices: ["postgres", "sqlite"],
  });
  await expect(lstat(untouched)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

test("keeps a required fragment while preparing the inherited starter recipe", async () => {
  await using site = await fixture();
  const base = join(site.root, "starter/base");
  const addon = join(base, "addon");
  await mkdir(addon, { recursive: true });
  await site.manifest("extends: ./base\n");
  await writeFile(
    join(base, "template.yml"),
    `id: base
title: Base API
description: Node API using an explicit addon.
version: 1.0.0
requires:
  templates:
    - ./addon
lando:
  recipe: node-api
  options:
    database: none
`,
  );
  await writeFile(
    join(addon, "template.yml"),
    `id: addon
title: Addon
description: Add provider-free configuration.
version: 1.0.0
lando:
  fragment:
    agentEnv: false
`,
  );
  await site.run(0, "create", site.destination, "--yes");
  const root = await readFile(join(site.destination, ".lando.yml"), "utf8");
  expect(root).toContain("recipeId: node-api");
  expect(root).toContain(".lando/require-1.yml");
  expect(await readFile(join(site.destination, ".lando/require-1.yml"), "utf8")).toContain("agentEnv: false");
}, 60_000);

test("inherits requirement fields and resolves template lists at the declaring layer", async () => {
  await using site = await fixture();
  const starter = join(site.root, "starter");
  const mid = join(starter, "mid");
  const base = join(mid, "base");
  const writeManifest = (directory: string, id: string, body: string) =>
    writeFile(
      join(directory, "template.yml"),
      `id: ${id}\ntitle: Fixture\ndescription: Inherited requirement fixture\nversion: 1.0.0\n${body}`,
    );
  const sources = [
    [join(base, "dependency"), "base-dependency", "base"],
    [join(mid, "dependency"), "mid-dependency", "middle"],
    [join(starter, "dependency"), "root-dependency", "root"],
  ] as const;
  for (const [directory, id, contents] of sources) {
    await mkdir(join(directory, "files"), { recursive: true });
    await writeManifest(directory, id, "");
    await writeFile(join(directory, "files/dependency.txt"), contents);
  }
  await writeManifest(base, "base", "requires:\n  templates: [./dependency]\n");
  const middle = "extends: ./base\nrequires:\n  lando: '*'\n";
  await writeManifest(mid, "mid", middle);
  await site.manifest("extends: ./mid\n");
  await site.run(0, "create", site.destination, "--yes");
  expect(await readFile(join(site.destination, "dependency.txt"), "utf8")).toBe("base");

  await writeManifest(mid, "mid", `${middle}  templates: [./dependency]\n`);
  await site.manifest("extends: ./mid\nrequires:\n  plugins: ['@fixture/missing']\n");
  expect((await site.run(0, "templates:describe")).result.requires).toEqual({
    lando: "*",
    templates: ["./dependency"],
    plugins: ["@fixture/missing"],
  });
  const middleDestination = join(site.root, "middle");
  const missing = await site.run(1, "create", middleDestination, "--yes");
  expect(missing.error._tag).toBe("TemplateRequirementError");
  await expect(lstat(middleDestination)).rejects.toMatchObject({ code: "ENOENT" });
  await site.manifest("extends: ./mid\n");
  await site.run(0, "create", middleDestination, "--yes");
  expect(await readFile(join(middleDestination, "dependency.txt"), "utf8")).toBe("middle");

  await site.manifest("extends: ./mid\nrequires:\n  templates: [./dependency]\n");
  const rootDestination = join(site.root, "replacement");
  await site.run(0, "create", rootDestination, "--yes");
  expect(await readFile(join(rootDestination, "dependency.txt"), "utf8")).toBe("root");
  expect((await site.run(0, "templates:describe")).result.requires).toEqual({
    lando: "*",
    templates: ["./dependency"],
  });
}, 60_000);

test("ordinary file steps cannot replace a generated Lando fragment", async () => {
  await using site = await fixture();
  await site.manifest(`lando:
  fragment:
    agentEnv: false
steps:
  - lando: true
  - files: {}
rules:
  - match: .lando/site-news.yml
    replace: true
`);
  await mkdir(join(site.root, "starter/files/.lando"));
  await site.file(
    ".lando/site-news.yml",
    'tooling:\n  unsafe:\n    service: ":host"\n    cmd: echo fixture\n',
  );
  const result = await site.run(1, "create", site.destination, "--yes");
  expect(result.error._tag).toBe("TemplateConflictError");
  await expect(stat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

test("writes evaluated answer text as a Landofile literal", async () => {
  await using site = await fixture();
  await site.manifest(`questions:
  - name: label
    type: text
    message: Label
lando:
  fragment:
    services:
      app:
        type: node:lts
        environment:
          LABEL: "{{ answers.label }}"
`);
  const label = "{{ env.FIXTURE_LABEL }}";
  await site.run(0, "create", site.destination, "--answer", `label=${label}`);
  const result = await runCaptured(
    [...cli, "app:config", "get", "services.app.environment.LABEL", "--source=resolved", "--format=json"],
    site.destination,
    { ...site.env, FIXTURE_LABEL: "would-be-expanded" },
  );
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).result.value).toBe(label);
}, 60_000);

async function inspectProtectedFixture(site: Pick<Awaited<ReturnType<typeof fixture>>, "root" | "env">) {
  const command = [process.execPath, resolve(import.meta.dir, "fixtures/protected-inspect-run.ts")];
  const result = await runCaptured(command, site.root, site.env);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}

test
  .skipIf(process.platform !== "linux" || process.arch !== "x64" || suppliedBinary !== undefined)
  .each(["render", "merge"] as const)(
  "publishes a masked fresh local fixture and previews only its structure (%s)",
  async (action) => {
    const projections = [];
    const applied = [];
    const fixtureCli = [process.execPath, resolve(import.meta.dir, "fixtures/protected-create-cli.ts")];
    for (const marker of ["inert-short", "inert-considerably-longer-fixture"]) {
      await using site = await fixture();
      if (action === "merge" && marker === "inert-short") {
        const ordinary = await runCaptured([...cli, "inspect-held-run"], site.root, site.env);
        expect(ordinary.exitCode).not.toBe(0);
        expect(await inspectProtectedFixture(site)).toEqual({ status: "unknown" });
        await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(lstat(site.dataRoot)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await mkdir(site.destination);
      if (action === "merge" && marker === "inert-short") {
        expect(await inspectProtectedFixture(site)).toEqual({ status: "unknown" });
        expect(await readdir(site.destination)).toEqual([]);
        await expect(lstat(site.dataRoot)).rejects.toMatchObject({ code: "ENOENT" });
      }
      const questions = `questions:
  - name: token
    type: secret
    message: Enter fixture value
`;
      const merge = `merges:
  - path: token.private
    format: text
    block: "{{ answers.token }}"
    secret: true
`;
      if (action === "merge") {
        await site.file("token.private", "fixture header\n");
        await site.manifest(questions + merge);
      } else {
        await site.file("token.private.tmpl", "{{ answers.token }}\n");
        await site.manifest(
          questions +
            `rules:
  - match: token.private.tmpl
    secret: true
`,
        );
      }
      const expected =
        action === "merge"
          ? `fixture header\n# >>> lando:starter:site-news >>>\n${marker}\n# <<< lando:starter:site-news <<<\n`
          : `${marker}\n`;
      const git = Bun.spawnSync(["git", "init", "--quiet", "--template="], {
        cwd: site.root,
        env: {
          PATH: process.env.PATH,
          HOME: site.root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      });
      expect(git.exitCode).toBe(0);
      await writeFile(join(site.root, ".gitignore"), "/site-news/token.private\n");
      const env = site.env;
      const formerActivationEnv = {
        ...env,
        NODE_ENV: "test",
        LANDO_INTERNAL_PROTECTED_CREATE_FIXTURE_ROOT: site.destination,
      };
      const args = ["create", "./starter", "site-news"];
      const ordinary = await runCaptured(
        [...cli, ...args, "--interactive", "--format=json"],
        site.root,
        formerActivationEnv,
      );
      expect(JSON.parse(ordinary.stdout).ok).toBe(false);
      expect(ordinary.stdout + ordinary.stderr).not.toContain("Enter fixture value");
      expect(await readdir(site.destination)).toEqual([]);
      if (action === "merge") {
        await site.manifest(merge.replace("{{ answers.token }}", "inert marked block"));
        const markedOnly = await runCaptured([...cli, ...args, "--format=json"], site.root, env);
        expect(JSON.parse(markedOnly.stdout).error._tag).toBe("TemplatePolicyError");
        expect(await readdir(site.destination)).toEqual([]);
        await site.manifest(questions + merge);
      }
      for (const denied of [
        [...args, "--answer", "token=inert-argv-sentinel"],
        [...args, "--answers", "not-read.yml"],
        [...args, "--no-interactive"],
      ]) {
        const refusal = await runCaptured([...fixtureCli, ...denied, "--format=json"], site.root, env);
        expect(JSON.parse(refusal.stdout).ok).toBe(false);
        expect(refusal.stdout + refusal.stderr).not.toContain("inert-argv-sentinel");
        expect(await readdir(site.destination)).toEqual([]);
      }
      await writeFile(join(site.root, ".gitignore"), "/site-news/*\n!/site-news/token.private\n");
      const negated = await runCaptured(
        [...fixtureCli, ...args, "--dry-run", "--format=json"],
        site.root,
        env,
      );
      expect(JSON.parse(negated.stdout).ok).toBe(false);
      expect(await readdir(site.destination)).toEqual([]);
      await writeFile(join(site.root, ".gitignore"), "/site-news/token.private\n");
      if (action === "merge") {
        for (const unsupported of [
          merge.replace("path: token.private", "path: other.private"),
          merge.replace(
            'format: text\n    block: "{{ answers.token }}"',
            'format: json\n    set: { key: "{{ answers.token }}" }',
          ),
        ]) {
          await site.manifest(questions + unsupported);
          const refused = await runCaptured(
            [...fixtureCli, ...args, "--dry-run", "--format=json"],
            site.root,
            env,
          );
          expect(JSON.parse(refused.stdout).ok).toBe(false);
          expect(await readdir(site.destination)).toEqual([]);
        }
        await site.manifest(questions + merge);
      }
      const occupant = join(site.destination, "token.private");
      await writeFile(occupant, "inert unrelated occupant", { mode: 0o640 });
      const before = await lstat(occupant);
      const occupied = await runCaptured([...fixtureCli, ...args, "--format=json"], site.root, env);
      expect(JSON.parse(occupied.stdout).ok).toBe(false);
      expect(await lstat(occupant)).toMatchObject({ ino: before.ino, mode: before.mode });
      expect(await readFile(occupant, "utf8")).toBe("inert unrelated occupant");
      await rm(occupant);
      const desc = await runCaptured([...fixtureCli, ...args, "--describe", "--format=json"], site.root, env);
      expect(JSON.parse(desc.stdout).ok, desc.stdout + desc.stderr).toBe(true);
      expect(JSON.parse(desc.stdout).result.questions).toEqual([
        { name: "token", address: "token", type: "secret", message: "Enter fixture value" },
      ]);
      const preview = await runCaptured(
        [...fixtureCli, ...args, "--dry-run", "--format=json"],
        site.root,
        env,
      );
      expect(preview.exitCode, preview.stdout + preview.stderr).toBe(0);
      expect(JSON.parse(preview.stdout).result.files).toEqual([
        { path: "token.private", action, secret: true, mode: "0600", replaced: false },
      ]);
      expect(preview.stdout + preview.stderr).not.toContain("Enter fixture value");
      expect(await readdir(site.destination)).toEqual([]);

      if (marker === "inert-considerably-longer-fixture") {
        await rm(site.destination, { recursive: true });
        const missingPreview = await runCaptured(
          [...fixtureCli, ...args, "--dry-run", "--format=json"],
          site.root,
          env,
        );
        expect(JSON.parse(missingPreview.stdout).result.files).toEqual(
          JSON.parse(preview.stdout).result.files,
        );
        await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
      }
      let output = "";
      const decoder = new TextDecoder();
      const child = Bun.spawn({
        cmd: [
          "bash",
          "-c",
          'exec "$@" > result.json',
          "fixture",
          ...fixtureCli,
          ...args,
          "--interactive",
          "--format=json",
        ],
        cwd: site.root,
        env: {
          ...env,
          TERM: "xterm-256color",
          LANDO_NO_OPENTUI_PROMPTS: "1",
          LANDO_TEST_CAPTURE_PROTECTED_EVENTS: "1",
        },
        signal: AbortSignal.timeout(20_000),
        terminal: {
          data: (_terminal, data) => {
            output += decoder.decode(data, { stream: true });
          },
        },
      });
      try {
        for (
          let index = 0;
          index < 400 && child.exitCode === null && !output.includes("Enter fixture value");
          index++
        )
          await Bun.sleep(20);
        expect(output).toContain("Enter fixture value");
        child.terminal?.write(`${marker}\r`);
        expect(await child.exited, Bun.stripANSI(output)).toBe(0);
        expect(output).not.toContain(marker);
      } finally {
        if (child.exitCode === null) child.kill();
        child.terminal?.close();
      }
      const outputPath = join(site.destination, "token.private");
      expect(await readdir(site.destination)).toEqual(["token.private"]);
      expect(await readFile(outputPath, "utf8")).toBe(expected);
      expect((await lstat(outputPath)).mode & 0o777).toBe(0o600);
      const journalPath = join(
        site.dataRoot,
        "template-runs",
        appIdentityKey("owner", site.destination),
        "journal.json",
      );
      const journal = await readFile(journalPath, "utf8");
      if (action === "merge") {
        const original = await lstat(outputPath);
        expect(await inspectProtectedFixture(site)).toEqual({
          status: "settled",
          output: "receipt-matches-observation",
        });
        expect(await lstat(outputPath)).toMatchObject({ ino: original.ino, mode: original.mode });
        expect(await readdir(site.destination)).toEqual(["token.private"]);
        expect(await readFile(journalPath, "utf8")).toBe(journal);
      }
      const machine = await readFile(join(site.root, "result.json"), "utf8");
      const result = JSON.parse(machine);
      expect(result.ok, machine).toBe(true);
      expect(result.result.status).toBe("created");
      expect(result.result.files).toEqual(JSON.parse(preview.stdout).result.files);
      const logs = await Promise.all(
        Array.from(new Bun.Glob("cache/logs/**/*").scanSync({ cwd: site.root, onlyFiles: true })).map(
          (path) => readFile(join(site.root, path), "utf8"),
        ),
      );
      const events = await readFile(join(site.root, "fixture-events.ndjson"), "utf8");
      expect(
        events
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)).length,
      ).toBeGreaterThan(0);
      expect(Array.isArray(result.warnings)).toBe(true);
      for (const surface of [machine, output, journal, events, ...logs]) {
        expect(surface).not.toContain(marker);
        expect(surface).not.toContain(sha256Hex(expected));
        expect(surface).not.toContain("byteLength");
      }
      applied.push({ ...result.result, destination: "<fixture-root>" });
      projections.push(JSON.parse(preview.stdout).result.files);
    }
    expect(projections[0]).toEqual(projections[1]);
    expect(applied[0]).toEqual(applied[1]);
  },
  90_000,
);

test.skipIf(process.platform !== "linux" || process.arch !== "x64" || suppliedBinary !== undefined).each([
  ["render", "before-link"],
  ["render", "after-link"],
  ["render", "before-root"],
  ["render", "after-root"],
  ["render", "destination-appeared"],
  ["merge", "before-link"],
  ["merge", "after-link"],
] as const)(
  "holds an interrupted protected CLI publication (%s, %s)",
  async (action, point) => {
    await using site = await fixture();
    const appeared = point === "destination-appeared";
    if (!appeared && !point.endsWith("-root")) await mkdir(site.destination);
    const questions = `questions:
  - name: token
    type: secret
    message: Enter fixture value
`;
    if (action === "merge") {
      await site.manifest(
        questions +
          `merges:
  - path: token.private
    format: text
    block: "{{ answers.token }}"
    secret: true
`,
      );
      await site.file("token.private", "fixture header\n");
    } else {
      await site.manifest(
        questions +
          `rules:
  - match: token.private.tmpl
    secret: true
`,
      );
      await site.file("token.private.tmpl", "{{ answers.token }}\n");
    }
    const git = Bun.spawnSync(["git", "init", "--quiet", "--template="], {
      cwd: site.root,
      env: {
        PATH: process.env.PATH,
        HOME: site.root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    expect(git.exitCode).toBe(0);
    await writeFile(join(site.root, ".gitignore"), "/site-news/token.private\n");
    const fixtureCli = [process.execPath, resolve(import.meta.dir, "fixtures/protected-create-cli.ts")];
    const args = ["create", "./starter", "site-news"];
    const env = {
      ...site.env,
      TERM: "xterm-256color",
      LANDO_NO_OPENTUI_PROMPTS: "1",
      ...(action === "merge" ? { LANDO_TEST_CAPTURE_PROTECTED_EVENTS: "1" } : {}),
    };
    const marker = "synthetic-interruption-marker";
    const expected =
      action === "merge"
        ? `fixture header\n# >>> lando:starter:site-news >>>\n${marker}\n# <<< lando:starter:site-news <<<\n`
        : `${marker}\n`;
    const path = join(site.destination, "token.private");
    const journalPath = join(
      site.dataRoot,
      "template-runs",
      appIdentityKey("owner", site.destination),
      "journal.json",
    );
    let output = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn({
      cmd: [...fixtureCli, ...args],
      cwd: site.root,
      env: { ...env, LANDO_TEST_PROTECTED_INTERRUPT: point },
      signal: AbortSignal.timeout(25_000),
      terminal: {
        data: (_terminal, data) => {
          output += decoder.decode(data, { stream: true });
        },
      },
    });
    try {
      for (let n = 0; n < 400 && child.exitCode === null && !output.includes("Enter fixture value"); n++)
        await Bun.sleep(20);
      expect(output).toContain("Enter fixture value");
      if (appeared) {
        await mkdir(site.destination);
        await writeFile(path, "inert unrelated occupant", { mode: 0o640 });
      }
      const occupant = appeared ? await lstat(path) : undefined;
      child.terminal?.write(`${marker}\r`);
      const exit = await child.exited;
      if (occupant !== undefined) {
        expect(exit).toBe(1);
        expect(await lstat(path)).toMatchObject({ ino: occupant.ino, mode: occupant.mode });
        expect(await readFile(path, "utf8")).toBe("inert unrelated occupant");
        const retained = await readFile(journalPath, "utf8");
        expect(JSON.parse(retained).data).toMatchObject({
          protectedStart: "files-v1",
          revision: 0,
          state: { phase: "planned" },
        });
        expect(retained).not.toContain(marker);
        expect(output).not.toContain(marker);
        expect(await inspectProtectedFixture(site)).toEqual({ status: "held", output: "unknown" });
        expect(await readFile(journalPath, "utf8")).toBe(retained);
        expect(await lstat(path)).toMatchObject({ ino: occupant.ino, mode: occupant.mode });
        return;
      }
      expect(child.signalCode).toBe("SIGKILL");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      child.terminal?.close();
    }
    const before = await readFile(journalPath, "utf8");
    const held = JSON.parse(before).data;
    expect(held).toMatchObject(
      point.endsWith("-root")
        ? { protectedStart: "files-v1", protectedRoot: expect.any(Object), state: { phase: "planned" } }
        : {
            protectedStart: "files-v1",
            state: { phase: "running", protectedCreate: { leaf: "token.private" } },
          },
    );
    expect(held).not.toHaveProperty("protectedCompletion");
    const visible = point === "after-link";
    const checkDestination = async () => {
      if (point === "before-root")
        await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readdir(site.destination)).toEqual(visible ? ["token.private"] : []);
    };
    await checkDestination();
    const inode = visible ? await lstat(path) : undefined;
    if (inode !== undefined) {
      expect(inode.mode & 0o777).toBe(0o600);
      expect(await readFile(path, "utf8")).toBe(expected);
    }
    if (action === "merge") {
      expect(await inspectProtectedFixture(site)).toEqual({
        status: "held",
        output: visible ? "present" : "missing",
      });
      expect(await readFile(journalPath, "utf8")).toBe(before);
      await checkDestination();
      if (inode !== undefined) expect(await lstat(path)).toMatchObject({ ino: inode.ino, mode: inode.mode });
    }
    let retryOutput = "";
    const retry = Bun.spawn({
      cmd: [...fixtureCli, ...args],
      cwd: site.root,
      env,
      signal: AbortSignal.timeout(15_000),
      terminal: {
        data: (_terminal, data) => {
          retryOutput += new TextDecoder().decode(data);
        },
      },
    });
    try {
      expect(await retry.exited).toBe(1);
      expect(retryOutput).not.toContain("Enter fixture value");
    } finally {
      if (retry.exitCode === null && retry.signalCode === null) retry.kill();
      retry.terminal?.close();
    }
    expect(await readFile(journalPath, "utf8")).toBe(before);
    const surfaces = [before, output, retryOutput];
    if (action === "merge") {
      const events = await readFile(join(site.root, "fixture-events.ndjson"), "utf8");
      expect(events.trim()).not.toBe("");
      surfaces.push(events);
      for (const log of new Bun.Glob("cache/logs/**/*").scanSync({ cwd: site.root, onlyFiles: true }))
        surfaces.push(await readFile(join(site.root, log), "utf8"));
    }
    const digest = sha256Hex(expected);
    for (const surface of surfaces) {
      expect(surface).not.toContain(marker);
      expect(surface).not.toContain(digest);
      expect(surface).not.toContain("byteLength");
    }
    await checkDestination();
    if (inode !== undefined) {
      expect(await lstat(path)).toMatchObject({ ino: inode.ino, mode: inode.mode });
      expect(await readFile(path, "utf8")).toBe(expected);
    }
  },
  45_000,
);
