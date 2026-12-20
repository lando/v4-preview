import { planGitGlobalIgnore } from "@lando/engine/services/git-global-ignore";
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
    case "unsafe":
      return [
        warnCheck({
          name,
          recovery: "manual",
          context: { reason: "unverified" },
          solutions: [
            {
              kind: "manual",
              description:
                "Check your global Git configuration and that its excludes file, the config file naming it, and their parent directories are owned by you and not writable by a shared group or by others (chmod g-w,o-w), then run `lando setup`.",
            },
          ],
        }),
      ];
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
