import { parseEnvFile } from "@lando/landofile/env-file";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError } from "@lando/sdk/errors";
import type { ServiceConfig, ValidationIssuePath } from "@lando/sdk/schema";
import { validationIssue } from "@lando/sdk/schema";
import { Effect } from "effect";
import { bindSource } from "./authored-mount-entry.ts";
import { type EnvFileContent, EnvFileReader } from "./env-file-reader.ts";
import { type PlanningInputUnavailableError, requireOfferedInput } from "./input-availability.ts";

type EnvFileInput = {
  readonly appRoot: string;
  readonly envFiles: ReadonlyArray<string>;
  readonly readContext: string;
  readonly issuePath: ValidationIssuePath;
};

/** An env file that planning read. `path` is its entry in the Landofile. */
export interface ReadEnvFile {
  readonly path: ValidationIssuePath;
  readonly source: string;
  readonly content: EnvFileContent;
}

/** What a cached plan depends on. */
export const envFileCacheInput = ({ path, source, content }: ReadEnvFile) => ({
  path,
  source,
  hash: sha256Hex(content.text),
});

type LoadedEnvFiles = {
  readonly environment: Readonly<Record<string, string>>;
  readonly inputs: ReadonlyArray<ReadEnvFile>;
};

const loadEnvFiles = Effect.fnUntraced(function* (
  input: EnvFileInput,
): Effect.fn.Return<LoadedEnvFiles, LandofileValidationError | PlanningInputUnavailableError> {
  if (input.envFiles.length === 0) return { environment: {}, inputs: [] };
  const read = yield* EnvFileReader;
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
    const content = yield* read(source).pipe(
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
    const parsed = parseEnvFile(content.text, source);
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
    inputs.push({ path: [...input.issuePath, index], source, content });
  }
  return { environment, inputs };
});

export const loadTopLevelEnvFiles = (input: {
  readonly appRoot: string;
  readonly envFiles: ReadonlyArray<string>;
}): Effect.Effect<LoadedEnvFiles, LandofileValidationError | PlanningInputUnavailableError> =>
  loadEnvFiles({
    ...input,
    readContext: "declared by serviceDefaults.env_file",
    issuePath: ["serviceDefaults", "env_file"],
  });

export const loadServiceEnvFiles = (input: {
  readonly appRoot: string;
  readonly serviceName: string;
  readonly service: ServiceConfig;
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
    readContext: `for service ${input.serviceName}`,
    issuePath: ["services", input.serviceName, "env_file"],
  }).pipe(
    Effect.map(({ environment, inputs }) => ({
      environment: { ...environment, ...(input.service.environment ?? {}) },
      inputs,
    })),
  );
