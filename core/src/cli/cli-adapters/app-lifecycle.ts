import { dirname } from "node:path";

import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { type CliInvocationContext, processInvocationContext } from "../../runtime/invocation-context";
import { makeLandoRuntime } from "../../runtime/layer";
import { setupSpec } from "../command-specs/meta/setup";
import type { CommandTokens } from "../command-tokens";
import { compiledCommandInputFromArgv } from "../compiled-input";
import {
  activeCommandId,
  activeDeprecationWarnings,
  activeJq,
  activeProjectResultKeys,
  activeRendererMode,
  activeResultFormat,
  commandErrorMessage,
  getActiveCommandInvocation,
} from "../compiled-runtime";
import { runWithRendererHandling } from "../renderer-boundary";

export const runSetup = async (
  tokens: CommandTokens,
  signal?: AbortSignal,
  context: CliInvocationContext = processInvocationContext(),
): Promise<void> => {
  const installDir = dirname(process.execPath);
  const input = compiledCommandInputFromArgv("meta:setup", tokens.argv, { tokens, context });
  const projectResultKeys = activeProjectResultKeys();
  const jqExpression = activeJq();
  await runWithRendererHandling(
    setupSpec.run({
      installDir,
      flags: input.flags,
    }),
    {
      context,
      runtime: makeLandoRuntime(
        cliRuntimeOptions(
          {
            bootstrap: "provider",
            plugins: { policy: "discovery" },
            // `--no-interactive` makes the whole invocation non-interactive, including elevation.
            ...(input.flags["no-interactive"] === true ? { interaction: "non-interactive" as const } : {}),
          },
          context.env,
          context.coldConfig,
        ),
      ),
      rendererMode: activeRendererMode(),
      resultFormat: activeResultFormat(),
      ...(projectResultKeys === undefined ? {} : { projectResultKeys }),
      ...(jqExpression === undefined ? {} : { jqExpression }),
      command: setupSpec.id,
      ...(signal === undefined ? {} : { signal }),
      invocation: getActiveCommandInvocation() ?? {
        commandId: setupSpec.id,
        argv: input.argv,
        args: input.args,
        flags: input.flags,
        cwd: context.cwd,
      },
      resultSchema: setupSpec.resultSchema,
      deprecationWarnings: activeDeprecationWarnings(),
      render: (value, ctx) => setupSpec.render?.(value, undefined, ctx),
      formatError: (failure, redactor) => {
        const message = commandErrorMessage(failure, activeCommandId(), redactor, context);
        return activeRendererMode() === "json"
          ? message
          : `${message}\nLANDO_INSTALL_DIR="${redactor.redactString(installDir)}"`;
      },
      formatErrorAlreadyRedacted: true,
    },
  );
};
