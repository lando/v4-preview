import { lstat, readFile, realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { firstGuideFixture } from "../../core/src/docs/guide-compiler/fixtures.ts";
import { walkAllNodes } from "./editorial-lint.ts";
import type { GuideFixtureInventoryEntry } from "./fixture-lint.ts";
import { expectInvalidMarker } from "./fixture-marker.ts";
import { type GuideLintDiagnostic, diagnostic } from "./lint-diagnostic.ts";
import type { MdxNode } from "./mdx.ts";

export interface FixtureSnippet {
  readonly fence: MdxNode;
  readonly body: string;
  readonly path: string;
  readonly fixture: string;
  readonly file: string;
}

export const collectFixtureSnippets = (
  root: MdxNode,
  context: {
    readonly sourcePath: string;
    readonly references: ReadonlyMap<string, MdxNode>;
    readonly diagnostics: GuideLintDiagnostic[];
  },
): readonly FixtureSnippet[] => {
  const snippets: FixtureSnippet[] = [];
  walkAllNodes(root, (fence) => {
    if (fence.type !== "code" || typeof fence.value !== "string" || fence.meta == null) return;
    // Keep quoted values intact so an existing title cannot opt a fence in.
    const tokens = fence.meta.match(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')+/g) ?? [];
    const attributes = tokens.filter((token) => token.startsWith("fixture="));
    if (attributes.length === 0) return;
    const path = attributes.length === 1 ? /^fixture="([^"]*)"$/.exec(attributes[0] ?? "")?.[1] : undefined;
    const segments = path?.split("/") ?? [];
    const [fixture, ...file] = segments;
    const missing = (message: string) =>
      context.diagnostics.push(
        diagnostic(context.sourcePath, fence, "guide.fixture.snippet-missing", message),
      );
    if (
      path === undefined ||
      fixture === undefined ||
      file.length === 0 ||
      /[\\:\0]/.test(path) ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      missing(
        `Invalid fixture metadata (${attributes.join(" ")}). Use one fixture="<fixture-name>/<relative-file>" attribute.`,
      );
    } else if (!context.references.has(fixture)) {
      missing(`Fixture snippet "${path}" requires <UseFixture name="${fixture}"> on this page.`);
    } else {
      snippets.push({ fence, body: fence.value, path, fixture, file: file.join("/") });
    }
  });
  return snippets;
};

const findSnippetFile = async (
  root: string,
  snippet: FixtureSnippet,
  fixtures: readonly GuideFixtureInventoryEntry[],
): Promise<string | undefined> => {
  // <UseFixture> copies the first fixture directory with this name, local before shared, and never merges them.
  const entry = firstGuideFixture(snippet.fixture, fixtures);
  if (entry?.kind !== "directory") return undefined;
  const path = `${entry.sourcePath}/${snippet.file}`;
  const candidate = resolve(root, path);
  try {
    const canonical = await realpath(candidate);
    // Reject symlinks in the file or any ancestor below the checkout, not just the final entry.
    if (relative(root, canonical) !== relative(root, candidate) || !(await lstat(canonical)).isFile())
      return undefined;
    return path;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code))
    )
      return undefined;
    throw error;
  }
};

export const lintFixtureSnippets = async (
  root: string,
  sourcePath: string,
  context: {
    readonly snippets: readonly FixtureSnippet[];
    readonly fixtures: readonly GuideFixtureInventoryEntry[];
  },
): Promise<readonly GuideLintDiagnostic[]> => {
  if (context.snippets.length === 0) return [];
  const canonicalRoot = await realpath(root);
  const diagnostics: GuideLintDiagnostic[] = [];
  for (const snippet of context.snippets) {
    const path = await findSnippetFile(canonicalRoot, snippet, context.fixtures);
    if (path === undefined) {
      diagnostics.push(
        diagnostic(
          sourcePath,
          snippet.fence,
          "guide.fixture.snippet-missing",
          `Fixture snippet "${snippet.path}" must point to a regular file under the guide's local or shared fixtures root, without symlinks.`,
        ),
      );
      continue;
    }
    const content = await readFile(resolve(canonicalRoot, path), "utf8");
    // The marker speaks to lint, not to the reader, so the page does not repeat it.
    const shown = expectInvalidMarker(content) === undefined ? content : content.replace(/^[^\n]*\n/, "");
    const fileBody = shown.replace(/\r?\n$/, "");
    if (snippet.body === fileBody) continue;
    const fenceLines = snippet.body.split("\n");
    const fileLines = fileBody.split("\n");
    let first = 0;
    while (fenceLines[first] === fileLines[first]) first++;
    diagnostics.push(
      diagnostic(
        sourcePath,
        snippet.fence,
        "guide.fixture.snippet-drift",
        `Fixture snippet "${snippet.path}" differs at line ${first + 1}: fence ${JSON.stringify(fenceLines[first]) ?? "(no line)"}, file ${JSON.stringify(fileLines[first]) ?? "(no line)"}. Update the fence to match "${path}", or update that file if the fence is correct.`,
      ),
    );
  }
  return diagnostics;
};
