import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_SOURCE_LINK_BASE } from "../src/lib/frames.ts";

const ROOT = join(import.meta.dir, "..", "..");
const DOCS_DIST = join(ROOT, "docs", "dist");
const DOCS_CACHE = join(ROOT, "docs", ".astro");
const MISSING_TRANSCRIPT = join(
  ROOT,
  "dist",
  "transcripts",
  "public",
  "guides",
  "app-lifecycle",
  "real-provider-loop.json",
);
const CAPTURED_PAGE = join(DOCS_DIST, "guides", "recipes", "canonical-public-transcript", "index.html");
const MISSING_PAGE = join(DOCS_DIST, "guides", "tutorial", "app-lifecycle", "index.html");

let capturedHtml = "";
let missingHtml = "";
let allHtml = "";
let buildExitCode: number | null = -1;
let transcriptBytes: Uint8Array | undefined;

/** Captured-output chrome only — Inspect's target label lives outside these blocks. */
const capturedOutputChromeOf = (html: string): string =>
  (
    html.match(
      /<(?:pre|figure)\s[^>]*class="[^"]*\blando-frame-output\b[^"]*"[^>]*>[\s\S]*?<\/(?:pre|figure)>/g,
    ) ?? []
  ).join("\n");

beforeAll(async () => {
  // Given: fresh public transcripts with one rendered scenario intentionally left uncaptured.
  const codegen = Bun.spawnSync(["bun", "run", "codegen:guide-scenarios"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(codegen.exitCode).toBe(0);
  transcriptBytes = await Bun.file(MISSING_TRANSCRIPT).bytes();
  await unlink(MISSING_TRANSCRIPT);
  await rm(DOCS_DIST, { recursive: true, force: true });
  await rm(DOCS_CACHE, { recursive: true, force: true });

  // When: Astro builds the production site from the remaining real transcript artifacts.
  const build = Bun.spawnSync(["bun", "run", "--filter=@lando/docs", "build"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  buildExitCode = build.exitCode;
  capturedHtml = await readFile(CAPTURED_PAGE, "utf8");
  missingHtml = await readFile(MISSING_PAGE, "utf8");

  const htmlFiles = new Bun.Glob("**/*.html").scan({ cwd: DOCS_DIST, absolute: true });
  const pages: string[] = [];
  for await (const path of htmlFiles) pages.push(await readFile(path, "utf8"));
  allHtml = pages.join("\n");
}, 300_000);

afterAll(async () => {
  if (transcriptBytes !== undefined) await writeFile(MISSING_TRANSCRIPT, transcriptBytes);
});

describe("rendered guide transcripts", () => {
  test("renders captured run and verify frames inside their vocabulary wrappers", () => {
    // Then: captured commands stay attached to their authored components.
    // Placeholder summaries (expected exit 0, command succeeds) are not published.
    expect(capturedHtml).toMatch(
      /class="lando-run"[^>]*>[\s\S]*?lando app:config:lint --format=json[\s\S]*?<\/div>/,
    );
    expect(capturedHtml).toMatch(
      /class="lando-verify"[^>]*>[\s\S]*?lando app:config:lint --format=json[\s\S]*?<\/div>/,
    );
    expect(capturedHtml).not.toContain("expected exit 0");
    expect(capturedHtml).not.toContain("command &quot;lando app:config:lint --format=json&quot; succeeds");
  });

  test("renders the authored command and omits empty captured-output chrome", () => {
    // Then: a missing capture does not fail the build and does not publish a placeholder.
    expect(buildExitCode).toBe(0);
    expect(missingHtml).toMatch(/class="lando-run"[^>]*>[\s\S]*?lando start[\s\S]*?<\/div>/);
    expect(missingHtml).not.toContain("No captured output yet");
  });

  test("public HTML does not publish placeholder captured output", () => {
    expect(allHtml).not.toContain("No captured output yet");
    expect(allHtml).not.toMatch(/expected exit \d+/);
    expect(allHtml).not.toContain("event &quot;post-start&quot; observed");

    // Inspect's default target is authored UI (`<code>command output</code>`), not
    // placeholder chrome. Only lando-frame-output may not publish that label.
    expect(capturedHtml).toContain('class="lando-inspect"');
    expect(capturedHtml).toContain(">command output<");
    expect(capturedOutputChromeOf(allHtml)).not.toContain(">command output<");
  });

  test("renders step names as headings", () => {
    // Then: scenario structure remains navigable semantic content.
    expect(capturedHtml).toContain("<h3>scaffold-recipe</h3>");
    expect(capturedHtml).toContain("<h3>validate-config</h3>");
  });

  test("omits hidden and render-false guide content from every emitted page", () => {
    // Then: the production site contains no hidden vocabulary or hidden scenario wrapper.
    expect(allHtml).not.toContain("lando-hidden");
    expect(allHtml).not.toContain('data-scenario-id="invalid-service-type"');
  });

  test("links captured frames to their authored guide source line", () => {
    // Then: readers can inspect the exact source that produced a captured frame.
    expect(capturedHtml).toContain(
      `href="${DEFAULT_SOURCE_LINK_BASE}/docs/guides/recipes/canonical-public-transcript.mdx#L23"`,
    );
  });
});
