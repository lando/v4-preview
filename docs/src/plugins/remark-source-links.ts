import type { Root } from "mdast";
import type { VFile } from "vfile";
import { type SourceLinkInventory, resolveSourceLink, sourceLinkNodes } from "../lib/source-links.ts";

export const remarkSourceLinks =
  (inventory: SourceLinkInventory) =>
  (tree: Root, file: VFile): void => {
    if (!file.path) return;
    for (const link of sourceLinkNodes(tree)) link.url = resolveSourceLink(link.url, file.path, inventory);
  };
