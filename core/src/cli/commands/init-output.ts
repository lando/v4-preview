import { RedactionService } from "@lando/redaction/service";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Renderer } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { renderAgentSkillsResult } from "./agent-skills";
import type { InitAppResult } from "./init";
import { renderInitReviewNext } from "./init-review";

export const renderInitCompletion = (result: InitAppResult, reviewed: boolean): string =>
  [
    reviewed ? renderInitReviewNext(result.directory) : `Created ${result.appName} at ${result.directory}`,
    ...result.messages.map((message) => message.split("\n").map(escapeDiagnosticText).join("\n")),
    ...(result.agentSkills === undefined ? [] : [renderAgentSkillsResult(result.agentSkills)]),
  ].join("\n");

export const makeInitWarning = Effect.fnUntraced(function* () {
  const renderer = yield* Renderer;
  const redaction = yield* RedactionService;
  const redactor = yield* redaction.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
  return (line: string) => {
    const text = redactor.redactString(line);
    return Effect.runPromise(
      renderer.id === "json" ? renderer.message.warn(text) : renderer.output.stderr(`${text}\n`),
    );
  };
});
