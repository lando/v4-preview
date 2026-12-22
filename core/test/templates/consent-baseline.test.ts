import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import { templateActionFingerprint } from "../../src/cli/templates/consent-evidence.ts";
import { inspectTemplate } from "../../src/cli/templates/git-source.ts";
import { admitRemote, planRemote } from "./fixtures/remote-plan.ts";

const manifest = (extra = "") => `id: demo\ntitle: Demo\ndescription: Demo project\nversion: 1.0.0\n${extra}`;

const questionsManifest = manifest(
  [
    "questions:",
    "  - name: name",
    "    type: text",
    "    message: Site name",
    "    default: $${name}",
    "    flag: site-name",
    "",
  ].join("\n"),
);

const roots: string[] = [];
const fixture = async (content: string, options: { readonly subdir?: string } = {}) => {
  const directory = await mkdtemp(join(tmpdir(), "lando-consent-baseline-"));
  roots.push(directory);
  const project = options.subdir === undefined ? directory : join(directory, options.subdir);
  await mkdir(join(project, "files"), { recursive: true });
  await Bun.write(join(project, "template.yml"), content);
  await Bun.write(join(project, "files", "readme.tmpl"), "hello");
  return { directory, project };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test.each([
  ["target omitted", manifest(), "55365b133d1170b6821c4a1f0d731e8406690f8c74e34cc023d862943c072d97"],
  [
    "target new",
    manifest("target: new\n"),
    "aca8d30636957c7f5e3d2fbf882b75603cc6160305451ea471d7d1172210b15a",
  ],
  [
    "target either",
    manifest("target: either\n"),
    "7bece4232b4a49f33aad2aa3b33a7e7b7f454dae8175253999baab845afdfef4",
  ],
] as const)("keeps the runnable digest for %s", async (_label, content, expected) => {
  const { directory } = await fixture(content);
  const inspected = await Effect.runPromise(inspectTemplate(directory));
  expect(inspected.runnableDigest).toBe(expected);
});

test("keeps the runnable digest for questions in a template subdirectory", async () => {
  const { directory } = await fixture(questionsManifest, { subdir: "starter" });
  const inspected = await Effect.runPromise(inspectTemplate(directory, "starter"));
  expect(inspected.runnableDigest).toBe("b5df1bed26821d184b5bfcf54eead7c510d6d0e4d07e33d1cabfa0a22459adf8");
});

test("fingerprints the sorted four-key action rows", () => {
  const rows = [
    { path: "docs/guide.md", rendered: true, digest: sha256Hex("# Guide\n"), byteLength: 8 },
    { path: "README.md", rendered: false, digest: sha256Hex("copy me"), byteLength: 7 },
  ];
  const extra = rows.map((row) => ({ ...row, ignored: true }));
  const canonical =
    '[{"byteLength":7,"digest":"809301637bc01e114e58e3f6b708ce4d2187e09752dbc5a2b70f111ee1c216d7","path":"README.md","rendered":false},{"byteLength":8,"digest":"bc553ffe57e544498b12a9865dbf3abc2004c474e349c52c378eaa402287424b","path":"docs/guide.md","rendered":true}]';
  expect(templateActionFingerprint(rows)).toBe(sha256Hex(canonical));
  expect(templateActionFingerprint(extra)).toBe(sha256Hex(canonical));
});

test("keeps a literal Git question default unchanged when resolving prompts", async () => {
  const { directory, project } = await fixture(questionsManifest, { subdir: "starter" });
  const template = await Effect.runPromise(admitRemote(directory, "starter"));
  const { answers } = await Effect.runPromise(planRemote(template, join(project, "site")));
  expect(answers).toEqual({ name: "$${name}" });
});

test.each([
  "{{ host.os }}",
  "{{ instance }}",
  "{{ values.x }}",
  "{{ project.landofile }}",
  '{{ fs.exists("x") }}',
  "{{ env.HOME }}",
])("keeps Git rendering limited to answers, mode, destination and template: %s", async (content) => {
  const { directory } = await fixture(manifest());
  await Bun.write(join(directory, "files", "readme.tmpl"), content);
  const template = await Effect.runPromise(admitRemote(directory));
  const result = await Effect.runPromise(Effect.result(planRemote(template, join(directory, "demo"))));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateManifestError" } });
});

test("renders a Git template with answers, mode, destination and template", async () => {
  const { directory } = await fixture(manifest());
  await Bun.write(
    join(directory, "files", "readme.tmpl"),
    "{{ mode }} {{ destination.name }} {{ template.id }}@{{ template.version }}",
  );
  const template = await Effect.runPromise(admitRemote(directory));
  const { outputs } = await Effect.runPromise(planRemote(template, join(directory, "demo")));
  expect(outputs.map(({ path, content }) => [path, new TextDecoder().decode(content)])).toEqual([
    ["readme", "new demo demo@1.0.0"],
  ]);
});
