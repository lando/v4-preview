import { posix } from "node:path";

import type { LogSource } from "@lando/sdk/schema";
import type { ServiceBuildStepIntent } from "@lando/sdk/services";

/**
 * Inputs for {@link redirectLogSourceBuildSteps}: the resolved log sources for a
 * service plus the base that produced them. Only a Lando-built (`base: "lando"`)
 * service owns an image build phase, so only it can reify a redirect source.
 */
export interface RedirectLogSourceBuildStepsInput {
  readonly logSources: ReadonlyArray<LogSource>;
  readonly base: "l337" | "lando";
}

const redirectTarget = (stream: LogSource["stream"]): string =>
  stream === "stdout" ? "/dev/stdout" : "/dev/stderr";

const redirectStepId = (source: LogSource): string => `lando-log-redirect:${String(source.id)}`;

/**
 * Reify `strategy: "redirect"` log sources as deterministic image-build steps.
 *
 * For each redirect source on a Lando-built service the daemon's log parent is
 * created, once per distinct parent and before the first redirect into it, and
 * the path is then symlinked to `/dev/stdout` (`stream: "stdout"`) or
 * `/dev/stderr` (`stream: "stderr"`). Separate argv commands keep both steps
 * shell-free and idempotent across rebuilds. Both steps declare `user: "root"`
 * so a non-root service user cannot starve directory creation or linking under
 * system log paths.
 *
 * A non-Lando base has no build phase to redirect through (redirect sources on
 * such a service are already rejected during {@link mergeLogSources}), so this
 * returns `[]` defensively. `follow` sources are left for the provider to
 * realize inside `RuntimeProvider.logs`.
 */
export const redirectLogSourceBuildSteps = (
  input: RedirectLogSourceBuildStepsInput,
): ServiceBuildStepIntent[] => {
  if (input.base !== "lando") return [];
  // Every step commits an image layer; a parent an earlier step created needs no second `mkdir -p`.
  const created = new Set<string>();
  return input.logSources
    .filter((source) => source.strategy === "redirect")
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
    .flatMap((source) => {
      const parent = posix.dirname(String(source.path));
      const link: ServiceBuildStepIntent = {
        id: redirectStepId(source),
        phase: "build",
        command: ["ln", "-sf", redirectTarget(source.stream), String(source.path)],
        user: "root",
      };
      if (created.has(parent)) return [link];
      created.add(parent);
      return [
        {
          id: `lando-log-redirect-mkdir:${String(source.id)}`,
          phase: "build",
          command: ["mkdir", "-p", parent],
          user: "root",
        },
        link,
      ];
    });
};

/**
 * The subset of log sources a runtime follower must realize: only
 * `strategy: "follow"` sources. Redirect sources ride the `console` stream after
 * build-time reification, so they are never followed and never consult the
 * `serviceLogSources` capability.
 */
export const runtimeFollowLogSources = (logSources: ReadonlyArray<LogSource>) =>
  logSources.filter((source) => source.strategy === "follow");
