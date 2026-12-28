import { lstat } from "node:fs/promises";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { ConfigError, NotImplementedError, isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import { assertConfigReadable } from "./readiness.ts";
import { editConfigInstruction, writeConfigCommand } from "./write-advice.ts";

export type AppConfigVerb = "set" | "unset" | "edit";

/** The one authored YAML file a mutation can replace, not the representative discovery path. */
export const appConfigTarget = (root: string, layer: "canonical" | "local" = "canonical") => {
  const position = landofileLayerPaths(root).find((entry) => entry.layer === layer);
  if (position === undefined) throw new TypeError(`Missing Landofile layer layout: ${layer}.`);
  return {
    root,
    layer,
    file: position.yamlPath,
    typescriptFile: position.typescriptPath,
    configCommand: "lando app:config",
    local: layer === "local",
  };
};

export type AppConfigTarget = ReturnType<typeof appConfigTarget>;

export const assertAppConfigTarget = Effect.fnUntraced(function* (
  target: AppConfigTarget,
  verb: AppConfigVerb,
) {
  const file = target.typescriptFile;
  const exists = yield* Effect.tryPromise({
    try: () => lstat(file).then(() => true),
    catch: (cause) =>
      new ConfigError({
        message: `Failed to inspect the ${target.layer} Landofile at ${file}.`,
        path: file,
        cause,
        remediation: "Ensure the Landofile is readable, then retry.",
      }),
  }).pipe(
    Effect.catchIf(
      ({ cause }) => isErrnoCode(cause, "ENOENT"),
      () => Effect.succeed(false),
    ),
  );
  if (exists)
    return yield* new NotImplementedError({
      message: `\`${writeConfigCommand(target, verb)}\` does not support the TypeScript Landofile at ${file}.`,
      commandId: "app:config",
      remediation: `Edit the TypeScript source at ${file} directly, or inspect it with \`lando app config view --source resolved\`.`,
    });
  yield* assertConfigReadable(target.root);
});

export const mutableAppConfigText = (target: AppConfigTarget, content: string, verb: "set" | "unset") => {
  const directive = detectTemplateDirective(content);
  return directive === undefined
    ? Effect.succeed(content)
    : Effect.fail(
        new NotImplementedError({
          message: `\`${writeConfigCommand(target, verb)}\` does not support the templated Landofile at ${target.file} (\`template: ${directive.engineId}\`).`,
          commandId: "app:config",
          remediation: `${editConfigInstruction(target)} to preserve the template directive and authored source.`,
        }),
      );
};
