import {
  gitIgnoreConfigSourceCause,
  gitIgnoreManualRemedy,
  gitIgnoreUnsafeRemedy,
  planGitGlobalIgnore,
} from "@lando/engine/services/git-global-ignore";
import { formatPermissionMode } from "@lando/paths/private-write";
import { PathsService } from "@lando/sdk/services";
import { Effect } from "effect";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";

export const gitGlobalIgnoreDoctor = Effect.fn("Doctor.gitGlobalIgnore")(function* (
  env: Readonly<Record<string, string | undefined>>,
  redact: (value: string) => string,
): Effect.fn.Return<readonly DoctorFinding[], never, PathsService> {
  const { userDataRoot } = (yield* PathsService).roots;
  const plan = yield* planGitGlobalIgnore({ env, userDataRoot });
  const name = "git-global-ignore";
  switch (plan.status) {
    case "unavailable":
      return [];
    case "unsafe": {
      const path = plan.path === undefined ? undefined : redact(plan.path);
      const mode = plan.mode === undefined ? undefined : formatPermissionMode(plan.mode);
      const configSource = plan.configSource === undefined ? undefined : redact(plan.configSource);
      const cause = gitIgnoreConfigSourceCause({
        reason: plan.reason,
        ...(path === undefined ? {} : { path }),
        ...(configSource === undefined ? {} : { configSource }),
      });
      if (plan.missing !== undefined) {
        const targetPath = redact(plan.targetPath ?? plan.path ?? "");
        const missing = plan.missing;
        if (missing.length === 0) {
          return [
            passCheckNamed({
              name,
              context: {
                reason: plan.reason,
                ...(path === undefined ? {} : { path }),
                ...(mode === undefined ? {} : { mode }),
                targetPath,
                managed: "no",
              },
            }),
          ];
        }
        const manual = gitIgnoreManualRemedy({
          reason: plan.reason,
          ...(path === undefined ? {} : { path }),
          targetPath,
          missing,
          ...(configSource === undefined ? {} : { configSource }),
          ...(plan.kind === undefined ? {} : { kind: plan.kind }),
          ...(plan.pathSetting === undefined ? {} : { pathSetting: plan.pathSetting }),
          ...(plan.workTreeKind === undefined ? {} : { workTreeKind: plan.workTreeKind }),
          ...(plan.workTreeRelocatable === undefined
            ? {}
            : { workTreeRelocatable: plan.workTreeRelocatable }),
        });
        return [
          warnCheck({
            name,
            subject: targetPath,
            recovery: "manual",
            context: {
              reason: plan.reason,
              ...(path === undefined ? {} : { path }),
              ...(mode === undefined ? {} : { mode }),
              targetPath,
              managed: "no",
              missing: missing.join(", "),
            },
            solutions: [
              {
                kind: "manual",
                description:
                  cause === undefined
                    ? manual
                    : `Lando won't edit your global Git ignore file because ${cause}. ${manual}`,
              },
            ],
          }),
        ];
      }
      const remedy = gitIgnoreUnsafeRemedy({
        reason: plan.reason,
        ...(path === undefined ? {} : { path }),
        ...(configSource === undefined ? {} : { configSource }),
        ...(plan.kind === undefined ? {} : { kind: plan.kind }),
        ...(plan.pathSetting === undefined ? {} : { pathSetting: plan.pathSetting }),
        ...(plan.workTreeKind === undefined ? {} : { workTreeKind: plan.workTreeKind }),
        ...(plan.workTreeRelocatable === undefined ? {} : { workTreeRelocatable: plan.workTreeRelocatable }),
      });
      return [
        warnCheck({
          name,
          ...(path === undefined ? {} : { subject: path }),
          recovery: "manual",
          context: {
            reason: plan.reason,
            ...(path === undefined ? {} : { path }),
            ...(mode === undefined ? {} : { mode }),
          },
          solutions: [
            {
              kind: "manual",
              description:
                cause === undefined
                  ? remedy
                  : `Lando won't edit your global Git ignore file because ${cause}. ${remedy}`,
            },
          ],
        }),
      ];
    }
    case "inspected": {
      const path = redact(plan.path);
      if (plan.missing.length === 0) return [passCheckNamed({ name, context: { path } })];
      const missing = plan.missing.join(", ");
      return [
        warnCheck({
          name,
          recovery: "manual",
          context: { path, missing },
          solutions: [
            {
              kind: "manual",
              ...(plan.install
                ? {
                    command: "lando setup",
                    description: `Run \`lando setup\` to restore missing global Git ignore rules: ${missing}.`,
                  }
                : {
                    description: `Review the existing Lando block in ${path} and add the missing Git ignore rules: ${missing}.`,
                  }),
            },
          ],
        }),
      ];
    }
  }
});
