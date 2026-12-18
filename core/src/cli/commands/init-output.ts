import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { uiDocument, uiKv, uiList, uiSection } from "@lando/sdk/ui";
import { Effect } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { renderAgentSkillsResult } from "./agent-skills";
import type { InitAppResult } from "./init";
import { renderInitReviewNext } from "./init-review";

export const renderInitCompletion = (
  result: InitAppResult,
  reviewed: boolean,
  ctx?: RenderContext,
): string => {
  const safeMessages = result.messages.map((message) =>
    message.split("\n").map(escapeDiagnosticText).join("\n"),
  );
  const sections = [
    ...(safeMessages.length === 0 ? [] : [uiSection("notes", [uiList(safeMessages, { style: "bullet" })])]),
    ...(result.agentSkills === undefined
      ? []
      : [uiSection("agent skills", [uiList([renderAgentSkillsResult(result.agentSkills)])])]),
  ];
  return renderUiResult(
    uiDocument({
      title: `Created ${result.appName}`,
      tone: "ok",
      blocks: [uiKv([{ label: "directory", value: result.directory }])],
      ...(sections.length === 0 ? {} : { sections }),
      nextSteps: reviewed ? ["lando app:config", "lando start"] : ["lando start"],
      footer: "ready",
    }),
    ctx,
    () =>
      [
        reviewed
          ? renderInitReviewNext(result.directory)
          : `Created ${result.appName} at ${result.directory}`,
        ...safeMessages,
        ...(result.agentSkills === undefined ? [] : [renderAgentSkillsResult(result.agentSkills)]),
      ].join("\n"),
  );
};

/** Recipe acquisition reports through plain callbacks; publish each warning in the invocation's context. */
export const makeInitWarning = Effect.fnUntraced(function* () {
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  return (warning: LandoCommandWarning) => run(publishCommandWarnings([warning]));
});
