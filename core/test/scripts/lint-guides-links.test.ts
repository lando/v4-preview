import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { lintGuideContent, lintGuides } from "../../../scripts/lint-guides.ts";
import {
  sourceLinkContractCases,
  sourceLinkInventoryFixture,
} from "../../../test/fixtures/docs-source-links.ts";

const sourcePath = "docs/guides/services/example.mdx";
const content = (body: string): string => `---\nid: link-example\nprovider: test\n---\n\n${body}\n`;
const lint = (body: string) =>
  lintGuideContent(sourcePath, content(body), { sourceLinks: sourceLinkInventoryFixture }).diagnostics;

describe("guide links", () => {
  test.each(sourceLinkContractCases)("$name", (example) => {
    const diagnostics = lintGuideContent(sourcePath, content(`[Target](${example.url})`), {
      sourceLinks: {
        ...sourceLinkInventoryFixture,
        base: example.base ?? sourceLinkInventoryFixture.base,
        site: example.site ?? sourceLinkInventoryFixture.site,
      },
    }).diagnostics;
    if (example.diagnostic === undefined) expect(diagnostics).toEqual([]);
    else {
      expect(diagnostics).toEqual([
        expect.objectContaining({ sourcePath, line: 6, column: 1, code: example.diagnostic }),
      ]);
      if (example.replacement !== undefined)
        expect(diagnostics[0]?.message).toContain(`use ${example.replacement} instead of`);
    }
  });

  test("checks used reference definitions at their source location", () => {
    expect(lint("[PHP][target]\n\n[target]: ../php/#configure\n\n[unused]: ../php/")).toEqual([
      expect.objectContaining({ line: 8, column: 1, code: "guide.link.source-path" }),
    ]);
  });

  test("does not diagnose external URLs with browser-normalized whitespace", () => {
    expect(lint("[Target]( https://elsewhere.test/v4-preview/guides/services/php/)")).toEqual([]);
    expect(lint("[Target](\thttps://elsewhere.test/v4-preview/guides/services/php/)")).toEqual([]);
  });

  test("accepts existing relative MDX links and reports missing guide targets", () => {
    expect(
      lint("[PHP](./php.mdx#configure) [Also PHP](php.mdx?tab=all) [Input](../tooling/input.mdx)"),
    ).toEqual([]);
    expect(lint("[Missing](./missing.mdx#configure)")).toEqual([
      expect.objectContaining({ code: "guide.link.target" }),
    ]);
    expect(lintGuideContent(sourcePath, content("[PHP](./php.mdx)")).diagnostics).toEqual([]);
  });

  test("continues checking scenarios when a prose link fails", () => {
    expect(
      lint(
        '[PHP](../php/)\n\n<Guide><Scenario id="start" layer="e2e"><Step name="start"><Cleanup /><Run command="lando destroy -y --keep-data" /></Step></Scenario></Guide>',
      ).map(({ code }) => code),
    ).toEqual(["guide.link.source-path", "guide.scenario.e2e-destroy-volumes"]);
  });

  test("leaves code, images, local fragments, external links and non-guide destinations alone", () => {
    expect(
      lint(
        [
          "`[PHP](../php/)`",
          "```md\n[PHP](../php/)\n```",
          "![PHP](../php/)",
          "[PHP](https://example.com/php/) [Mail](mailto:dev@example.com) [Section](#configure) [Query](?tab=all)",
          "[Recipe](../../../recipes/lamp/) [Reference](../../reference/commands.mdx)",
        ].join("\n\n"),
      ),
    ).toEqual([]);
  });

  test.each(["tags: [broken", "tags: *missing", "id: duplicate"])(
    "reports malformed frontmatter and continues checking other files: %s",
    async (malformed) => {
      const directory = await mkdtemp(resolve(tmpdir(), "lando-guide-frontmatter-"));
      try {
        expect(Bun.spawnSync(["git", "init", "--quiet"], { cwd: directory }).exitCode).toBe(0);
        await mkdir(resolve(directory, "docs/guides/services"), { recursive: true });
        await mkdir(resolve(directory, "docs/contributing"), { recursive: true });
        await writeFile(resolve(directory, "docs/contributing/broken.md"), "---\ntitle: [broken\n---\n");
        await writeFile(
          resolve(directory, "docs/guides/services/a-bad.mdx"),
          `---\nid: bad\nprovider: test\n${malformed}\n---\n`,
        );
        await writeFile(
          resolve(directory, "docs/guides/services/b-other.mdx"),
          content('<Guide><Variable name="unused" value="x" /></Guide>'),
        );
        await writeFile(
          resolve(directory, "docs/guides/services/c-link.mdx"),
          content("[PHP](/guides/services/php/)"),
        );
        await writeFile(
          resolve(directory, "docs/guides/services/php.mdx"),
          "---\nid: php\nprovider: test\n---\n",
        );
        const { diagnostics } = await lintGuides(directory);
        expect(diagnostics).toEqual([
          expect.objectContaining({
            sourcePath: "docs/guides/services/a-bad.mdx",
            line: 1,
            column: 1,
            code: "guide.transcript.parse",
            message: expect.stringContaining("Invalid guide frontmatter at docs/guides/services/a-bad.mdx"),
          }),
          expect.objectContaining({
            sourcePath: "docs/guides/services/b-other.mdx",
            line: 6,
            column: 8,
            code: "guide.structure.placement",
          }),
          expect.objectContaining({
            sourcePath: "docs/guides/services/c-link.mdx",
            line: 6,
            column: 1,
            code: "guide.link.source-path",
            message: expect.stringContaining("use ./php.mdx instead of /guides/services/php/"),
          }),
        ]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test("uses the real docs inventory in a full repository lint", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "lando-guide-link-lint-"));
    try {
      expect(Bun.spawnSync(["git", "init", "--quiet"], { cwd: directory }).exitCode).toBe(0);
      await mkdir(resolve(directory, "docs/guides/services"), { recursive: true });
      await writeFile(resolve(directory, sourcePath), content("[PHP](/guides/services/php/#configure)"));
      await writeFile(
        resolve(directory, "docs/guides/services/php.mdx"),
        "---\nid: php\nprovider: test\n---\n",
      );
      expect((await lintGuides(directory)).diagnostics).toEqual([
        expect.objectContaining({
          sourcePath,
          line: 6,
          code: "guide.link.source-path",
          message: expect.stringContaining("use ./php.mdx#configure"),
        }),
      ]);
      await writeFile(resolve(directory, sourcePath), content("[PHP](./php.mdx#configure)"));
      expect((await lintGuides(directory)).diagnostics).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
