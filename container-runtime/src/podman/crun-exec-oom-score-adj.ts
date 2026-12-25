import type { LandoCommandWarning } from "@lando/sdk/schema";
import { Option, Schema } from "effect";
import { podmanVersionMeetsFloor } from "./version-floor.ts";

// crun 1.31 applies the exec process's oomScoreAdj. Podman before 6.2.1 asks for the value the
// compat create API stored (always 0), which a rootless service whose floor the systemd user
// manager raised cannot set, so every exec fails. Remove this module and its callers once
// MINIMUM_PODMAN_VERSION reaches 6.2.1: every supported Podman then clamps the exec value.
export const CRUN_EXEC_OOM_SCORE_ADJ_ISSUE = "https://github.com/containers/crun/issues/2466";
export const PODMAN_EXEC_OOM_SCORE_ADJ_FIX = "6.2.1";
export const CRUN_EXEC_DENIED = "LANDO_CRUN_EXEC_DENIED";

export const CRUN_EXEC_OOM_SCORE_ADJ_REMEDIATION = `Upgrade Podman to ${PODMAN_EXEC_OOM_SCORE_ADJ_FIX} or later, or switch to the Lando-managed runtime with \`lando setup --provider=lando\`.`;

const RootlessCrunInfo = Schema.Struct({
  version: Schema.Struct({ Version: Schema.String }),
  host: Schema.Struct({
    ociRuntime: Schema.Struct({ name: Schema.Literal("crun"), version: Schema.String }),
    security: Schema.Struct({ rootless: Schema.Literal(true) }),
  }),
});

// libpod reports the runtime's `--version` banner; its first line is `crun version 1.31`.
const CRUN_BANNER_VERSION = /^crun version ((\d+)\.(\d+)(?:\.\d+)?)/u;

export const crunExecAdvisory = (info: unknown): LandoCommandWarning | undefined => {
  const decoded = Schema.decodeUnknownOption(RootlessCrunInfo)(info);
  if (Option.isNone(decoded)) return undefined;
  const podmanVersion = decoded.value.version.Version;
  const banner = CRUN_BANNER_VERSION.exec(decoded.value.host.ociRuntime.version);
  if (banner === null) return undefined;
  const [, crunVersion = ""] = banner;
  const major = Number(banner[2]);
  const minor = Number(banner[3]);
  const crunAppliesExecOomScoreAdj = major > 1 || (major === 1 && minor >= 31);
  if (!crunAppliesExecOomScoreAdj || podmanVersionMeetsFloor(podmanVersion, PODMAN_EXEC_OOM_SCORE_ADJ_FIX)) {
    return undefined;
  }
  return {
    code: CRUN_EXEC_DENIED,
    message: `Rootless Podman ${podmanVersion} with crun ${crunVersion} cannot run commands in containers when its service inherits a raised oom_score_adj, as it does under the systemd user manager (${CRUN_EXEC_OOM_SCORE_ADJ_ISSUE}).`,
    remediation: CRUN_EXEC_OOM_SCORE_ADJ_REMEDIATION,
    context: { podmanVersion, crunVersion, issue: CRUN_EXEC_OOM_SCORE_ADJ_ISSUE },
  };
};

// Podman writes this on the attach stream, before the requested command runs, and reports exit 126.
const CRUN_EXEC_OOM_SCORE_ADJ_DENIAL = /write to `?\/proc\/self\/oom_score_adj`?: Permission denied/u;

export const isCrunExecOomScoreAdjDenial = (text: string): boolean =>
  CRUN_EXEC_OOM_SCORE_ADJ_DENIAL.test(text);
