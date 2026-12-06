import {
  type ResultFormat,
  isMachineResultFormat,
  scanFormatFlags,
  selectResultFormat,
} from "./format-flags";
import { currentInvocationSession } from "./invocation-session-state";
import { activeRendererMode, setActiveRendererMode } from "./renderer-mode-state";
import { failureRendererSelection } from "./renderer-selection";

export interface InvocationFailureOutput {
  readonly globals: ReadonlyArray<string>;
  /** After-name refusal selections choose the output mode but cannot tune diagnostics. */
  readonly outputArgv?: ReadonlyArray<string>;
  readonly configRenderer: string | undefined;
  /** Undefined means infer on failure; false proves no stdout payload is requested. */
  readonly payloadStdout?: boolean;
}

type FailureMode = { readonly rendererMode: "plain" | "json"; readonly resultFormat: ResultFormat };

/** Invalid selections cannot mask the failure or override valid output intent. */
export const preCommandOutputMode = (input: {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configRenderer?: string | undefined;
}): FailureMode => {
  const { argv, env, configRenderer } = input;
  const renderer = failureRendererSelection({ env, configValue: configRenderer });
  const flags = scanFormatFlags(argv, renderer.read);
  const resultFormat = selectResultFormat(flags, { rendererMode: renderer.resolve() }).format;
  return { rendererMode: isMachineResultFormat(resultFormat) ? "json" : "plain", resultFormat };
};

/** Applied-selection conflicts preserve their own refusal format, not lenient precedence. */
export const refusalOutputMode = (): FailureMode => {
  const { resultFormat, jsonControl, jq } = currentInvocationSession();
  if (resultFormat === "ndjson") return { rendererMode: "json", resultFormat };
  if (activeRendererMode() === "json" || jsonControl.mode !== "off" || jq !== undefined)
    return { rendererMode: "json", resultFormat: "json" };
  return { rendererMode: "plain", resultFormat: "text" };
};

/** Read recorded ownership lazily; raw argv is evidence only before a split. */
export const applyFailureOutputMode = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): FailureMode => {
  const session = currentInvocationSession();
  const intent = session.failureOutput;
  const output = preCommandOutputMode({
    argv: intent?.outputArgv ?? intent?.globals ?? argv,
    env,
    configRenderer: intent?.configRenderer,
  });
  setActiveRendererMode(output.rendererMode);
  session.resultFormat = output.resultFormat;
  return output;
};
