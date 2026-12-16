import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError } from "@lando/sdk/errors";
import type { LandofileShape, ProviderCapabilities } from "@lando/sdk/schema";
import { validationIssue } from "@lando/sdk/schema";
import type { FileSystem } from "@lando/sdk/services";
import { type Context, Effect, Predicate } from "effect";
import { bindSource } from "./authored-mount-entry.ts";
import { type PlanningInputUnavailableError, requireOfferedInput } from "./input-availability.ts";

type ComposeConfigFileInput = {
  readonly name: string;
  readonly source: string;
  readonly hash: string;
};

const grantSources = (
  landofile: LandofileShape,
): ReadonlyArray<{ readonly service: string; readonly source: string }> => {
  const grants: Array<{ readonly service: string; readonly source: string }> = [];
  for (const [service, config] of Object.entries(landofile.services ?? {})) {
    for (const grant of config.configs ?? []) {
      if (grant.source === undefined || grant.source.length === 0) {
        continue;
      }
      grants.push({ service, source: grant.source });
    }
  }
  return grants;
};

const providerRealizesConfigs = (capabilities: ProviderCapabilities): boolean =>
  capabilities.composeSpec === "native" &&
  (capabilities.composeProjectFields?.supported.includes("configs") ?? false) &&
  (capabilities.composeServiceFields?.supported.includes("configs") ?? false);

export const loadComposeConfigFiles = Effect.fn("AppPlanner.loadComposeConfigs")(function* (input: {
  readonly appRoot: string;
  readonly landofile: LandofileShape;
  readonly fileSystem: Context.Service.Shape<typeof FileSystem> | undefined;
  readonly capabilities: ProviderCapabilities;
}): Effect.fn.Return<
  ReadonlyArray<ComposeConfigFileInput>,
  LandofileValidationError | PlanningInputUnavailableError
> {
  const definitions = input.landofile.configs ?? {};
  const grants = grantSources(input.landofile);
  if (Object.keys(definitions).length === 0 && grants.length === 0) return [];
  if (!providerRealizesConfigs(input.capabilities)) return [];

  const definedNames = new Set(Object.keys(definitions));

  for (const grant of grants) {
    if (definedNames.has(grant.source)) continue;
    return yield* Effect.fail(
      new LandofileValidationError({
        message: `Service ${grant.service} grants Compose config ${grant.source}, which is not defined under top-level configs. Add configs.${grant.source}.file or remove the grant.`,
        remediation: `Add configs.${grant.source}.file or remove the grant.`,
        file: input.appRoot,
        issues: [
          validationIssue(
            ["services", grant.service, "configs"],
            `Service ${grant.service} grants Compose config ${grant.source}, which is not defined under top-level configs. Add configs.${grant.source}.file or remove the grant.`,
          ),
          validationIssue(
            ["configs", grant.source],
            `Service ${grant.service} grants Compose config ${grant.source}, which is not defined under top-level configs. Add configs.${grant.source}.file or remove the grant.`,
          ),
        ],
      }),
    );
  }

  if (input.fileSystem === undefined) {
    return yield* Effect.fail(
      new LandofileValidationError({
        message:
          "The Landofile declares configs, but the FileSystem service is unavailable. Provide FileSystem so config files can be read.",
        remediation: "Provide FileSystem so config files can be read.",
        file: input.appRoot,
        issues: [
          validationIssue(
            ["configs"],
            "The Landofile declares configs, but the FileSystem service is unavailable. Provide FileSystem so config files can be read.",
          ),
        ],
      }),
    );
  }

  const inputs: Array<ComposeConfigFileInput> = [];
  for (const [name, definition] of Object.entries(definitions)) {
    if (!Predicate.isObject(definition)) continue;
    if (definition.external === true) {
      return yield* Effect.fail(
        new LandofileValidationError({
          message: `Compose config ${name} uses external: true, which Lando does not realize. Remove external and set file: to a path under the app root.`,
          remediation: "Remove external and set file: to a path under the app root.",
          file: input.appRoot,
          issues: [
            validationIssue(
              ["configs", name, "external"],
              `Compose config ${name} uses external: true, which Lando does not realize. Remove external and set file: to a path under the app root.`,
            ),
          ],
        }),
      );
    }
    if (typeof definition.file !== "string" || definition.file.length === 0) {
      return yield* Effect.fail(
        new LandofileValidationError({
          message: `Compose config ${name} is missing file:. Set file: to a readable path under the app root.`,
          remediation: "Set file: to a readable path under the app root.",
          file: input.appRoot,
          issues: [
            validationIssue(
              ["configs", name, "file"],
              `Compose config ${name} is missing file:. Set file: to a readable path under the app root.`,
            ),
          ],
        }),
      );
    }
    const source = bindSource(definition.file, input.appRoot);
    yield* requireOfferedInput({
      what: "Compose config file",
      declaredBy: `for configs.${name}`,
      path: ["configs", name, "file"],
      authoredPath: definition.file,
      resolvedPath: source,
    });
    const content = yield* input.fileSystem.readText(source).pipe(
      mapFailures(
        (cause) =>
          new LandofileValidationError({
            message: `Unable to read config file ${source} for configs.${name}: ${cause.message}. Create a readable file at that path or remove the configs entry.`,
            remediation: "Create a readable file at that path or remove the configs entry.",
            file: source,
            issues: [
              validationIssue(
                ["configs", name, "file"],
                `Unable to read config file ${source} for configs.${name}: ${cause.message}. Create a readable file at that path or remove the configs entry.`,
              ),
            ],
          }),
      ),
    );
    inputs.push({ name, source, hash: sha256Hex(content) });
  }
  return inputs;
});
