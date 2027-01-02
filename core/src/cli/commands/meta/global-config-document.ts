import { dirname, join } from "node:path";
import { type ConfigWriteAttempt, configStore } from "@lando/engine/config-write/mutation";
import { assertConfigReadable } from "@lando/engine/config-write/readiness";
import { landofileSyntax } from "@lando/engine/config-write/verbs";
import { writeValidationErrorFromIssues } from "@lando/engine/config-write/write-core";
import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/placement";
import { readGlobalResolution, resolveEffectiveGlobalServices } from "@lando/engine/global-app/resolution";
import { loadPastOlderGlobalDist } from "@lando/engine/global-app/service";
import { hostProviderId } from "@lando/engine/providers/host-provider";
import { loadLandofileLayers, validateLandofileReplacement } from "@lando/engine/services/landofile-live";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { configEditRecoveryDir } from "@lando/paths";
import { ConfigError, type GlobalAppError, NotImplementedError } from "@lando/sdk/errors";
import { AbsolutePath, validationIssue } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, Result } from "effect";

type GlobalConfigVerb = "set" | "unset" | "edit";

export const globalConfigStore = (file: string) =>
  configStore({
    file,
    command: "lando global:config",
    commandId: "global:config",
    label: "global Landofile",
    ready: requireMutableGlobalLandofile(file).pipe(Effect.andThen(assertConfigReadable(dirname(file)))),
    readFailure: (cause) =>
      new ConfigError({
        message: `Failed to read ${file}`,
        path: file,
        cause,
        remediation: `Make ${file} readable, then retry.`,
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

export const compileGlobalConfigDocument = Effect.fnUntraced(function* (filePath: string, edited?: string) {
  const root = dirname(filePath);
  const resolution = yield* readGlobalResolution();
  const overrides = {
    name: "global",
    provider: yield* hostProviderId,
    excludedServices: resolution.directlyExcludedIds,
  };
  const compiled = yield* loadPastOlderGlobalDist(
    AbsolutePath.make(join(root, ".lando.dist.yml")),
    resolution.composableServices,
    (generatedLayer) =>
      edited !== undefined
        ? validateLandofileReplacement(
            { appRoot: root, targetFile: filePath, content: edited },
            { ...overrides, generatedLayer },
          )
        : loadLandofileLayers(root, filePath, { ...overrides, generatedLayer }).pipe(
            Effect.catchTag("LandofileValidationError", (error) =>
              Effect.fail(writeValidationErrorFromIssues({ file: error.file, issues: error.issues })),
            ),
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

export const requireMutableGlobalLandofile = Effect.fnUntraced(function* (filePath: string) {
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
        message: `Lando cannot edit the TypeScript Landofile at ${typescript}.`,
        commandId: "global:config",
        remediation: "Edit the TypeScript source directly, or inspect it with `lando global:config`.",
      }),
    );
});

export const globalConfigDocument = <ERead, EWrite, RRead>(
  file: string,
  verb: GlobalConfigVerb,
  attempt: ConfigWriteAttempt<ERead, EWrite, RRead>,
) => {
  const directive = verb === "edit" ? undefined : detectTemplateDirective(attempt.text);
  return {
    file,
    readText:
      directive !== undefined
        ? Effect.fail(
            new NotImplementedError({
              message: `Lando cannot change single settings in the templated Landofile at ${file} (\`template: ${directive.engineId}\`).`,
              commandId: "global:config",
              remediation:
                "Use `lando global:config edit` to preserve the template directive and authored source.",
            }),
          )
        : Effect.succeed(attempt.text),
    syntax: landofileSyntax(file),
    configCommand: "lando global:config",
    schema: "LandofileShape" as const,
    validateText: (content: string) =>
      compileGlobalConfigDocument(file, content).pipe(
        Effect.map(Result.succeed),
        Effect.catchTag("LandofileWriteValidationError", (error) =>
          Effect.succeed(Result.fail(error.issues)),
        ),
      ),
    writeText: attempt.writeText,
  };
};
