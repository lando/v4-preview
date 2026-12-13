import { mapFailures } from "@lando/sdk/command-result";
import { RecipeId, RecipeVersion, type TemplateRenderContext } from "@lando/sdk/schema";
import { landoTemplateEngine } from "@lando/sdk/template";
import { PLAIN_YAML_POLICY, readYamlDocument, yamlDocumentValue } from "@lando/sdk/yaml";
import { Effect, Result, Schema } from "effect";
import { compileFileMessageDeclarations } from "./file-message-declarations.ts";

const label = Schema.NonEmptyString.check(Schema.isPattern(/^[^\p{Cc}\p{Cf}]+$/u));
export const TemplateQuestion = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(/^(?!__proto__$|prototype$|constructor$)[a-zA-Z][a-zA-Z0-9_]*$/u),
  ),
  type: Schema.Literal("text"),
  message: label,
  default: Schema.optionalKey(label.check(Schema.isPattern(/^(?!.*\{\{)/u))),
});

const FileTemplate = Schema.Struct({
  id: RecipeId,
  version: RecipeVersion,
  title: label,
  description: Schema.NonEmptyString,
  target: Schema.optionalKey(Schema.Literals(["new", "either"])),
  questions: Schema.optionalKey(Schema.Array(TemplateQuestion)),
  steps: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

export class TemplateManifestError extends Schema.TaggedError<TemplateManifestError>()(
  "TemplateManifestError",
  {
    message: Schema.String,
    issues: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString,
  },
) {}

export const manifestError = (issue: string) =>
  new TemplateManifestError({
    message: `Invalid template: ${issue}`,
    issues: [issue],
    remediation:
      "Use a files-only template with template.yml and a files/ directory. Run `lando create --help` for supported options.",
  });

const utf8 = (bytes: Uint8Array, path: string) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => manifestError(`${path} is not UTF-8.`),
  });

/** Only new projects with one unconditional default file set can be published. */
export const compileTemplateSource = Effect.fnUntraced(function* (bytes: Uint8Array) {
  const text = yield* utf8(bytes, "template.yml");
  const value = yield* Effect.try({
    try: () => yamlDocumentValue(readYamlDocument(text, PLAIN_YAML_POLICY)),
    catch: () => manifestError("Cannot parse template.yml as plain YAML."),
  });
  const {
    steps,
    questions = [],
    ...metadata
  } = yield* Schema.decodeUnknownEffect(FileTemplate)(value, {
    onExcessProperty: "error",
  }).pipe(
    mapFailures(() =>
      manifestError(
        "Expected id, title, description, semver version and only supported fields in template.yml.",
      ),
    ),
  );
  if (new Set(questions.map(({ name }) => name)).size !== questions.length)
    return yield* manifestError("Question names must be unique.");
  const compiled = compileFileMessageDeclarations({ declarations: steps ?? [], hasDefaultFiles: true });
  if (Result.isFailure(compiled)) return yield* manifestError("Only a files: {} step is supported.");
  const [step, ...rest] = compiled.success;
  if (
    !step ||
    rest.length ||
    !("files" in step) ||
    step.files.directory !== "files" ||
    step.when !== undefined ||
    step.group !== undefined
  )
    return yield* manifestError("Use a single unconditional files: {} step or omit steps.");
  return { ...metadata, questions, step };
});

export const renderTemplateFile = Effect.fnUntraced(function* (
  path: string,
  bytes: Uint8Array,
  vars: NonNullable<TemplateRenderContext["vars"]>,
) {
  const source = yield* utf8(bytes, path);
  const template = yield* landoTemplateEngine
    .compile({ id: path, source })
    .pipe(mapFailures(() => manifestError(`Invalid template syntax in ${path}.`)));
  const output = yield* landoTemplateEngine
    .render(template, {
      scope: "template",
      bootstrapLevel: "plugins",
      env: {},
      vars,
    })
    .pipe(
      mapFailures(() => manifestError(`Cannot render ${path}. Check its expressions and required answers.`)),
    );
  return new TextEncoder().encode(output);
});
