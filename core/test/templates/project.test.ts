import { expect, test } from "bun:test";
import { closeSync, fstatSync, openSync, statfsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { landofileRuntimeInputs } from "@lando/engine/composition";
import { supportsProcFd } from "@lando/engine/host/proc-fd";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { composeLandofileRootLayers } from "@lando/landofile/root-compile";
import { RedactionService } from "@lando/redaction/service";
import { validateTemplateChecks } from "@lando/scaffold/template";
import { InteractionService } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { loadTemplate, observeDestination } from "../../src/cli/templates/files.ts";
import { planFiles } from "../../src/cli/templates/plan.ts";
import { type ProjectReadStrategy, templateProjectContext } from "../../src/cli/templates/project.ts";
import { resolveTemplatePrompts } from "../../src/cli/templates/questions.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { makeTestSecretStore } from "../../src/testing/secret-store.ts";

const projectReadsSupported = supportsProcFd({
  platform: process.platform,
  statfsSync,
  openSync,
  fstatSync: (fd) => fstatSync(fd, { bigint: true }),
  closeSync,
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-project-context-")));
  const project = join(root, "projects", "site");
  const cwd = join(root, "invocation");
  const starter = join(root, "starter");
  await mkdir(join(project, "inputs"), { recursive: true });
  await mkdir(join(starter, "files"), { recursive: true });
  await Bun.write(join(project, "inputs", "b.txt"), "Welcome\n");
  await Bun.write(join(project, "inputs", "a.txt"), "First\n");
  for (const [directory, marker] of [
    [cwd, "caller"],
    [starter, "template"],
  ] as const) {
    await mkdir(join(directory, "inputs"), { recursive: true });
    await Bun.write(join(directory, ".lando.yml"), `name: ${marker}\n`);
    await Bun.write(join(directory, "inputs", "b.txt"), marker);
  }
  await Bun.write(join(root, "outside.txt"), "outside-fixture");
  const write = (path: string, text: string) => Bun.write(join(project, path), text);
  const plan = (declarations: string, rendered: string, requested = project, compareLandofile = false) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await Bun.write(join(starter, "files", "README.md.tmpl"), rendered);
          await Bun.write(
            join(starter, "template.yml"),
            "id: starter\ntitle: Starter\ndescription: Inspect project inputs\nversion: 1.0.0\n" +
              declarations,
          );
        });
        const template = yield* loadTemplate("../starter", cwd, root);
        const { source } = template;
        const destination = yield* canonicalMissingAppRoot(requested);
        const { identity } = yield* observeDestination(destination);
        const projectScope = (yield* templateProjectContext(destination, identity))();
        const { root: application, children } = yield* resolveTemplatePrompts(
          template,
          {
            host: { os: process.platform, arch: process.arch },
            template: { id: source.id, version: source.version },
            mode: "new",
            instance: "site",
            destination: { name: basename(destination), path: destination },
            ...projectScope,
          },
          {
            explicit: {},
            mode: "non-interactive",
            yes: true,
            preview: false,
          },
        );
        const result = yield* planFiles(application, children, { projectRoot: destination });
        yield* validateTemplateChecks(source, application.scopes);
        return {
          contents: new TextDecoder().decode(result.outputs[0]?.content),
          destination: application.scopes.destination.path,
          landofile: compareLandofile ? application.scopes.project.landofile : undefined,
        };
      }).pipe(
        Effect.scoped,
        Effect.provideService(InteractionService, makeInteractionService()),
        Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
      ),
    );
  const expectUntouched = async (entries: readonly string[]) => {
    expect((await readdir(project)).sort()).toEqual([...entries, "inputs"].sort());
    expect(await Bun.file(join(project, "inputs", "b.txt")).text()).toBe("Welcome\n");
    expect(await Bun.file(join(root, "outside.txt")).text()).toBe("outside-fixture");
  };
  return {
    root,
    project,
    write,
    plan,
    expectUntouched,
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

test.skipIf(!projectReadsSupported)(
  "plans from the merged declarative Landofile and contained files without writing",
  async () => {
    await using site = await fixture();
    const base = `name: site
includes:
  - source: ./inputs/config.yml
    when: '{{ true }}'
  - source: ./missing.yml
    when: '{{ false }}'
x-project:
  title: Base
  literal: '{{{{ label }}'
  old: retired
`;
    const override = "x-project:\n  title: !override Site\n  old: !reset null\n";
    const fragment = "x-project:\n  region: local\n";
    await site.write(".lando.yml", base);
    await site.write(".lando.local.yml", override);
    await site.write("inputs/config.yml", fragment);
    let requested = site.project;
    if (process.platform !== "win32") {
      await symlink(join(site.root, "projects"), join(site.root, "linked"), "dir");
      requested = join(site.root, "linked", "site");
    }
    const planned = await site.plan(
      `questions:
  - name: title
    type: text
    message: Title
    default: '{{ project.landofile["x-project"].title }}'
values:
  paths: '{{ glob("inputs/*.txt") }}'
checks:
  - assert: '{{ and(fs.isDir("inputs"), fs.isFile("inputs/b.txt")) }}'
    message: Project inputs are required.
`,
      '{{ answers.title }}:{{ project.landofile["x-project"].region }}:{{ join(values.paths, ",") }}:{{ text(load("inputs/b.txt")) }}',
      requested,
      true,
    );
    const merged = await Effect.runPromise(
      composeLandofileRootLayers(site.project, {
        ...landofileRuntimeInputs(),
        readOnly: true,
        stateStore: makeTestStateStore().service,
      }),
    );
    expect(planned.landofile).toEqual(merged.merged.value);
    expect(planned.destination).toBe(site.project);
    expect(planned.contents).toBe("Site:local:inputs/a.txt,inputs/b.txt:Welcome\n");
    await site.expectUntouched([".lando.yml", ".lando.local.yml"]);
    expect(await Bun.file(join(site.project, ".lando.yml")).text()).toBe(base);
    expect(await Bun.file(join(site.project, ".lando.local.yml")).text()).toBe(override);
    expect(await Bun.file(join(site.project, "inputs", "config.yml")).text()).toBe(fragment);
  },
);

test.skipIf(!projectReadsSupported)(
  "file checks beside a TypeScript Landofile skip Landofile loading",
  async () => {
    await using site = await fixture();
    await site.write(".lando.ts", 'await Bun.write(new URL("./ran.txt", import.meta.url), "unexpected");');
    expect((await site.plan("", '{{ fs.exists("inputs/a.txt") }}')).contents).toBe("true");
    const mustache = await site.plan(
      "rules:\n  - match: README.md.tmpl\n    render: mustache\n",
      "{{template.id}}:{{project.landofile.name}}",
    );
    expect(mustache.contents).toBe("starter:");
    await expect(site.plan("", "{{ project.landofile.name }}")).rejects.toMatchObject({
      _tag: "TemplateManifestError",
    });
    await expect(stat(join(site.project, "ran.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await site.expectUntouched([".lando.ts"]);
  },
);

test.skipIf(!projectReadsSupported)(
  "file loads and includes share a cumulative budget across expressions and cached reads",
  async () => {
    await using site = await fixture();
    await site.write(".lando.yml", "name: site\nincludes:\n  - ./inputs/config.yml\n");
    await site.write("inputs/config.yml", "x-project:\n  region: local\n");
    const repeated = (count: number, expression: string) =>
      "values:\n  name: '{{ project.landofile.name }}'\n" +
      Array.from({ length: count }, (_, index) => `  read${index}: '{{ ${expression} }}'\n`).join("");
    const load = 'load("inputs/a.txt").size';
    expect((await site.plan(repeated(14, load), "{{ values.name }}")).contents).toBe("site");
    await expect(site.plan(repeated(15, load), "{{ values.name }}")).rejects.toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("Value read14"),
    });

    await site.write("inputs/bytes.bin", "");
    await truncate(join(site.project, "inputs", "bytes.bin"), 768 * 1024);
    await expect(
      site.plan(repeated(6, 'load("inputs/bytes.bin").size'), "{{ values.name }}"),
    ).rejects.toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("Value read5"),
    });

    await Promise.all(Array.from({ length: 100 }, (_, index) => site.write(`inputs/${index}.sample`, "")));
    const glob = 'length(glob("inputs/*.sample"))';
    expect((await site.plan(repeated(1, glob), "{{ values.read0 }}")).contents).toBe("100");
    await expect(site.plan(repeated(120, glob), "{{ values.name }}")).rejects.toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("Value read"),
    });
    await site.expectUntouched([".lando.yml"]);
  },
);

