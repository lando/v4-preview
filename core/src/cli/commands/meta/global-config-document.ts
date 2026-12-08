import { dirname, join } from "node:path";
import { type ConfigWriteAttempt, configStore } from "@lando/engine/config-write/mutation";
import { assertConfigReadable } from "@lando/engine/config-write/readiness";
import { emitConfigYaml, writeValidationErrorFromIssues } from "@lando/engine/config-write/write-core";
import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/mutation";
import { readGlobalResolution, resolveEffectiveGlobalServices } from "@lando/engine/global-app/resolution";
import { hostProviderId } from "@lando/engine/providers/host-provider";
import { loadLandofileLayers, validateLandofileReplacement } from "@lando/engine/services/landofile-live";
import { parseLandofile } from "@lando/landofile/parser";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { configEditRecoveryDir } from "@lando/paths";
import { ConfigError, type GlobalAppError, NotImplementedError } from "@lando/sdk/errors";
import { validationIssue } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, Predicate, Result } from "effect";

type GlobalConfigVerb = "set" | "unset" | "edit";

export const globalConfigStore = (file: string, verb: GlobalConfigVerb) =>
  configStore({
    file,
    command: "lando global:config",
    commandId: "global:config",
    label: "global Landofile",
    ready: requireMutableGlobalLandofile(file, verb).pipe(
      Effect.andThen(assertConfigReadable(dirname(file))),
    ),
    readFailure: (cause) =>
      new ConfigError({
        message: `Failed to read ${file}`,
        path: file,
        cause,
        remediation: `Fix permissions on ${file} or recreate it with \`lando config set\`.`,
      }),
    writeFailure: (cause) =>
      new ConfigError({
        message: `Failed to write ${file}`,
        path: file,
        cause,
        remediation: `Make ${file} writable, then retry the config write.`,
      }),
    recoveryDir: PathsService.pipe(
      Effect.map((paths) => configEditRecoveryDir(paths.roots.userDataRoot, paths.platform)),
    ),
  }).lockedBy<GlobalAppError, GlobalMutationServices>(withGlobalMutation);

export const parseGlobalTree = Effect.fnUntraced(function* (filePath: string, content: string) {
  if (content.trim() === "") return {};
  const value = yield* parseLandofile({ file: filePath, content, cwd: dirname(filePath) });
  if (Predicate.isObject(value) && !Array.isArray(value)) return value;
  return yield* Effect.fail(
    writeValidationErrorFromIssues({
      file: filePath,
      issues: [validationIssue([], "Expected a Landofile mapping.")],
    }),
  );
});

export const compileGlobalConfigDocument = Effect.fnUntraced(function* (filePath: string, edited?: string) {
  const root = dirname(filePath);
  const resolution = yield* readGlobalResolution();
  const overrides = {
    name: "global",
    provider: yield* hostProviderId,
    excludedServices: resolution.directlyExcludedIds,
  };
  const compiled =
    edited !== undefined
      ? yield* validateLandofileReplacement(
          { appRoot: root, targetFile: filePath, content: edited },
          overrides,
        )
      : yield* loadLandofileLayers(root, filePath, overrides).pipe(
          Effect.catchTag("LandofileValidationError", (error) =>
            Effect.fail(writeValidationErrorFromIssues({ file: error.file, issues: error.issues })),
          ),
        );
  const effective = resolveEffectiveGlobalServices(
    resolution,
    compiled.document.services ?? {},
    compiled.pendingSites,
  );
  if (effective.errors.length > 0)
    return yield* Effect.fail(
      writeValidationErrorFromIssues({
        file: filePath,
        issues: effective.errors.map((issue) =>
          validationIssue(
            ["services", issue.id, "depends_on"],
            `${issue.cause.message} ${issue.cause.remediation}`,
          ),
        ),
        remediation: [...new Set(effective.errors.map((issue) => issue.cause.remediation))].join(" "),
      }),
    );
  return compiled;
});

export const requireMutableGlobalLandofile = Effect.fnUntraced(function* (
  filePath: string,
  subcommand: string,
) {
  const typescript = join(dirname(filePath), ".lando.ts");
  const exists = yield* Effect.tryPromise({
    try: () => Bun.file(typescript).exists(),
    catch: (cause) =>
      new ConfigError({
        message: "Failed to inspect the canonical Landofile.",
        cause,
        remediation: "Ensure the global root Landofile exists and is readable, then retry.",
      }),
  });
  if (exists)
    return yield* Effect.fail(
      new NotImplementedError({
        message: `\`lando global:config ${subcommand}\` does not support the TypeScript Landofile at ${typescript}.`,
        commandId: "global:config",
        remediation: "Edit the TypeScript source directly, or inspect it with `lando global:config`.",
      }),
    );
});

export const decodeGlobalConfigDocument = (filePath: string) => (next: unknown) =>
  Effect.fromResult(emitConfigYaml({ file: filePath, value: next })).pipe(
    Effect.flatMap((content) => compileGlobalConfigDocument(filePath, content)),
    Effect.map(Result.succeed),
    Effect.catchTag("LandofileWriteValidationError", (error) => Effect.succeed(Result.fail(error.issues))),
  );

export const globalConfigDocument = <ERead, EWrite, RRead>(
  file: string,
  verb: GlobalConfigVerb,
  attempt: ConfigWriteAttempt<ERead, EWrite, RRead>,
) => ({
  file,
  readText:
    verb !== "edit" && detectTemplateDirective(attempt.text) !== undefined
      ? Effect.fail(
          new NotImplementedError({
            message: `\`lando global:config ${verb}\` does not support the templated Landofile at ${file}.`,
            commandId: "global:config",
            remediation:
              "Use `lando global:config edit` to preserve the template directive and authored source.",
          }),
        )
      : Effect.succeed(attempt.text),
  parse: (text: string) => parseGlobalTree(file, text),
  configCommand: "lando global:config",
  schema: "LandofileShape" as const,
  decode: decodeGlobalConfigDocument(file),
  validateText: (content: string) =>
    compileGlobalConfigDocument(file, content).pipe(
      Effect.map(Result.succeed),
      Effect.catchTag("LandofileWriteValidationError", (error) => Effect.succeed(Result.fail(error.issues))),
    ),
  writeText: attempt.writeText,
});
