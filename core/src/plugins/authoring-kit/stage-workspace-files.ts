import { posix } from "node:path";

import { isSafePathSegment } from "../../path-segment.ts";
import type { AuthoringKitFile } from "./plan.ts";

// Only batch distinct siblings. Unusual spellings (including Unicode and Windows
// short names) keep the installer's original serial behavior.
const independentSiblings = (files: readonly AuthoringKitFile[]): boolean => {
  const parents = new Set<string>();
  const names = new Set<string>();
  for (const { path } of files) {
    if (!/^[A-Za-z0-9@._+/-]+$/u.test(path) || !path.split("/").every(isSafePathSegment)) return false;
    parents.add(posix.dirname(path));
    names.add(posix.basename(path).toLowerCase());
  }
  return parents.size === 1 && names.size === files.length;
};

export const stageWorkspaceFiles = async (
  files: readonly AuthoringKitFile[],
  write: (file: AuthoringKitFile) => Promise<void>,
): Promise<void> => {
  for (let offset = 0; offset < files.length; offset += 8) {
    const group = files.slice(offset, offset + 8);
    if (independentSiblings(group)) {
      // Cleanup must wait for every started write. Report failures in input order.
      const results = await Promise.allSettled(group.map(async (file) => write(file)));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } else {
      for (const file of group) await write(file);
    }
  }
};
