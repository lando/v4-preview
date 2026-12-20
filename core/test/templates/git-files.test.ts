import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { inspectDestination, verifyGitDestination } from "../../src/cli/templates/git-destination";
import { inspectTemplate, prepareTemplateFiles } from "../../src/cli/templates/git-source";
import { describeQuestions } from "../../src/cli/templates/questions";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const fixture = async (extra = "") => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-")));
  roots.push(root);
  const project = join(root, "starter");
  const files = join(project, "files");
  await mkdir(files, { recursive: true });
  await Bun.write(
    join(project, "template.yml"),
    `id: demo\ntitle: Demo\ndescription: Demo project\nversion: 1.0.0\n${extra}`,
  );
  return { root, files };
};

test.each([
  ".git/config",
  "nested/.GIT/HEAD",
  ".lando/scripts/build.bun.sh",
  ".lando.dist.yml.tmpl",
  "nested/.lando.ts",
  ".tmpl",
  "README/{{ answers.name }}",
  "app.mustache",
])("refuses unsafe or unsupported output %s before publication", async (name) => {
  const { root, files } = await fixture();
  await Bun.write(join(files, name), "unsafe");
  expect(await Effect.runPromise(Effect.result(inspectTemplate(root, "starter")))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplatePolicyError" },
  });
});

test.each(["note", "NOTE", "note/child"])("refuses a suffix collision with %s", async (name) => {
  const { root, files } = await fixture();
  await Bun.write(join(files, "note.tmpl"), "hello");
  await Bun.write(join(files, name), "hello");
  expect(await Effect.runPromise(Effect.result(inspectTemplate(root, "starter")))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateConflictError" },
  });
});

test("blocks traversal and links in the subdir, template tree, and destination", async () => {
  const { root, files } = await fixture();
  await symlink(files, join(root, "alias"), "dir");
  await symlink(root, join(files, "outside"), "dir");
  await mkdir(join(files, "child"));
  for (const subdir of ["../starter", "alias", "starter"]) {
    expect(await Effect.runPromise(Effect.result(inspectTemplate(root, subdir)))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TemplatePolicyError" },
    });
  }
  for (const path of [
    root,
    join(root, "alias", "project"),
    join(root, "alias", "child", "project"),
    join(root, ".git", "hooks"),
    join(root, ".lando", "scripts"),
  ]) {
    expect(await Effect.runPromise(Effect.result(inspectDestination(path)))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TemplateTargetError" },
    });
  }
});

test.each([
  ["empty destination", "directory", ""],
  ["nearest existing parent", "directory", "nested/project"],
  ["empty destination", "link", ""],
  ["nearest existing parent", "link", "nested/project"],
] as const)("rejects rebinding the %s to a %s after inspection", async (_anchor, replacement, suffix) => {
  const { root } = await fixture();
  const anchor = join(root, "site");
  const moved = join(root, "moved");
  await mkdir(anchor);
  const target = await Effect.runPromise(inspectDestination(join(anchor, suffix)));
  await rename(anchor, moved);
  if (replacement === "link") await symlink(moved, anchor, process.platform === "win32" ? "junction" : "dir");
  else await mkdir(anchor);

  expect(await Effect.runPromise(Effect.result(verifyGitDestination(target)))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateTargetError" },
  });
});

test("rechecks sources after inventory instead of reading through a replaced file", async () => {
  const { root, files } = await fixture();
  const path = join(files, "readme");
  await Bun.write(path, "about");
  const { inventory } = await Effect.runPromise(inspectTemplate(root, "starter"));
  await rm(path);
  await symlink(join(root, "starter", "template.yml"), path);
  expect(await Effect.runPromise(Effect.result(prepareTemplateFiles(root, inventory, {})))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplatePolicyError" },
  });
});

const encode = (text: string) => new TextEncoder().encode(text);

test.each(["", "steps:\n  - files: {}\n"])(
  "compiles the default file set and text questions (%#)",
  async (steps) => {
    const { root, files } = await fixture(
      `questions:\n  - name: title\n    type: text\n    message: Title\n    default: Welcome\n    flag: page-title\n${steps}`,
    );
    await Bun.write(join(files, "readme.tmpl"), "# {{ answers.title }}");
    const { template, inventory } = await Effect.runPromise(inspectTemplate(root, "starter"));
    expect(template.steps).toEqual([{ files: { directory: "files" } }]);
    expect(template.questions[0]?.flag).toBe("page-title");
    const output = await Effect.runPromise(
      prepareTemplateFiles(root, inventory, { answers: { title: template.questions[0]?.default } }),
    );
    expect(output).toEqual([{ path: "readme", action: "render", content: encode("# Welcome") }]);
  },
);

test.each([
  "steps:\n  - run: touch unexpected\n",
  "steps:\n  - files:\n      directory: ../outside\n",
  "steps:\n  - files:\n      directory: files\n",
  "steps:\n  - when: 'false'\n    files: {}\n",
  "steps:\n  - files: {}\n  - files: {}\n",
  "steps:\n  - message: ignored\n",
  "steps:\n  - id: module\n    template: drupal-module\n",
  "extends: drupal-module\n",
  "extends: hugo\nsteps:\n  - files: {}\n    before: site-files\n",
  "steps:\n  - files: {}\n    after: site-files\n",
  "lando:\n  recipe: lamp\n",
  'requires:\n  lando: "^4"\n',
  "checks: []\n",
  "checks:\n  - assert: '{{ true }}'\n    message: Unsupported on Git sources.\n",
  "questions:\n  - name: title\n    type: text\n    message: Title\n    flag: '{{ answers.other }}'\n",
  "questions:\n  - name: password\n    type: secret\n    message: Password\n",
  "questions:\n  - name: a\n    type: text\n    message: First\n  - name: a\n    type: text\n    message: Second\n",
  "target: existing\n",
  "version: 1.2.3\n",
  "__proto__: {}\n",
])("rejects unsupported or ambiguous manifest content: %s", async (extra) => {
  const { root, files } = await fixture(extra);
  await Bun.write(join(files, "readme"), "starter");
  expect(await Effect.runPromise(Effect.result(inspectTemplate(root, "starter")))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateManifestError" },
  });
});

test("rejects aliases that compete for the same template flag", async () => {
  const { root, files } = await fixture(`questions:
  - name: title
    type: text
    message: Title
  - name: subtitle
    type: text
    message: Subtitle
    flag: title
`);
  await Bun.write(join(files, "readme"), "starter");
  const { template } = await Effect.runPromise(inspectTemplate(root, "starter"));
  expect(await Effect.runPromise(Effect.result(describeQuestions(template.questions)))).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "TemplateManifestError",
      issues: [{ path: [], message: "Duplicate question flag --title." }],
    },
  });
});

test.each([
  encode("{{ env.HOME }}"),
  encode('{{ fs.exists("input.txt") }}'),
  encode("{{ unknown }}"),
  new Uint8Array([0xff]),
])(
  "does not interpolate host data, invent missing values, or silently repair invalid UTF-8 (%#)",
  async (input) => {
    const { root, files } = await fixture();
    await Bun.write(join(files, "readme.tmpl"), input);
    const { inventory } = await Effect.runPromise(inspectTemplate(root, "starter"));
    const result = await Effect.runPromise(Effect.result(prepareTemplateFiles(root, inventory, {})));
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateManifestError" } });
  },
);
