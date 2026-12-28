import { findReservedAppName, reservedLandofileNameError } from "@lando/landofile/app-resolution";
import { configEditRecoveryDir } from "@lando/paths";
import {
  type AppIdReservedError,
  type AppLockTimeoutError,
  ConfigError,
  type StateStoreError,
} from "@lando/sdk/errors";
import { type LoadScopedLandofile, type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result } from "effect";
import {
  type AppConfigTarget,
  type AppConfigVerb,
  assertAppConfigTarget,
  mutableAppConfigText,
} from "../config-write/app-config-file.ts";
import { landofileSyntax } from "../config-write/document.ts";
import { type ConfigWriteAttempt, configStore } from "../config-write/mutation.ts";
import { validateLandofileReplacement } from "../services/landofile-live.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { warnUnusedRecipeOption } from "./recipe-options.ts";

export const appConfigStore = (target: AppConfigTarget, verb: AppConfigVerb) => {
  const { file, root, configCommand, local } = target;
  return configStore({
    file,
    command: configCommand,
    local,
    commandId: "app:config",
    label: "app Landofile",
    ready: assertAppConfigTarget(target, verb),
    readFailure: (cause) =>
      new ConfigError({
        message: `Failed to read ${file}`,
        path: file,
        cause,
        remediation: `Fix permissions on ${file} or restore it from version control.`,
      }),
    writeFailure: (cause) =>
      new ConfigError({
        message: `Failed to write ${file}`,
        path: file,
        cause,
        remediation: `Make ${file} and its parent directory writable, then retry.`,
      }),
    recoveryDir: PathsService.pipe(
      Effect.map((paths) => configEditRecoveryDir(paths.roots.userDataRoot, paths.platform)),
    ),
  }).lockedBy<AppLockTimeoutError | StateStoreError, PathsService | PrivateFileAccessService>((body) =>
    withAppMutationLock({ id: root, root, kind: "user" }, body),
  );
};

/**
 * A reserved app name as an issue, so a write is judged for it like for any other problem. It has no
 * `source`: the name must read as the same issue before and after a write that repairs the file.
 */
const reservedNameIssues = (refusal: AppIdReservedError | undefined): readonly ValidationIssue[] =>
  refusal === undefined ? [] : [validationIssue(["name"], refusal.message, refusal.remediation)];

export type AppConfigCandidate = Result.Result<LoadScopedLandofile | undefined, readonly ValidationIssue[]>;

const candidate = (
  issues: readonly ValidationIssue[],
  landofile?: LoadScopedLandofile,
): AppConfigCandidate => (issues.length === 0 ? Result.succeed(landofile) : Result.fail(issues));

export const appConfigDocument = <ERead, EWrite, RRead>(
  target: AppConfigTarget,
  attempt: ConfigWriteAttempt<ERead, EWrite, RRead>,
  edit: { readonly verb: AppConfigVerb; readonly key?: string },
) => {
  const { root: appRoot, file, layer, configCommand, local } = target;
  const syntax = landofileSyntax(file, appRoot);
  const validateText = (content: string) =>
    validateLandofileReplacement({ appRoot, targetFile: file, content }).pipe(
      Effect.tap((landofile) =>
        edit.key !== undefined && content !== attempt.text
          ? warnUnusedRecipeOption(landofile, edit.key, file)
          : Effect.void,
      ),
      Effect.map((landofile) =>
        candidate(reservedNameIssues(reservedLandofileNameError(landofile)), landofile),
      ),
      Effect.catchTag("LandofileWriteValidationError", (error) =>
        syntax.parse(content).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.flatMap((document) => findReservedAppName(appRoot, new Map([[layer, document]]))),
          Effect.map((found) => candidate([...error.issues, ...reservedNameIssues(found?.refusal)])),
        ),
      ),
    );
  return {
    file,
    readText:
      edit.verb === "edit"
        ? Effect.succeed(attempt.text)
        : mutableAppConfigText(target, attempt.text, edit.verb),
    configCommand,
    local,
    schema: "LandofileShape" as const,
    syntax,
    // A rejected candidate is a validation result; discovery, I/O, and sibling-layer
    // parse failures stay fatal so inference never mistakes them for a wrong type.
    validateText,
    writeText: attempt.writeText,
  };
};
