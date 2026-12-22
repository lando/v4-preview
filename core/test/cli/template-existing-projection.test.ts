import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { type Output, checkOutput, loadTemplate } from "../../src/cli/templates/files.ts";
import { inspectLandoCandidate } from "../../src/cli/templates/lando-candidate.ts";
import { planLandoPart, validateFinalLandoOutputs } from "../../src/cli/templates/lando-part.ts";

test("projects successive named fragments through the existing YAML include editor", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-projection-")));
  try {
    const source = join(root, "starter");
    const project = join(root, "project");
    const rootText =
      "# project\nname: demo\nruntime: 4\nincludes: # keep\n  - '.lando/base.yml' # retained\n";
    const existing = {
      ".lando.yml": rootText,
      ".lando/base.yml": "agentEnv: false\n",
      README: "unrelated\n",
    };
    await mkdir(join(project, ".lando"), { recursive: true });
    await mkdir(source);
    await writeFile(
      join(source, "template.yml"),
      `id: starter
title: Starter
description: Declarative projection fixture
version: 1.0.0
target: either
lando:
  fragment:
    tooling:
      "{{ instance }}":
        service: appserver
        cmds:
          - "{{ instance }}"
`,
    );
    for (const [path, text] of Object.entries(existing)) await writeFile(join(project, path), text);
    const template = await Effect.runPromise(loadTemplate("./starter", root, root));
    const part = template.source.lando;
    if (part === undefined) throw new Error("expected a Lando fragment");

    const planned = new Map<string, Output>();
    for (const path of Object.keys(existing))
      planned.set(path, { path, content: await readFile(join(project, path)), action: "copy" });

    const destination = { path: project, name: "project" };
    const plan = (instance: string) =>
      planLandoPart({
        part,
        recipe: undefined,
        projectDestination: destination,
        appName: "demo",
        planned,
        verifyOutput: checkOutput,
        scopes: {
          host: { os: process.platform, arch: process.arch },
          template: { id: "starter", version: "1.0.0" },
          destination,
          instance,
          mode: "add",
          project: {},
          answers: {},
          values: {},
        },
      });

    const expectedPaths = [".lando/first.yml", ".lando/second.yml"];
    let expectedRoot = rootText;
    for (const [index, instance] of ["first", "second"].entries()) {
      const path = expectedPaths[index];
      if (path === undefined) throw new Error("missing expected fragment path");
      const { outputs, fragment } = await Effect.runPromise(plan(instance));
      expect(fragment).toEqual({ path, root: ".lando.yml", included: true });
      expect([...outputs.keys()].sort()).toEqual([path, ".lando.yml"].sort());
      expectedRoot += `  - ${path}\n`;
      expect(new TextDecoder().decode(outputs.get(".lando.yml")?.content)).toBe(expectedRoot);
      for (const [name, output] of outputs) planned.set(name, output);
      await Effect.runPromise(validateFinalLandoOutputs(project, planned, expectedPaths.slice(0, index + 1)));
    }
    for (const instance of ["first", "second"]) {
      const text = `tooling:\n  ${instance}:\n    service: appserver\n    cmds:\n      - ${instance}\n`;
      expect(new TextDecoder().decode(planned.get(`.lando/${instance}.yml`)?.content)).toBe(text);
    }
    const effective = await Effect.runPromise(inspectLandoCandidate(project, planned));
    expect(effective.value).toMatchObject({
      agentEnv: false,
      tooling: { first: { service: "appserver" }, second: { service: "appserver" } },
    });
    const occupied = await Effect.runPromise(Effect.result(plan("first")));
    expect(occupied).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateConflictError" } });

    // A root that already names the fragment needs no edit when the fragment itself is absent.
    planned.delete(".lando/first.yml");
    const duplicate = await Effect.runPromise(plan("first"));
    expect([...duplicate.outputs.keys()]).toEqual([".lando/first.yml"]);
    const duplicateProjection = new Map([...planned, ...duplicate.outputs]);
    await Effect.runPromise(validateFinalLandoOutputs(project, duplicateProjection, expectedPaths));
    const duplicateEffective = await Effect.runPromise(inspectLandoCandidate(project, duplicateProjection));
    expect(duplicateEffective.value).toEqual(effective.value);
    for (const [path, text] of Object.entries(existing))
      expect(await readFile(join(project, path), "utf8")).toBe(text);
    for (const path of expectedPaths)
      await expect(lstat(join(project, path))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
