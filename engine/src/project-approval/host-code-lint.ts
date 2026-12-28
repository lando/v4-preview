import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { attributeLintIssue } from "@lando/landofile/lint";
import { provenanceOf } from "@lando/landofile/provenance";
import { valueOriginAt } from "@lando/sdk/landofile";
import { ConfigLintRule, type LoadScopedLandofile } from "@lando/sdk/schema";
import { Effect } from "effect";
import { type HostCodeDocument, loadedHostCode } from "../planner/planned-host-code.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import { projectHostCodeGrants } from "./host-code.ts";
import { lintApproval } from "./masking.ts";
import { findOutsideFiles } from "./outside-files.ts";

/**
 * Every tooling and event entry `lando app:trust` approves, where it records it. `document` is what lint
 * resolved with `plannedHostCode`, or the loaded document when it could not.
 */
export const lintProjectHostCode = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  file: string,
  document: HostCodeDocument = loadedHostCode(landofile),
) {
  const { appRoot } = landofile.context;
  // The script lint reports the scripts, and a directory it cannot read. Here they only name event targets.
  const scripts = yield* bunShellScriptPaths(appRoot).pipe(Effect.orElseSucceed(() => []));
  const grants = projectHostCodeGrants({
    document: {
      value: document.value,
      sites: document.sites,
      environmentSites: document.environmentSites,
    },
    file,
    scripts: scripts.map(({ absolutePath }) => absolutePath),
    outsideFiles: yield* findOutsideFiles(appRoot, Object.values(document.value.events ?? {}).flat()),
    pluginCommands: yield* installedPluginCommands,
  });
  const provenance = provenanceOf(landofile);
  return yield* Effect.forEach(
    grants.flatMap(({ items }) => items),
    (item) =>
      Effect.map(lintApproval(item), (approval) => {
        const { kind, path } = item;
        return attributeLintIssue(
          {
            rule: ConfigLintRule.LandofileHostAccess,
            severity: "info",
            reason: kind,
            path,
            source: document.originAt?.(path) ??
              (provenance && valueOriginAt(provenance.origins, path).source) ?? {
                file,
                layer: "canonical",
                path,
              },
            ...approval,
          },
          "effective",
          provenance?.documents ?? [],
        );
      }),
  );
});
