import { delimiter, resolve } from "node:path";
import { sameRealpath } from "@lando/paths";
import { uiCode, uiDocument, uiKv, uiSection } from "@lando/sdk/ui";
import { Schema } from "effect";
import type { CliInvocationContext } from "../../runtime/invocation-context";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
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
    (process.platform === "win32"
      ? Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1]
      : env.PATH) ?? "";
  // On Windows Bun resolves relative PATH entries against the process cwd, not its cwd option.
  const lookupPath =
    process.platform === "win32"
      ? searchPath
          .split(delimiter)
          .map((entry) => (entry === "" ? entry : resolve(cwd, entry)))
          .join(delimiter)
      : searchPath;
  const resolved = Bun.which("lando", { PATH: lookupPath, cwd });
  return {
    ...change,
    nextCommands: [
      ...(resolved !== null && sameRealpath(resolved, path)
        ? []
        : [shellenvActivation(defaultShellenvShell(process.platform, env), path)]),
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

const commandPurpose = (command: string): string =>
  command === setupCommand ? "Set up Lando" : "Activate this shell";

export const renderInstallResult = (result: InstallResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiDocument({
      title: installHeadline(result),
      tone: "ok",
      blocks: [uiKv([{ label: "Path", value: result.path }])],
      // Code blocks never wrap, so a long activation command still copies whole.
      sections: result.nextCommands.map((command) => uiSection(commandPurpose(command), [uiCode(command)])),
    }),
    ctx,
    () =>
      [
        `${installHeadline(result)}\nPath: ${result.path}`,
        ...result.nextCommands.map((command) => `${commandPurpose(command)}:\n${command}`),
      ].join("\n\n"),
  );
