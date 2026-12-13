import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { managedStateDirForRoot } from "@lando/managed-file/publish";
import { runCaptured } from "./fixtures/host-execution-process.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;

async function fixture() {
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
  };
  return {
    destination,
    dataRoot,
    file: (name: string, text: string) => writeFile(join(files, name), text),
    manifest: (text: string) =>
      writeFile(
        join(starter, "template.yml"),
        `id: starter
title: Starter
description: Create a site
version: 1.0.0
${text}`,
      ),
    run: async (exit: number, command: string, ...args: string[]) => {
      const result = await runCaptured(
        [resolve(suppliedBinary ?? ""), command, "./starter", ...args, "--format=json"],
        root,
        env,
      );
      expect(result.exitCode, result.stdout + result.stderr).toBe(exit);
      return JSON.parse(result.stdout);
    },
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

describe.skipIf(suppliedBinary === undefined)("local template creation in the compiled CLI", () => {
  test("names the invalid --name flag without suggesting --add", async () => {
    await using site = await fixture();
    await site.manifest("");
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
