import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { attributeLintIssue } from "@lando/landofile/lint";
import { provenanceOf } from "@lando/landofile/provenance";
import { valueOriginAt } from "@lando/sdk/landofile";
import type { LoadScopedLandofile, ToolingTaskShape } from "@lando/sdk/schema";
import { Effect } from "effect";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import { projectHostCodeGrants } from "./host-code.ts";
import { findOutsideFiles } from "./outside-files.ts";

/**
 * Every tooling and event entry `lando app:trust` approves, where it records it. `contributed` holds the
 * tasks service types add, when lint could resolve them.
 */
export const lintProjectHostCode = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  file: string,
  contributed: Readonly<Record<string, ToolingTaskShape>> = {},
) {
  const { appRoot } = landofile.context;
  const { document } = landofile;
  // The script lint reports the scripts, and a directory it cannot read. Here they only name event targets.
  const scripts = yield* bunShellScriptPaths(appRoot).pipe(Effect.orElseSucceed(() => []));
  const grants = projectHostCodeGrants({
    document: { value: document },
    file,
    scripts: scripts.map(({ absolutePath }) => absolutePath),
    outsideFiles: yield* findOutsideFiles(appRoot, Object.values(document.events ?? {}).flat()),
    contributed,
    pluginCommands: yield* installedPluginCommands,
  });
  const provenance = provenanceOf(landofile);
  return grants
    .flatMap(({ items }) => items)
    .map(({ kind, path, detail }) =>
      attributeLintIssue(
        {
          rule: "landofile.host-access",
          severity: "info",
          reason: kind,
          path,
          source: (provenance && valueOriginAt(provenance.origins, path).source) ?? {
            file,
            layer: "canonical",
            path,
          },
          message: `${detail === undefined ? "" : `${detail}. `}Project host access requires approval before it takes effect.`,
        },
        "effective",
        provenance?.documents ?? [],
      ),
    );
});
