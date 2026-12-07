import { join } from "node:path";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { ConfigError, NotImplementedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { findDiscoveredLandofilePath } from "../services/landofile-live.ts";

export const appConfigFileAtRoot = Effect.fnUntraced(function* (appRoot: string, subcommand: string) {
  const typescript = join(appRoot, ".lando.ts");
  const exists = yield* Effect.tryPromise({
    try: () => Bun.file(typescript).exists(),
    catch: (cause) =>
      new ConfigError({
        message: "Failed to inspect the canonical Landofile.",
        cause,
        remediation: "Ensure the app root Landofile exists and is readable, then retry.",
      }),
  });
  if (subcommand !== "validate" && exists)
    return yield* Effect.fail(
      new NotImplementedError({
        message: `\`lando app config ${subcommand}\` does not support the TypeScript Landofile at ${typescript}.`,
        commandId: "app:config",
        remediation:
          "Edit the TypeScript source directly, or inspect it with `lando app config view --source resolved`.",
      }),
    );
  return { appRoot, inputPath: join(appRoot, ".lando.yml") };
});

export const resolveAppConfigFile = Effect.fn("AppConfig.resolveFile")(function* (
  cwd: string | undefined,
  subcommand: string,
) {
  const { appRoot } = yield* findDiscoveredLandofilePath(cwd);
  return yield* appConfigFileAtRoot(appRoot, subcommand);
});

export const mutableAppConfigText = (file: string, content: string, subcommand: "set" | "unset") => {
  const directive = detectTemplateDirective(content);
  return directive === undefined
    ? Effect.succeed(content)
    : Effect.fail(
        new NotImplementedError({
          message: `\`lando app config ${subcommand}\` does not support the templated Landofile at ${file} (\`template: ${directive.engineId}\`).`,
          commandId: "app:config",
          remediation: "Use `lando app config edit` to preserve the template directive and authored source.",
        }),
      );
};
