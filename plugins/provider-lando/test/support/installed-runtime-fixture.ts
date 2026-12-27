import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MANAGED_RUNTIME_BUNDLE_MARKER } from "@lando/container-runtime/podman/managed-status";
import type { RootlessProbes } from "../../src/rootless-preflight.ts";

export const allPrereqs = (): ReturnType<RootlessProbes["probe"]> => ({
  subidConfigured: true,
  subidRangeSufficient: true,
  subidRangesDisjoint: true,
  hasUidmapTools: true,
  cgroupsV2Delegated: true,
  xdgRuntimeDir: { privateRuntimeDir: "/run/user/1000/lando-test", base: "/run/user/1000", rejected: [] },
});

export const TEST_INSTALLED_RUNTIME_VERSION = "0.1.8" as const;

export const installLinuxRuntimeFixture = async (
  runtimeBinDir: string,
  version: string = TEST_INSTALLED_RUNTIME_VERSION,
): Promise<string> => {
  await mkdir(runtimeBinDir, { recursive: true, mode: 0o700 });
  const podmanBin = join(runtimeBinDir, "podman");
  await writeFile(podmanBin, "#!/bin/sh\necho 'podman version 6.0.2'\n", "utf8");
  await chmod(podmanBin, 0o755);
  await writeFile(join(runtimeBinDir, MANAGED_RUNTIME_BUNDLE_MARKER), `${version}\n`, "utf8");
  return podmanBin;
};
