import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { Effect } from "effect";
import { renderAgentSkillsResult } from "./agent-skills";
import type { InitAppResult } from "./init";
import { renderInitReviewNext } from "./init-review";

export const renderInitCompletion = (result: InitAppResult, reviewed: boolean): string =>
  [
    reviewed ? renderInitReviewNext(result.directory) : `Created ${result.appName} at ${result.directory}`,
    ...result.messages.map((message) => message.split("\n").map(escapeDiagnosticText).join("\n")),
    ...(result.agentSkills === undefined ? [] : [renderAgentSkillsResult(result.agentSkills)]),
  ].join("\n");

/** Recipe acquisition reports through plain callbacks; publish each warning in the invocation's context. */
export const makeInitWarning = Effect.fnUntraced(function* () {
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  return (warning: LandoCommandWarning) => run(publishCommandWarnings([warning]));
});
