import type { CommandWarningsLedger } from "@lando/engine/services/command-warnings";
import { projectRetainedEvent } from "@lando/engine/services/event-service";
import { renderJsonLine, renderVerboseLine, warningNoticeText } from "@lando/sdk/renderer";
import type { Redactor } from "@lando/sdk/secrets";
import type { LandoEvent } from "@lando/sdk/services";
import type { RendererMode } from "./renderer-selection";
import type { TerminalWrite } from "./terminal-document";

/** One painted warning: a diagnostic line, or the renderer's own warning message. */
type WarningWrite =
  | { readonly channel: "stderr"; readonly text: string }
  | {
      readonly channel: "warning";
      readonly text: string;
    };

/**
 * One warning in the run's own format. The structured modes re-project the event with the
 * schema-aware projection the bus uses, so declared keys and literal discriminants survive and
 * every field is kept; a free-text scan of the rendered line would mask the event's own name.
 * Plain and Lando compose the notice from separately projected fields.
 */
const warningWrite = (
  mode: RendererMode,
  event: LandoEvent,
  redactor: Redactor,
): WarningWrite | undefined => {
  switch (mode) {
    case "json": {
      const line = renderJsonLine(projectRetainedEvent(redactor, event));
      return line === null ? undefined : { channel: "stderr", text: `${line}\n` };
    }
    case "verbose":
      return { channel: "stderr", text: `${renderVerboseLine(projectRetainedEvent(redactor, event))}\n` };
    case "lando":
    case "plain": {
      const text = warningNoticeText(projectRetainedEvent(redactor, event));
      return text === undefined ? undefined : { channel: "warning", text };
    }
    default:
      return mode satisfies never;
  }
};

/**
 * The terminal writes that report warnings no narration consumer rendered, in order. They are
 * painted with the redactor as it is now, so a token registered after the warning was published is
 * still masked where people read it.
 */
export const warningSuffixWrites = (
  mode: RendererMode,
  ledger: CommandWarningsLedger,
  covered: number,
  redactor: Redactor,
): ReadonlyArray<TerminalWrite> => {
  const omission = ledger.omissionEvent();
  const events = ledger.eventsBetween(covered, ledger.count());
  return (omission === undefined ? events : [...events, omission]).flatMap((event) => {
    const write = warningWrite(mode, event, redactor);
    return write === undefined ? [] : [write];
  });
};
