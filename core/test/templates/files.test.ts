import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { inspectDestination } from "../../src/templates/destination";
import { inspectTemplate, prepareTemplateFiles } from "../../src/templates/source";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-")));
  roots.push(root);
  const project = join(root, "starter");
  const files = join(project, "files");
  await mkdir(files, { recursive: true });
  await Bun.write(
    join(project, "template.yml"),
    "id: demo\ntitle: Demo\ndescription: Demo project\nversion: 1.0.0\n",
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
  for (const subdir of ["../starter", "alias", "starter"]) {
    expect(await Effect.runPromise(Effect.result(inspectTemplate(root, subdir)))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TemplatePolicyError" },
    });
  }
  for (const path of [
    root,
    join(root, "alias", "project"),
    join(root, ".git", "hooks"),
    join(root, ".lando", "scripts"),
  ]) {
    expect(await Effect.runPromise(Effect.result(inspectDestination(path)))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TemplateTargetError" },
    });
  }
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
