import { parseEnvFile } from "@lando/landofile/env-file";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError } from "@lando/sdk/errors";
import type { ServiceConfig, ValidationIssuePath } from "@lando/sdk/schema";
import { validationIssue } from "@lando/sdk/schema";
import type { FileSystem } from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import { bindSource } from "./authored-mount-entry.ts";
import { type PlanningInputUnavailableError, requireOfferedInput } from "./input-availability.ts";

type EnvFileInput = {
  readonly appRoot: string;
  readonly envFiles: ReadonlyArray<string>;
  readonly fileSystem: Context.Service.Shape<typeof FileSystem> | undefined;
  readonly owner: string;
  readonly readContext: string;
  readonly issuePath: ValidationIssuePath;
};

/** An env file that planning read. `path` is its entry in the Landofile, and `hash` that of its text. */
export interface ReadEnvFile {
  readonly path: ValidationIssuePath;
  readonly source: string;
  readonly hash: string;
}

type LoadedEnvFiles = {
  readonly environment: Readonly<Record<string, string>>;
  readonly inputs: ReadonlyArray<ReadEnvFile>;
};

const loadEnvFiles = Effect.fnUntraced(function* (
  input: EnvFileInput,
): Effect.fn.Return<LoadedEnvFiles, LandofileValidationError | PlanningInputUnavailableError> {
  if (input.envFiles.length === 0) return { environment: {}, inputs: [] };
  if (input.fileSystem === undefined) {
    return yield* Effect.fail(
      new LandofileValidationError({
        message: `${input.owner} declares env_file, but the FileSystem service is unavailable. Provide FileSystem so env files can be read.`,
        remediation: "Provide FileSystem so env files can be read.",
        file: input.appRoot,
        issues: [
          validationIssue(
            input.issuePath,
            `${input.owner} declares env_file, but the FileSystem service is unavailable. Provide FileSystem so env files can be read.`,
          ),
        ],
      }),
    );
  }

  const environment: Record<string, string> = {};
  const inputs: ReadEnvFile[] = [];
  for (const [index, authoredPath] of input.envFiles.entries()) {
    const source = bindSource(authoredPath, input.appRoot);
    yield* requireOfferedInput({
      what: "Env file",
      declaredBy: input.readContext,
      path: [...input.issuePath, index],
      authoredPath,
      resolvedPath: source,
    });
    const content = yield* input.fileSystem.readText(source).pipe(
      mapFailures(
        (cause) =>
          new LandofileValidationError({
            message: `Unable to read env file ${source} ${input.readContext}: ${cause.message}. Create a readable env file at that path or remove it from env_file.`,
            remediation: "Create a readable env file at that path or remove it from env_file.",
            file: source,
            issues: [
              validationIssue(
                [...input.issuePath, index],
                `Unable to read env file ${source} ${input.readContext}: ${cause.message}. Create a readable env file at that path or remove it from env_file.`,
              ),
            ],
          }),
      ),
    );
    const parsed = parseEnvFile(content, source);
    if (!parsed.ok) {
      return yield* Effect.fail(
        new LandofileValidationError({
          message: `Invalid env file entry at ${parsed.issue.source}:${parsed.issue.line}: ${parsed.issue.message} Use KEY=VALUE entries, optionally prefixed with export.`,
          remediation: "Use KEY=VALUE entries, optionally prefixed with export.",
          file: parsed.issue.source,
          issues: [
            validationIssue(
              [...input.issuePath, index],
              `Invalid env file entry at ${parsed.issue.source}:${parsed.issue.line}: ${parsed.issue.message} Use KEY=VALUE entries, optionally prefixed with export.`,
            ),
          ],
        }),
      );
    }
    Object.assign(environment, parsed.environment);
    inputs.push({ path: [...input.issuePath, index], source, hash: sha256Hex(content) });
  }
  return { environment, inputs };
});

export const loadTopLevelEnvFiles = (input: {
  readonly appRoot: string;
  readonly envFiles: ReadonlyArray<string>;
  readonly fileSystem: Context.Service.Shape<typeof FileSystem> | undefined;
}): Effect.Effect<LoadedEnvFiles, LandofileValidationError | PlanningInputUnavailableError> =>
  loadEnvFiles({
    ...input,
    owner: "The Landofile",
    readContext: "declared by serviceDefaults.env_file",
    issuePath: ["serviceDefaults", "env_file"],
  });

export const loadServiceEnvFiles = (input: {
  readonly appRoot: string;
  readonly serviceName: string;
  readonly service: ServiceConfig;
  readonly fileSystem: Context.Service.Shape<typeof FileSystem> | undefined;
}): Effect.Effect<
  {
    readonly environment: import("@lando/sdk/schema").Environment | undefined;
    readonly inputs: LoadedEnvFiles["inputs"];
  },
  LandofileValidationError | PlanningInputUnavailableError
> =>
  loadEnvFiles({
    appRoot: input.appRoot,
    envFiles: input.service.env_file ?? [],
    fileSystem: input.fileSystem,
    owner: `Service ${input.serviceName}`,
    readContext: `for service ${input.serviceName}`,
    issuePath: ["services", input.serviceName, "env_file"],
  }).pipe(
    Effect.map(({ environment, inputs }) => ({
      environment: { ...environment, ...(input.service.environment ?? {}) },
      inputs,
    })),
  );
