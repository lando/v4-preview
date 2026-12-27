import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildGuideScenarioAst, emitPublicTranscripts } from "../../../scripts/build-guide-scenarios.ts";

interface PublicTranscriptDiagnostic {
  readonly code: string;
  readonly message: string;
}

interface CheckPublicTranscriptsInput {
  readonly expected: ReadonlyArray<string>;
  readonly actual: ReadonlySet<string>;
}

interface PublicTranscriptCheckResult {
  readonly diagnostics: ReadonlyArray<PublicTranscriptDiagnostic>;
}

interface CheckPublicTranscriptsModule {
  readonly checkPublicTranscripts: (input: CheckPublicTranscriptsInput) => PublicTranscriptCheckResult;
  readonly checkPublicTranscriptsOnDisk: (
    root: string,
    options?: { readonly bootstrap?: boolean },
  ) => Promise<PublicTranscriptCheckResult>;
}

const loadChecker = async (): Promise<CheckPublicTranscriptsModule> => {
  const importModule = new Function("specifier", "return import(specifier)") as (
    specifier: string,
  ) => Promise<CheckPublicTranscriptsModule>;
  return importModule("../../../scripts/check-public-transcripts.ts");
};

const writeRenderableGuideFixture = async (root: string, path = "docs/guides/demo.mdx"): Promise<void> => {
  await mkdir(join(root, "docs/guides"), { recursive: true });
  await Bun.write(
    join(root, path),
    [
      "---",
      "id: demo",
      "provider: test",
      "---",
      "",
      "<Guide>",
      '  <Scenario id="reader-path" render>',
      '    <Step name="start">',
      '      <Run command="lando start" />',
      "    </Step>",
      "  </Scenario>",
      "</Guide>",
      "",
    ].join("\n"),
  );
  const cell = path.startsWith("templates/") ? `[\`${path}\`](../../${path})` : `\`${path}\``;
  await Bun.write(
    join(root, "docs/guides/INDEX.md"),
    [
      "# Feature Coverage Matrix",
      "",
      "| PRD | US | Feature | Guide Path | Status |",
      "|---|---|---|---|---|",
      `| PRD-01 | US-001 | Demo | ${cell} | Shipped |`,
      "",
    ].join("\n"),
  );
};