test.skipIf(!projectReadsSupported)(
  "refuses escaping and oversized inputs without exposing contents",
  async () => {
    await using site = await fixture();
    await site.write("inputs/large.txt", "");
    await truncate(join(site.project, "inputs", "large.txt"), 1_048_577);
    if (process.platform !== "win32")
      await symlink(join(site.root, "outside.txt"), join(site.project, "escape.txt"));
    for (const expression of [
      'text(load("../../outside.txt"))',
      'fs.exists("/outside.txt")',
      'glob("../*.txt")',
      'text(load("inputs/large.txt"))',
      'text(load("inputs"))',
      'fs.size("inputs/a.txt")',
      "env.PATH",
      "secrets.example",
      ...(process.platform === "win32" ? [] : ['fs.exists("escape.txt")', 'glob("esc*.txt")']),
    ]) {
      await expect(site.plan(`values:\n  unsafe: '{{ ${expression} }}'\n`, "unused")).rejects.toMatchObject({
        _tag: "TemplateManifestError",
      });
    }
    await site.write(".lando.yml", "name: site\nincludes:\n  - ../../outside.txt\n");
    await expect(site.plan("", "{{ project.landofile.name }}")).rejects.toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.not.stringContaining("outside-fixture"),
    });
    await site.write(".lando.yml", "name: site\nx-project:\n  password: secret-fixture-value\n");
    const { contents } = await site.plan("", '{{ project.landofile["x-project"].password }}');
    expect(contents).not.toContain("secret-fixture-value");
    await site.expectUntouched(process.platform === "win32" ? [".lando.yml"] : [".lando.yml", "escape.txt"]);
  },
);

