import { relative, resolve, sep } from "node:path";
import type { Root } from "mdast";
import {
  type SourceLinkInventory,
  describeSourceLink,
  sourceLinkNodes,
} from "../../docs/src/lib/source-links.ts";
import { type GuideLintDiagnostic, diagnostic } from "./lint-diagnostic.ts";

export const lintGuideLinks = (
  sourcePath: string,
  root: Root,
  inventory: SourceLinkInventory,
): ReadonlyArray<GuideLintDiagnostic> => {
  const source = resolve(inventory.repoRoot, sourcePath);
  if (!source.startsWith(`${resolve(inventory.repoRoot, "docs/guides")}${sep}`)) return [];
  const isGuide = (target: string): boolean => {
    const path = relative(inventory.repoRoot, target).split(sep).join("/");
    return (
      path.endsWith(".mdx") && (path.startsWith("docs/guides/") || /^recipes\/[^/]+\/README\.mdx$/.test(path))
    );
  };
  const diagnostics: GuideLintDiagnostic[] = [];
  for (const link of sourceLinkNodes(root)) {
    const target = describeSourceLink(link.url, source, inventory);
    if (target.kind === "missing" && isGuide(target.sourcePath))
      diagnostics.push(
        diagnostic(
          sourcePath,
          link,
          "guide.link.target",
          `Guide link ${link.url} has no published MDX target.`,
        ),
      );
    if (target.kind === "page" && isGuide(target.sourcePath) && !target.authoredAsSource)
      diagnostics.push(
        diagnostic(
          sourcePath,
          link,
          "guide.link.source-path",
          `Link to a guide or recipe with a relative .mdx source path: use ${target.sourceUrl} instead of ${link.url}.`,
        ),
      );
  }
  return diagnostics;
};
