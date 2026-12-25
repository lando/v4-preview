import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lintGuides } from "../../../scripts/lint-guides.ts";

const guide = "docs/guides/services/demo.mdx";
const recipe = "recipes/demo/README.mdx";
const local = "docs/guides/snippet-demo/fixtures/sample/config.ts.txt";
const shared = "docs/guides/fixtures/sample/config.ts.txt";
const mirror = 'fixture="sample/config.ts.txt"';
const body = "export default {\n  enabled: true,\n};";

interface SnippetCase {
  readonly name: string;
  readonly meta: string;
  readonly page?: string;
  readonly reference?: boolean;
  readonly files?: Readonly<Record<string, string>>;
  readonly directory?: string;
  readonly link?: string;
  readonly code?: string;
  readonly tokens?: readonly string[];
}

const cases: readonly SnippetCase[] = [
  {
    name: "matches the local file before the shared file",
    meta: mirror,
    files: { [local]: body, [shared]: "" },
  },
  {
    name: "accepts one final newline and preserves existing fence metadata",
    meta: `title="Configuration example" {2} ${mirror}`,
    files: { [local]: `${body}\n` },
  },
  {
    name: "does not ask the page to repeat an expect-invalid marker",
    meta: mirror,
    files: { [local]: `# lando-lint: expect-invalid app:config:lint landofile.event@events\n${body}\n` },
  },
  {
    name: "still reports drift below an expect-invalid marker",
    meta: mirror,
    files: { [local]: "# lando-lint: expect-invalid a reason\nexport default {\n  enabled: false,\n};\n" },
    code: "guide.fixture.snippet-drift",
    tokens: ["line 2", "  enabled: true,", "  enabled: false,"],
  },
  {
    name: "reads a shared fixture when the guide has no local fixture of that name",
    meta: mirror,
    files: { [shared]: body },
  },
  {
    name: "does not read a shared file the local fixture directory shadows",
    meta: mirror,
    files: { [local.replace("config.ts.txt", "other.txt")]: "", [shared]: body },
    code: "guide.fixture.snippet-missing",
  },
  {
    name: "uses the frontmatter id for recipe fixtures",
    page: recipe,
    meta: mirror,
    files: { [local]: body },
  },
  {
    name: "reports the first differing line and the two versions",
    meta: mirror,
    files: { [local]: "export default {\n  enabled: false,\n};\n" },
    code: "guide.fixture.snippet-drift",
    tokens: ["sample/config.ts.txt", "line 2", "  enabled: true,", "  enabled: false,"],
  },
  {
    name: "does not trim a second final newline",
    meta: mirror,
    files: { [local]: `${body}\n\n` },
    code: "guide.fixture.snippet-drift",
    tokens: ["line 4"],
  },
  {
    name: "reports a missing file",
    meta: 'fixture="sample/absent.txt"',
    files: { [local]: body },
    code: "guide.fixture.snippet-missing",
    tokens: ["sample/absent.txt"],
  },
  {
    name: "reports a directory instead of a file",
    meta: mirror,
    directory: local,
    code: "guide.fixture.snippet-missing",
    tokens: ["sample/config.ts.txt"],
  },
  {
    name: "reports a file link outside the fixtures root",
    meta: mirror,
    files: { "outside.txt": body },
    link: local,
    code: "guide.fixture.snippet-missing",
    tokens: ["sample/config.ts.txt"],
  },
  ...["sample/../config.ts.txt", "/sample/config.ts.txt", "C:/sample/config.ts.txt"].map((path) => ({
    name: `rejects the path ${path}`,
    meta: `fixture="${path}"`,
    files: { [local]: body },
    code: "guide.fixture.snippet-missing",
    tokens: [path],
  })),
  {
    name: "reports a file in an unreferenced fixture",
    meta: mirror,
    reference: false,
    files: { [shared]: body },
    code: "guide.fixture.snippet-missing",
    tokens: ["sample/config.ts.txt", "UseFixture"],
  },
  {
    name: "rejects multiple fixture attributes on the same fence",
    meta: `${mirror} fixture="sample/other.txt"`,
    files: { [local]: body },
    code: "guide.fixture.snippet-missing",
    tokens: ["sample/config.ts.txt", "sample/other.txt"],
  },
  ...["", `title='Example ${mirror}'`].map((meta) => ({
    name: meta ? "ignores fixture-like text in a title" : "ignores fences without metadata",
    meta,
    reference: false,
  })),
];

describe("fixture snippet lint", () => {
  test.each(cases)(
    "$name",
    async ({ meta, page = guide, reference = true, files, directory, link, code, tokens }) => {
      const root = await mkdtemp(join(tmpdir(), "lando-snippet-lint-"));
      try {
        expect(Bun.spawnSync(["git", "init", "--quiet"], { cwd: root }).exitCode).toBe(0);
        const content = [
          "---",
          "id: snippet-demo",
          "provider: test",
          "---",
          "",
          `\`\`\`ts ${meta}`,
          body,
          "```",
          "",
          "<Guide>",
          '  <Scenario id="demo">',
          '    <Step name="run">',
          reference ? '      <UseFixture name="sample" />' : "",
          '      <Run command="status" />',
          "    </Step>",
          "  </Scenario>",
          "</Guide>",
          "",
        ].join("\n");
        for (const [path, text] of Object.entries({ ...files, [page]: content })) {
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(join(root, path), text);
        }
        if (directory !== undefined) await mkdir(join(root, directory), { recursive: true });
        if (link !== undefined) {
          await mkdir(dirname(join(root, link)), { recursive: true });
          await symlink(join(root, "outside.txt"), join(root, link), "file");
        }
        // Each fixture directory carries a stop marker so the docs serializer can print it.
        for (const path of [...Object.keys(files ?? {}), directory, link])
          if (path?.includes("/fixtures/") === true)
            await writeFile(join(root, dirname(path), ".lando.stop"), "");

        const { diagnostics } = await lintGuides(root);

        const findings =
          link === undefined
            ? diagnostics
            : diagnostics.filter((entry) => entry.code !== "guide.fixture.symlink");
        expect(
          findings.map(({ sourcePath, code, line, column }) => ({ sourcePath, code, line, column })),
        ).toEqual(code === undefined ? [] : [{ sourcePath: page, code, line: 6, column: 1 }]);
        for (const token of tokens ?? []) expect(findings[0]?.message).toContain(token);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