test.skipIf(projectReadsSupported)(
  "refuses project reads on hosts without verified directory handles",
  async () => {
    await using site = await fixture();
    await expect(site.plan("", '{{ fs.exists("inputs/a.txt") }}')).rejects.toMatchObject({
      _tag: "TemplateManifestError",
      message: expect.stringContaining("verified destination identity and directory handles"),
    });
    await site.expectUntouched([]);
  },
);

test.skipIf(!projectReadsSupported)(
  "refuses a replacement destination before or after opening the original root",
  async () => {
    await using site = await fixture();
    const replacement = join(site.root, "replacement");
    const displaced = join(site.root, "displaced");
    await mkdir(replacement);
    await Bun.write(join(replacement, "marker.txt"), "replacement fixture");
    const { identity } = await Effect.runPromise(observeDestination(site.project));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = (yield* templateProjectContext(site.project, identity))();
          yield* Effect.promise(async () => {
            await rename(site.project, displaced);
            await rename(replacement, site.project);
          });
          for (const helper of ["fs.exists", "glob", "load"]) {
            expect(() => scope.projectHelpers?.[helper]?.(["marker.txt"], {})).toThrow(
              "Project destination changed after resolution.",
            );
          }
          expect(() => scope.project.landofile).toThrow("Project destination changed after resolution.");
        }),
      ),
    );
    await expect(
      Effect.runPromise(Effect.scoped(templateProjectContext(site.project, identity))),
    ).rejects.toMatchObject({
      _tag: "TemplateConflictError",
    });
    expect(await readdir(site.project)).toEqual(["marker.txt"]);
    expect(await Bun.file(join(site.project, "marker.txt")).text()).toBe("replacement fixture");
    expect(await Bun.file(join(displaced, "inputs", "b.txt")).text()).toBe("Welcome\n");
  },
);

