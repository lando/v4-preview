import {
  type BunShellScriptInspection,
  type DiscoveredBunShellScript,
  bunShellScriptPaths,
  inspectBunShellScripts,
  inspectScriptContent,
} from "@lando/landofile/bun-sh-discovery";
import { normalizeBunShellScript } from "@lando/landofile/bun-sh-metadata";
import { readBunShellScriptSource } from "@lando/landofile/bun-sh-script";
import { decodeBunShellScript } from "@lando/landofile/bun-sh-source";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Result } from "effect";
import { canonicalCacheJson } from "./canonical.ts";

import {
  type CommandScriptFingerprint,
  type ScriptFreshnessPolicy,
  verifyIndexedScripts,
} from "./command-script-observations.ts";

const metadataDigest = (script: DiscoveredBunShellScript): string => {
  const task = Result.getOrThrowWith(normalizeBunShellScript(script), (error) => error);
  return sha256Hex(
    canonicalCacheJson({
      relativePath: script.relativePath,
      frontMatter: script.frontMatter,
      input: task.input,
    }),
  );
};

export const fingerprintsFromInspection = (
  inspection: BunShellScriptInspection,
): readonly CommandScriptFingerprint[] => {
  const io = inspection.problems.find((problem) => problem.io);
  if (io !== undefined) throw io.error;
  const scripts = new Map(inspection.scripts.map((script) => [script.relativePath, script]));
  return inspection.files.map((file) => {
    const script = scripts.get(file.relativePath);
    return script === undefined
      ? { ...file, kind: "invalid" }
      : { ...file, kind: "valid", metadataDigest: metadataDigest(script) };
  });
};

export const commandScriptFingerprints = async (
  appRoot: string,
): Promise<readonly CommandScriptFingerprint[]> =>
  fingerprintsFromInspection(await Effect.runPromise(inspectBunShellScripts({ appRoot })));

export const dispatchScriptFreshness = (includeInventory = false): ScriptFreshnessPolicy => ({
  read: (appRoot, path) => Effect.runPromise(readBunShellScriptSource(appRoot, path)),
  changed: async (cached, source) => {
    if (cached.kind === "invalid") return "stale";
    const { script } = await Effect.runPromise(
      inspectScriptContent(source.path, cached.relativePath, decodeBunShellScript(source.bytes)),
    );
    return script !== undefined && metadataDigest(script) === cached.metadataDigest ? "keep" : "stale";
  },
  ...(includeInventory
    ? {
        inventory: async (appRoot) =>
          (await Effect.runPromise(bunShellScriptPaths(appRoot))).map(({ relativePath }) => relativePath),
      }
    : {}),
});

export const commandScriptsFresh = async (
  appRoot: string,
  scripts: readonly CommandScriptFingerprint[] | undefined,
  includeInventory = false,
): Promise<boolean> =>
  (await verifyIndexedScripts(appRoot, scripts, dispatchScriptFreshness(includeInventory))) !== null;
