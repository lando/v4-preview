import type { BunShellScriptSource } from "@lando/landofile/bun-sh-source";
import { sha256Hex } from "@lando/sdk/digest";

export type CommandScriptFingerprint = {
  readonly relativePath: string;
  readonly contentDigest: string;
} & (
  | { readonly kind: "valid"; readonly metadataDigest: string }
  | { readonly kind: "invalid"; readonly metadataDigest?: never }
);

export interface ScriptFreshnessPolicy {
  readonly read: (appRoot: string, relativePath: string) => Promise<BunShellScriptSource | undefined>;
  readonly changed: (
    script: CommandScriptFingerprint,
    source: BunShellScriptSource,
  ) => Promise<"keep" | "drop" | "stale">;
  readonly inventory?: (appRoot: string) => Promise<readonly string[]>;
}

/** Null means a script cannot be proved fresh; otherwise return the paths excluded by the reader. */
export const verifyIndexedScripts = async (
  appRoot: string,
  scripts: readonly CommandScriptFingerprint[] | undefined,
  policy: ScriptFreshnessPolicy,
): Promise<readonly string[] | null> => {
  if (scripts === undefined) return null;
  if (policy.inventory !== undefined) {
    const current = new Set(await policy.inventory(appRoot));
    if (current.size !== scripts.length || scripts.some((script) => !current.has(script.relativePath)))
      return null;
  }
  const observations = await Promise.all(
    scripts.map(async (script) => {
      const source = await policy.read(appRoot, script.relativePath);
      if (source === undefined) return { kind: "stale" } as const;
      if (sha256Hex(source.bytes) === script.contentDigest) return { kind: "keep" } as const;
      return { kind: await policy.changed(script, source), path: script.relativePath };
    }),
  );
  if (observations.some(({ kind }) => kind === "stale")) return null;
  return observations.flatMap((observation) => (observation.kind === "drop" ? [observation.path] : []));
};
