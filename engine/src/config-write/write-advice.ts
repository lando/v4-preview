import { quoteShellPath } from "@lando/paths/shell-quote";
import { type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";

export interface ConfigWriteAdvice {
  readonly file: string;
  readonly configCommand: string;
  readonly local?: boolean;
}

export const writeConfigCommand = (
  { configCommand, local }: Pick<ConfigWriteAdvice, "configCommand" | "local">,
  verb: "set" | "unset" | "edit",
) => `${configCommand} ${verb}${local && verb !== "edit" ? " --local" : ""}`;

export const editConfigInstruction = (advice: ConfigWriteAdvice) =>
  advice.local ? `Edit \`${advice.file}\` by hand` : `Use \`${writeConfigCommand(advice, "edit")}\``;

export const documentSizeRemediation = "Make room in the config file, then retry.";

/** A template command, never authored values: they may hold secrets. */
export const replacementSuggestion = (
  advice: ConfigWriteAdvice,
  path: ValidationIssuePath,
  type = "yaml",
): string => {
  const selector = formatValidationIssuePath(path);
  const command = `${writeConfigCommand(advice, "set")} ${quoteShellPath(selector)} "<value>"${type === "infer" ? "" : ` --type ${type}`}`;
  return `Replace \`${selector}\` as a whole: \`${command}\`, where \`<value>\` is a template for its complete new value.`;
};
