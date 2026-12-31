import { Effect, Result, Schema, SchemaIssue } from "effect";
import { parse } from "semver";
import { PluginContribution, PluginManifest } from "./plugin.ts";
import { KEBAB_CASE_ID_PATTERN } from "./string-forms.ts";

const npmName = /^(?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const reservedPackageNames = new Set(["node_modules", "favicon.ico"]);
const portableSegment = /^[a-zA-Z0-9._-]+$/u;
const reservedSegment = /^(?:(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)|\.git$)/iu;

const checkedString = (check: (value: string) => boolean) => Schema.String.check(Schema.makeFilter(check));

const TemplateDataDeclaration = Schema.Struct({
  id: checkedString((value) => KEBAB_CASE_ID_PATTERN.test(value)),
  path: checkedString((value) =>
    value
      .split("/")
      .every(
        (segment) =>
          portableSegment.test(segment) && !segment.endsWith(".") && !reservedSegment.test(segment),
      ),
  ),
  summary: checkedString(
    (value) => value.length <= 512 && /\S/u.test(value) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
  ),
});

const AuthorManifest = Schema.Struct({
  ...PluginManifest.fields,
  contributes: Schema.optionalKey(
    Schema.Struct({
      ...PluginContribution.fields,
      templates: Schema.optionalKey(Schema.Array(TemplateDataDeclaration)),
      recipes: Schema.optionalKey(Schema.Array(TemplateDataDeclaration)),
    }),
  ),
});

const Identity = Schema.Struct({
  name: checkedString(
    (value) =>
      value.length <= 214 &&
      npmName.test(value) &&
      value
        .split("/")
        .every(
          (part) => !part.endsWith(".") && !reservedPackageNames.has(part) && !reservedSegment.test(part),
        ),
  ),
  version: checkedString((value) => {
    const version = parse(value);
    return (
      version !== null &&
      version.format() + (version.build.length === 0 ? "" : `+${version.build.join(".")}`) === value
    );
  }),
});

/** Check a requested plugin coordinate before deriving its installed path. */
export const isTemplateDataPackageIdentity = Schema.is(Identity);

const PackageFields = Schema.Struct({
  ...Identity.fields,
  landoPlugin: Schema.Unknown,
});

type TemplateDataContribution = typeof TemplateDataDeclaration.Type & {
  readonly kind: "template" | "recipe";
  readonly pluginName: string;
  readonly version: string;
  readonly locator: string;
};

export class TemplateDataPackageError extends Schema.TaggedError<TemplateDataPackageError>()(
  "TemplateDataPackageError",
  { message: Schema.String, assertion: Schema.String },
) {}

const failure = (assertion: string): TemplateDataPackageError =>
  new TemplateDataPackageError({ message: `Template data package: ${assertion}`, assertion });

export interface TemplateDataPackage {
  readonly name: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly bundled: boolean;
  readonly dataOnly: boolean;
  readonly contributions: readonly TemplateDataContribution[];
}

// A schema diagnostic can include authored values or arbitrary property names.
const declarationFailure = (error: Schema.SchemaError) => {
  const [root, group, index, field] =
    SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues[0]?.path ?? [];
  if (root !== "contributes" || (group !== "templates" && group !== "recipes"))
    return failure("landoPlugin conforms to the declarative template and recipe manifest");
  const location = `landoPlugin.contributes.${group}`;
  if (typeof index !== "number") return failure(`${location} must be an array of data declarations`);
  const at = `${location}[${index}]`;
  switch (field) {
    case "id":
      return failure(`${at}.id must be a lowercase kebab-case identifier`);
    case "path":
      return failure(`${at}.path must be a portable relative directory`);
    case "summary":
      return failure(`${at}.summary must be one nonblank line of at most 512 characters without controls`);
    default:
      return failure(`${at} must contain only id, path and summary`);
  }
};

/** Decode only package identity and inert template or recipe declarations from parsed metadata. */
export const decodeTemplateDataPackage = Effect.fnUntraced(function* (
  packageJson: unknown,
): Effect.fn.Return<TemplateDataPackage, TemplateDataPackageError> {
  const packageResult = Schema.decodeUnknownResult(PackageFields)(packageJson);
  if (Result.isFailure(packageResult)) {
    const field = SchemaIssue.makeFormatterStandardSchemaV1()(packageResult.failure.issue).issues[0]
      ?.path?.[0];
    if (field === "name") return yield* failure("package.json name must be a portable npm name");
    if (field === "version") return yield* failure("package.json version must be an exact npm version");
    return yield* failure("package.json must contain a landoPlugin manifest");
  }

  const { name, version, landoPlugin } = packageResult.success;
  const manifestResult = Schema.decodeUnknownResult(AuthorManifest)(landoPlugin, {
    onExcessProperty: "error",
  });
  if (Result.isFailure(manifestResult)) {
    return yield* declarationFailure(manifestResult.failure);
  }

  const manifest = manifestResult.success;
  if (manifest.name !== name || manifest.version !== version) {
    return yield* failure("landoPlugin name and version match package.json");
  }

  const ids = new Set<string>();
  const contributions: TemplateDataContribution[] = [];
  const kinds = [
    ["template", manifest.contributes?.templates],
    ["recipe", manifest.contributes?.recipes],
  ] as const;

  for (const [kind, declarations] of kinds) {
    for (const [index, declaration] of (declarations ?? []).entries()) {
      const { id, path } = declaration;
      if (ids.has(id))
        return yield* failure(
          `landoPlugin.contributes.${kind}s[${index}].id duplicates a template or recipe id`,
        );
      if (kind === "recipe" && path.split("/").at(-1) !== id) {
        return yield* failure(`landoPlugin.contributes.recipes[${index}].path must end with the recipe id`);
      }

      ids.add(id);
      contributions.push({
        ...declaration,
        kind,
        pluginName: name,
        version,
        locator: `plugin:${name}/${id}`,
      });
    }
  }

  const dataOnly =
    manifest.entry === undefined &&
    manifest.subscribers === undefined &&
    Object.keys(manifest.contributes ?? {}).every((key) => key === "templates" || key === "recipes");
  return {
    name,
    version,
    enabled: manifest.enabled ?? true,
    bundled: manifest.bundled ?? false,
    dataOnly,
    contributions,
  };
});
