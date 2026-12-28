import { delimiter, dirname, relative, resolve } from "node:path";
import { Schema } from "effect";
import type { CliInvocationContext } from "../../runtime/invocation-context";
import { defaultShellenvShell, shellenvActivation } from "./shellenv";

const resultFields = {
  path: Schema.String,
  version: Schema.String,
  nextCommands: Schema.Array(Schema.String),
};
const setupCommand = "lando setup";

export const InstallResultSchema = Schema.Union([
  Schema.Struct({ ...resultFields, status: Schema.Literals(["installed", "unchanged"]) }),
  Schema.Struct({ ...resultFields, status: Schema.Literal("updated"), fromVersion: Schema.String }),
]);
type InstallResult = typeof InstallResultSchema.Type;
type InstallChange =
  | Omit<Extract<InstallResult, { status: "installed" | "unchanged" }>, "nextCommands">
  | Omit<Extract<InstallResult, { status: "updated" }>, "nextCommands">;

export const installResult = (
  change: InstallChange,
  { cwd, env }: Pick<CliInvocationContext, "cwd" | "env">,
): InstallResult => {
  const { path, status } = change;
  const searchPath =
    process.platform === "win32"
      ? Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1]
      : env.PATH;
  const onPath = searchPath
    ?.split(delimiter)
    .some((entry) => relative(dirname(path), resolve(cwd, entry)) === "");
  return {
    ...change,
    nextCommands: [
      ...(onPath ? [] : [shellenvActivation(defaultShellenvShell(process.platform, env), path)]),
      ...(status === "installed" ? [setupCommand] : []),
    ],
  };
};

const installHeadline = (result: InstallResult): string => {
  switch (result.status) {
    case "installed":
      return `Installed Lando ${result.version}`;
    case "updated":
      return `Updated Lando from ${result.fromVersion} to ${result.version}`;
    case "unchanged":
      return `Lando ${result.version} is already installed`;
    default:
      return result satisfies never;
  }
};

export const renderInstallResult = (result: InstallResult): string =>
  [
    `${installHeadline(result)}\nPath: ${result.path}`,
    ...result.nextCommands.map(
      (command) => `${command === setupCommand ? "Set up Lando" : "Activate this shell"}:\n${command}`,
    ),
  ].join("\n\n");
