import { type LandofileProvenance, versionConstraintsFor } from "@lando/landofile/provenance";
import { sha256Hex } from "@lando/sdk/digest";
import type { LandofileShape } from "@lando/sdk/schema";
import { canonicalCacheJson } from "./canonical.ts";

export const deriveAppCommandToolingFingerprint = (
  landofile: LandofileShape,
  provenance: LandofileProvenance | undefined,
): string =>
  sha256Hex(
    canonicalCacheJson({
      services: landofile.services ?? null,
      tooling: landofile.tooling ?? null,
      toolingDefaults: landofile.toolingDefaults ?? null,
      commandAliases: landofile.commandAliases ?? null,
      includes: landofile.includes ?? null,
      versionConstraints: versionConstraintsFor(provenance, landofile, ".lando.yml"),
    }),
  );
