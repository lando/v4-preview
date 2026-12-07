import { type CliInvocationContext, processInvocationContext } from "../runtime/invocation-context";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { type ToolingHelpEntry, renderCommandHelp, renderToolingHelp } from "./cli-help";
import { invocationColorMode } from "./color-selection";
import { activeRendererMode, activeResultFormat, emitResultLine } from "./compiled-runtime";
import { landoFlagsForPolicy, specOwnerPolicy, toolingPolicy } from "./flag-claims";
import { formatFlagDefsForCommand } from "./format-flag-metadata";
import { commandResultFormats, isEnvelopeResultFormat } from "./format-flags";
import { toolingHelpFields } from "./help-command-descriptor";
import { commandHelpInput } from "./help-command-input";
import { redactHelpText } from "./help-redaction";
import { shouldStyleHelp } from "./help-style";
import { printMachineHelpTarget } from "./help-target";
import { resolutionLine } from "./token-resolution";
import type { ToolingReach } from "./tooling-route";

/**
 * Print a built-in's help; `names` are the spellings that reach it under the effective alias policy,
 * and `resolution` is how the typed token reached it.
 */
export const printCommandHelp = (
  entry: BuiltInCommandEntry,
  reach: ToolingReach,
  context: CliInvocationContext = processInvocationContext(),
): Promise<void> => {
  const { names, resolution } = reach;
  const format = activeResultFormat();
  if (isEnvelopeResultFormat(format)) {
    return printMachineHelpTarget(
      {
        canonicalId: entry.spec.id,
        typeable: names.primary,
        extras: [...names.extras],
        summary: entry.spec.summary,
        source: "built-in",
        advertisedFormats: [...commandResultFormats(entry.spec)],
        input: commandHelpInput(entry.spec),
        ...(entry.spec.examples === undefined ? {} : { examples: entry.spec.examples }),
        landoFlags: landoFlagsForPolicy(specOwnerPolicy(entry.spec, formatFlagDefsForCommand(entry.spec))),
        resolution,
      },
      format,
      context,
    );
  }
  return emitResultLine(
    renderCommandHelp(entry, names, {
      styled: shouldStyleHelp({
        isTTY: context.io.stdoutIsTTY === true,
        colorMode: invocationColorMode(context),
        rendererMode: activeRendererMode(),
      }),
      resolution: resolutionLine(resolution, { id: entry.spec.id, source: "built-in" }),
    }),
    context,
  );
};

export const printToolingHelp = (
  entry: ToolingHelpEntry,
  reach: ToolingReach,
  context: CliInvocationContext = processInvocationContext(),
): Promise<void> => {
  const { names, resolution } = reach;
  const availability = entry.availability;
  let policy: ReturnType<typeof toolingPolicy>;
  switch (availability._tag) {
    case "Ready":
      policy = toolingPolicy(availability.input, availability.wrapper === true ? { wrapper: true } : {});
      break;
    case "Disabled":
      policy = toolingPolicy(undefined, { disabled: true });
      break;
    case "Unavailable":
      policy = toolingPolicy(undefined, {});
      break;
    default:
      return availability satisfies never;
  }
  const format = activeResultFormat();
  if (isEnvelopeResultFormat(format)) {
    return printMachineHelpTarget(
      {
        canonicalId: entry.id,
        typeable: names.primary,
        extras: [...names.extras],
        summary: entry.summary,
        source: "tooling",
        ...toolingHelpFields(availability),
        landoFlags: landoFlagsForPolicy(policy),
        resolution,
      },
      format,
      context,
    );
  }
  return redactHelpText(
    renderToolingHelp(entry, {
      styled: shouldStyleHelp({
        isTTY: context.io.stdoutIsTTY === true,
        colorMode: invocationColorMode(context),
        rendererMode: activeRendererMode(),
      }),
      names,
      resolution: resolutionLine(resolution, { id: entry.id, source: "tooling" }),
    }),
    context,
  ).then((text) => emitResultLine(text, context));
};