test.skipIf(!projectReadsSupported)("glob refuses an opened directory with the wrong identity", async () => {
  await using site = await fixture();
  const other = join(site.root, "other");
  await mkdir(other);
  await Bun.write(join(other, "marker.txt"), "other fixture");
  const { identity } = await Effect.runPromise(observeDestination(site.project));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let substituted: number | undefined;
        const scope = (yield* templateProjectContext(site.project, identity, {
          openDirectory: (path, flags) => {
            if (!path.endsWith("/inputs")) return openSync(path, flags);
            substituted = openSync(other, flags);
            return substituted;
          },
        }))();
        expect(() => scope.projectHelpers?.glob?.(["inputs/*.txt"], {})).toThrow(
          "Project directory changed during open.",
        );
        expect(substituted).toBeDefined();
        expect(() => fstatSync(substituted as number)).toThrow();
      }),
    ),
  );
  expect(await Bun.file(join(other, "marker.txt")).text()).toBe("other fixture");
  await site.expectUntouched([]);
});

test("refuses a destination when the original identity cannot be verified", async () => {
  await using site = await fixture();
  const { identity } = await Effect.runPromise(observeDestination(site.project));
  if (identity === undefined) throw new Error("Expected the fixture directory.");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = (yield* templateProjectContext(site.project, { ...identity, birthtimeNs: 0n }))();
        expect(() => scope.projectHelpers?.["fs.exists"]?.(["inputs/a.txt"], {})).toThrow(
          "Project reads require a verified destination identity and directory handles.",
        );
        const pathScope = (yield* templateProjectContext(
          site.project,
          { ...identity, ino: 0n },
          { strategy: "path" },
        ))();
        expect(() => pathScope.projectHelpers?.["fs.exists"]?.(["inputs/a.txt"], {})).toThrow(
          "Project reads require a verified destination identity.",
        );
      }),
    ),
  );
  await site.expectUntouched([]);
});

const strategies: readonly ProjectReadStrategy[] = projectReadsSupported ? ["fd", "path"] : ["path"];
for (const strategy of strategies) {
  test(`project reads, globs, Landofile, and symlink refusal work with ${strategy} strategy`, async () => {
    await using site = await fixture();
    await site.write(".lando.yml", "name: demo\nruntime: 4\n");
    await symlink(join(site.root, "outside.txt"), join(site.project, "inputs", "link.txt"));
    const { identity } = await Effect.runPromise(observeDestination(site.project));
    if (identity === undefined) throw new Error("Expected the fixture directory.");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = (yield* templateProjectContext(site.project, identity, { strategy }))();
          expect(scope.projectHelpers?.["fs.exists"]?.(["inputs/a.txt"], {})).toBe(true);
          expect(scope.projectHelpers?.["fs.isFile"]?.(["inputs/a.txt"], {})).toBe(true);
          expect(scope.projectHelpers?.["fs.isDir"]?.(["inputs"], {})).toBe(true);
          expect(scope.projectHelpers?.["fs.exists"]?.(["inputs/missing.txt"], {})).toBe(false);
          expect(scope.projectHelpers?.glob?.(["inputs/[ab].txt"], {})).toEqual([
            "inputs/a.txt",
            "inputs/b.txt",
          ]);
          const loaded = scope.projectHelpers?.load?.(["inputs/a.txt"], {});
          expect(scope.projectHelpers?.text?.([loaded], {})).toBe("First\n");
          expect(scope.project.landofile).toMatchObject({ name: "demo", runtime: 4 });
          expect(() => scope.projectHelpers?.["fs.exists"]?.(["inputs/link.txt"], {})).toThrow(
            "Project paths must not traverse symbolic links.",
          );
          expect(() => scope.projectHelpers?.glob?.(["inputs/*.txt"], {})).toThrow(
            "Project glob matched a symbolic link.",
          );
        }),
      ),
    );
  });
}
