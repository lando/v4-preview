import { describe, expect, test } from "bun:test";
import {
  chmod,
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
import { join, resolve } from "node:path";
import { BATCH_JOURNAL_KEY } from "@lando/managed-file/batch-journal";
import { managedStateDirForRoot } from "@lando/managed-file/publish";
import { sha256Hex } from "@lando/sdk/digest";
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

  const conflict = (path: string) => ({
    _tag: "TemplateConflictError",
    path,
    message: `Template output conflicts with ${path}.`,
    remediation: "Choose another destination or change the template.",
  });
  const described = await site.run(0, "create", "site-news", "--describe");
  expect(described.result).toMatchObject({ id: "starter", title: "Starter" });
  const validated = await site.run(1, "templates:validate", "site-news", "--no-interactive");
  expect(validated.error).toMatchObject(conflict(site.destination));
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
  // An unrelated occupant makes this a conflict even though the transaction only staged files.
  await writeFile(join(staged, "unrelated.txt"), "keep staged destination occupied");
  const stagedFiles = await snapshot(staged);
  const stagedPrivateState = await snapshot(stagingState);
  const stagedResult = await site.run(1, "create", "staging-only", "--dry-run", "--no-interactive");
  expect(stagedResult.error).toMatchObject(conflict(staged));
  expect(await snapshot(staged)).toEqual(stagedFiles);
  expect(await snapshot(stagingState)).toEqual(stagedPrivateState);

  const occupied = join(site.root, "ordinary-conflict");
  await mkdir(occupied);
  await writeFile(join(occupied, "keep.txt"), "keep me");
  const before = await snapshot(occupied);
  const result = await site.run(1, "create", "ordinary-conflict", "--no-interactive");
  expect(result.error).toMatchObject(conflict(occupied));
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
    expect(described.result.extends).toBe("drupal-module");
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
    ["before: site-files\n    id: site-files", "must be unique"],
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
    ["missing parent", "extends: no-such-bundled-template", "No bundled parent template is named"],
    ["local parent", "extends: ./other", "Expected one bundled template ID"],
    ["multiple parents", "extends: [drupal-module, another]", "extends:"],
    ["omitted file step", "extends: drupal-module\nsteps:\n  - message: Ready", "explicit files step"],
    [
      "placement",
      "extends: drupal-module\nsteps:\n  - files: {}\n    before: scaffold",
      "The bundled parent has no explicitly named steps.",
    ],
    ["override", "extends: drupal-module\nquestions: []\nsteps:\n  - files: {}", "Remove child questions"],
    ["checks", "extends: drupal-module\nchecks: []\nsteps:\n  - files: {}", "Remove child checks"],
    [
      "requires",
      "extends: drupal-module\nrequires:\n  lando: '^4'\nsteps:\n  - files: {}",
      "Remove child requires",
    ],
    [
      "merge",
      "extends: drupal-module\nmerges:\n  - path: package.json\n    format: json\n    set: {}\nsteps:\n  - files: {}",
      "Remove child merges",
    ],
    [
      "replacement",
      "extends: drupal-module\nrules:\n  - match: '*.yml*'\n    replace: true\nsteps:\n  - files: {}",
      "Remove child rules",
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
    expect(occupied.error).toMatchObject({ _tag: "TemplateConflictError" });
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

  test("checks the destination before questions and refuses add even for an empty directory", async () => {
    await using site = await fixture();
    await site.manifest(`target: either
questions:
  - name: required
    type: text
    message: Required?
`);
    await site.file("README", "new");
    expect((await site.run(1, "templates:validate", "site-news", "--add", "--yes")).error._tag).toBe(
      "TemplateTargetError",
    );
    expect((await site.run(1, "create", "site-news", "--add", "--yes")).error._tag).toBe(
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
    for (const command of ["templates:validate", "create"]) {
      expect((await site.run(1, command, "site-news", "--yes")).error._tag).toBe("TemplateConflictError");
    }
    await site.manifest(`target: new
merges:
  - path: package.json
    format: json
    set:
      enabled: true
`);
    expect((await site.run(1, "create", "site-news", "--yes")).error._tag).toBe("TemplateConflictError");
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

  test("validates merge paths before applying a conditional files step", async () => {
    await using site = await fixture();
    const manifest = (path: string) => `questions:
  - name: enabled
    type: confirm
    message: Include settings?
    default: false
steps:
  - id: settings
    when: "{{ answers.enabled }}"
    files: {}
merges:
  - path: ${JSON.stringify(path)}
    format: json
    set:
      enabled: true
`;
    await site.manifest(manifest("{{ answers.missing }}/config.json"));
    const described = await site.run(1, "templates:describe");
    expect(described.error).toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("Merge 1 path"),
    });
    for (const command of ["templates:validate", "create"]) {
      const rejected = await site.run(1, command, "site-news", "--yes");
      expect(rejected.error._tag).toBe("TemplateManifestError");
      await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await site.manifest(manifest("{{ answers.enabled ? 'settings' : '' }}/config.json"));
    await site.run(0, "templates:describe");
    const skipped = await site.run(0, "templates:validate", "site-news", "--yes");
    expect(skipped.result.files).toEqual([]);
    const planned = await site.run(0, "templates:validate", "site-news", "--yes", "--enabled");
    expect(planned.result.files).toMatchObject([{ path: "settings/config.json", action: "merge" }]);
    await expect(readdir(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await site.run(0, "create", "site-news", "--yes", "--enabled");
    expect(applied.result.files).toEqual(planned.result.files);
    expect(JSON.parse(await readFile(join(site.destination, "settings/config.json"), "utf8"))).toEqual({
      enabled: true,
    });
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
    expect(preview).toMatchObject({ id: "hugo", source: "bundled", dryRun: true, started: false });
    expect(preview.files).toEqual(
      files.map((path) => ({
        path,
        action: path === "hugo.toml" ? "render" : "copy",
        digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        replaced: false,
      })),
    );
    await expect(readdir(destination)).rejects.toMatchObject({ code: "ENOENT" });

    const created = await run(site.root, ...args);
    expect(created).toMatchObject({ dryRun: false, started: false, files: preview.files });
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
    expect(refused.error._tag).toBe("TemplateConflictError");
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
  .each(["accept", "editor failure", "default no", "no with --yes", "yaml", "json"] as const)(
  "local editor questions require consent and clean up their buffer (%s)",
  async (mode) => {
    const failed = mode === "editor failure";
    const machine = mode === "yaml" || mode === "json";
    const decline = mode === "default no" || mode === "no with --yes";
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
    await writeFile(
      editor,
      '#!/bin/sh\nset -eu\ntest "$PWD" = "$EXPECTED_CWD"\ntest ! -e site-news\n' +
        'printf "%s" "$1" > "$EDITOR_RECEIPT"\nif [ "$EDITOR_FAIL" = 1 ]; then exit 7; fi\nprintf "first line\\nsecond line\\n" > "$1"\n',
    );
    await chmod(editor, 0o700);
    const env = {
      ...site.env,
      LANDO_NO_OPENTUI_PROMPTS: "1",
      VISUAL: editor,
      EDITOR_RECEIPT: receipt,
      EXPECTED_CWD: site.root,
      EDITOR_FAIL: failed ? "1" : "0",
    };
    const args = ["create", "./starter", "site-news"];
    const preview = await runCaptured(
      [...cli, ...args, "--dry-run", "--format=json", "--notes=explicit"],
      site.root,
      env,
    );
    expect(preview.exitCode, preview.stderr).toBe(0);
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(site.destination)).rejects.toMatchObject({ code: "ENOENT" });
    let output = "";
    let confirmed = false;
    let fellBack = false;
    const outputFlags = mode === "yaml" ? ["--format=yaml"] : mode === "json" ? ["--format=json"] : [];
    const proc = Bun.spawn({
      cmd: [...cli, ...args, ...(machine || mode === "no with --yes" ? ["--yes"] : []), ...outputFlags],
      cwd: site.root,
      env,
      terminal: {
        cols: 100,
        rows: 30,
        data(terminal, data) {
          output += new TextDecoder().decode(data);
          if (!confirmed && output.includes("Open your configured editor")) {
            confirmed = true;
            terminal.write(mode === "default no" ? "\n" : decline || machine ? "n\n" : "y\n");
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
      expect(await proc.exited, output).toBe(0);
    } finally {
      clearTimeout(deadline);
      proc.terminal?.close();
    }
    expect(confirmed, output).toBe(!machine);
    expect(await Bun.file(join(site.destination, "README.md")).exists(), output).toBe(true);
    expect(fellBack).toBe(failed || decline);
    if (decline || machine) await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    else {
      const buffer = await readFile(receipt, "utf8");
      await expect(lstat(buffer)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readFile(join(site.destination, "README.md"), "utf8")).toBe(
      machine ? "machine-default" : failed || decline ? "fallback" : "first line\nsecond line\n",
    );
  },
  30_000,
);