describe("check:public-transcripts", () => {
  test("reports missing expected transcript artifacts", async () => {
    const { checkPublicTranscripts } = await loadChecker();
    expect(
      checkPublicTranscripts({
        expected: ["dist/transcripts/public/guides/g/s.json"],
        actual: new Set(),
      }).diagnostics,
    ).toEqual([
      {
        code: "transcript.missing",
        message:
          "Shipped guide is missing its public transcript artifact: dist/transcripts/public/guides/g/s.json",
      },
    ]);
  });

  test("passes when all expected transcript artifacts are present", async () => {
    const { checkPublicTranscripts } = await loadChecker();
    expect(
      checkPublicTranscripts({
        expected: ["a"],
        actual: new Set(["a", "b"]),
      }).diagnostics,
    ).toEqual([]);
  });

  test("bootstraps public transcripts when the corpus is empty", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-public-tx-bootstrap-"));
    try {
      await writeRenderableGuideFixture(root);

      const transcriptPath = join(root, "dist/transcripts/public/guides/demo/reader-path.json");
      expect(await Bun.file(transcriptPath).exists()).toBe(false);

      const { checkPublicTranscriptsOnDisk } = await loadChecker();
      expect((await checkPublicTranscriptsOnDisk(root, { bootstrap: true })).diagnostics).toEqual([]);
      expect(await Bun.file(transcriptPath).exists()).toBe(true);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  test("bootstraps public transcripts when the transcript directory exists and is empty", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-public-tx-empty-"));
    try {
      await writeRenderableGuideFixture(root);
      await mkdir(join(root, "dist/transcripts/public/guides"), { recursive: true });

      const transcriptPath = join(root, "dist/transcripts/public/guides/demo/reader-path.json");
      const { checkPublicTranscriptsOnDisk } = await loadChecker();
      expect((await checkPublicTranscriptsOnDisk(root, { bootstrap: true })).diagnostics).toEqual([]);
      expect(await Bun.file(transcriptPath).exists()).toBe(true);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  test("keeps a non-JSON transcript corpus strict and preserves its content", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-public-tx-non-json-"));
    try {
      await writeRenderableGuideFixture(root);
      const transcriptRoot = join(root, "dist/transcripts/public/guides");
      await mkdir(transcriptRoot, { recursive: true });
      const sentinelPath = join(transcriptRoot, "README.txt");
      await Bun.write(sentinelPath, "preserve me\n");

      const transcriptPath = join(transcriptRoot, "demo/reader-path.json");
      const { checkPublicTranscriptsOnDisk } = await loadChecker();
      expect((await checkPublicTranscriptsOnDisk(root, { bootstrap: true })).diagnostics).toEqual([
        {
          code: "transcript.missing",
          message:
            "Shipped guide is missing its public transcript artifact: dist/transcripts/public/guides/demo/reader-path.json",
        },
      ]);
      expect(await Bun.file(sentinelPath).text()).toBe("preserve me\n");
      expect(await Bun.file(transcriptPath).exists()).toBe(false);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  test.each(["docs/guides/demo.mdx", "templates/demo/README.mdx"])(
    "reports a missing transcript for %s by default",
    async (path) => {
      const root = await mkdtemp(join(tmpdir(), "lando-public-tx-default-"));
      try {
        await writeRenderableGuideFixture(root, path);

        const { checkPublicTranscriptsOnDisk } = await loadChecker();
        expect((await checkPublicTranscriptsOnDisk(root)).diagnostics).toEqual([
          {
            code: "transcript.missing",
            message:
              "Shipped guide is missing its public transcript artifact: dist/transcripts/public/guides/demo/reader-path.json",
          },
        ]);
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  test("checks shipped renderable guide scenarios against emitted artifacts on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-public-tx-check-"));
    try {
      await mkdir(join(root, "docs/guides"), { recursive: true });
      await Bun.write(
        join(root, "docs/guides/demo.mdx"),
        [
          "---",
          "id: demo",
          "provider: test",
          "---",
          "",
          "<Guide>",
          '  <Scenario id="reader-path" render>',
          '    <Step name="start">',
          '      <Run command="lando start" />',
          "    </Step>",
          "  </Scenario>",
          '  <Scenario id="status" render>',
          '    <Step name="inspect">',
          '      <Run command="lando info" />',
          "    </Step>",
          "  </Scenario>",
          '  <Scenario id="notes" render={false} reason="documentation-only scenario covered elsewhere">',
          '    <Step name="note">',
          '      <Run command="lando info" />',
          "    </Step>",
          "  </Scenario>",
          "</Guide>",
          "",
        ].join("\n"),
      );
      await Bun.write(
        join(root, "docs/guides/INDEX.md"),
        [
          "# Feature Coverage Matrix",
          "",
          "| PRD | US | Feature | Guide Path | Status |",
          "|---|---|---|---|---|",
          "| PRD-01 | US-001 | Demo | `docs/guides/demo.mdx` | Shipped |",
          "",
        ].join("\n"),
      );

      await emitPublicTranscripts(await buildGuideScenarioAst(root), root);
      const { checkPublicTranscriptsOnDisk } = await loadChecker();
      expect((await checkPublicTranscriptsOnDisk(root)).diagnostics).toEqual([]);

      await rm(join(root, "dist/transcripts/public/guides/demo/reader-path.json"));
      const result = await checkPublicTranscriptsOnDisk(root, { bootstrap: true });
      expect(result.diagnostics).toEqual([
        {
          code: "transcript.missing",
          message:
            "Shipped guide is missing its public transcript artifact: dist/transcripts/public/guides/demo/reader-path.json",
        },
      ]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
