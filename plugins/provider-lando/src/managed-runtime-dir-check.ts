import {
  type ManagedRuntimeDirSeams,
  managedRuntimeBaseRemediation,
  resolveManagedRuntimeBase,
} from "@lando/container-runtime/podman/managed-runtime-base";
import { runtimeLayoutPaths } from "@lando/paths";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import type { PluginDoctorCheckContribution, PluginDoctorReport } from "@lando/sdk/plugins";
import { hostPlatformFamily } from "@lando/sdk/schema";
import { Effect } from "effect";

const CHECK = "managed-runtime-dir-base";

export interface ManagedRuntimeDirCheckSeams {
  readonly fs?: ManagedRuntimeDirSeams["fs"];
  readonly getuid?: ManagedRuntimeDirSeams["getuid"];
  readonly accountHost?: PrivateGroupHost;
}

/**
 * Whether the managed Linux runtime has a usable private runtime directory base
 * (`/run/user/<uid>` or `XDG_RUNTIME_DIR`), resolved exactly as launch and setup resolve it.
 * Read-only: no daemon, no repair, no directory creation. A rejected preferred candidate with
 * a working fallback passes; only when no candidate works does it warn with the preferred
 * candidate's reason, path, and mode.
 */
export const makeManagedRuntimeDirCheck = (
  seams: ManagedRuntimeDirCheckSeams = {},
): PluginDoctorCheckContribution => ({
  id: CHECK,
  run: Effect.fn("ManagedRuntimeDirCheck.run")(function* (input) {
    if (input.providerId !== "lando" || hostPlatformFamily(input.platform) !== "linux") return [];
    if (input.userDataRoot === undefined) return [];
    const layout = runtimeLayoutPaths(input.userDataRoot, "linux");
    const resolution = yield* resolveManagedRuntimeBase(layout.runtimeDir, {
      ...(seams.fs === undefined ? {} : { fs: seams.fs }),
      ...(seams.getuid === undefined ? {} : { getuid: seams.getuid }),
      ...(seams.accountHost === undefined ? {} : { accountHost: seams.accountHost }),
      env: input.env,
    });
    const rejected = resolution.rejected;
    if (resolution.privateRuntimeDir !== undefined && resolution.base !== undefined) {
      const fallback = rejected.length > 0;
      const fallbackPaths = rejected.map((candidate) => candidate.path);
      return [
        {
          name: CHECK,
          status: "pass",
          severity: "info",
          runtimeStatus: fallback
            ? `The managed runtime uses ${resolution.privateRuntimeDir}; the preferred base ${fallbackPaths.join(", ")} was not usable.`
            : `The managed runtime uses ${resolution.privateRuntimeDir}.`,
          context: {
            base: resolution.base,
            privateRuntimeDir: resolution.privateRuntimeDir,
            ...(fallback ? { fallbackFrom: fallbackPaths } : {}),
          },
          solutions: [],
        } satisfies PluginDoctorReport,
      ];
    }
    const preferred = rejected[0];
    if (preferred === undefined) return [];
    const remaining = rejected.length - 1;
    return [
      {
        name: CHECK,
        status: "warn",
        severity: "warn",
        runtimeStatus: `No usable private runtime directory base for the managed runtime: ${preferred.path} (${preferred.reason})${remaining > 0 ? ` and ${remaining} other rejected candidate${remaining === 1 ? "" : "s"}` : ""}.`,
        context: {
          reason: preferred.reason,
          path: preferred.path,
          ...(preferred.mode === undefined ? {} : { mode: preferred.mode }),
        },
        solutions: [
          {
            kind: "manual",
            description: `${managedRuntimeBaseRemediation(rejected)} Then rerun \`lando doctor\`.`,
          },
        ],
      } satisfies PluginDoctorReport,
    ];
  }),
});
