import { AsyncLocalStorage } from "node:async_hooks";
import { withCliOutputSelections } from "@lando/engine/runtime/cli-options";
import type { CliInvocationSnapshot } from "./command-lifecycle";
import type { InvocationFailureOutput } from "./failure-output";
import { DEFAULT_RESULT_FORMAT, JSON_CONTROL_OFF, type JsonControl, type ResultFormat } from "./format-flags";
import type { TraceSelection } from "./trace-selection";

interface InvocationSession {
  resultFormat: ResultFormat;
  jsonControl: JsonControl;
  jq: string | undefined;
  deprecationWarnings: boolean;
  commandId: string;
  invocation: CliInvocationSnapshot | undefined;
  trace: TraceSelection | undefined;
  failureOutput: InvocationFailureOutput | undefined;
}

const defaults: Readonly<InvocationSession> = {
  resultFormat: DEFAULT_RESULT_FORMAT,
  jsonControl: JSON_CONTROL_OFF,
  jq: undefined,
  deprecationWarnings: true,
  commandId: "cli:unknown",
  invocation: undefined,
  trace: undefined,
  failureOutput: undefined,
};
const baseline = { ...defaults };
const storage = new AsyncLocalStorage<InvocationSession>();

export const currentInvocationSession = (): InvocationSession => storage.getStore() ?? baseline;

// Nested dispatches start unselected too; a routing failure may render before flags are applied.
export const withInvocationSession = <A>(run: () => A): A =>
  withCliOutputSelections(() => storage.run({ ...defaults }, run));
