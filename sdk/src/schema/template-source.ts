import { Schema } from "effect";
import { isNpmSemverRange } from "./npm-semver-range.ts";
import { PromptAnswer, PromptSpec, PromptValidate } from "./prompt.ts";
import { RecipeSource } from "./recipe-source.ts";
import { KEBAB_CASE_ID_PATTERN, SEMVER_PATTERN, patternString } from "./string-forms.ts";
import { templateFileStepFields, templateMessageStepFields } from "./template-step-fields.ts";

// ==== Authored standalone template declarations

const identifier = Schema.String.check(
  Schema.isPattern(/^(?!__proto__$|prototype$|constructor$)[a-zA-Z][a-zA-Z0-9_-]*$/u),
);
const text = Schema.String.check(Schema.isPattern(/\S/u));
const parentTemplateLocator = patternString(
  /^(?:[a-z0-9][a-z0-9-]*|(?:\.{1,2}[/\\]|~[/\\]|[/\\]|[a-zA-Z]:[/\\]|[^:\\/\r\n]+\\)[^\r\n]*)$/u,
  { message: "Expected a bundled template ID or a local template path." },
);
const fileModeMessage =
  'Expected a quoted octal mode from "0400" to "0777", such as "0755". Owner-read permission lets Lando verify the file after an interruption.';
const fileMode = Schema.String.annotate({
  message: fileModeMessage,
  description: 'POSIX file permissions as a quoted octal string from "0400" to "0777".',
}).check(Schema.isPattern(/^0[4-7][0-7]{2}$/u, { message: fileModeMessage }));

const { exists: _, ...validationFields } = PromptValidate.fields;
const secretQuestionRefuses = ["default", "choices", "choicesFrom", "flag"] as const;

export const TemplateQuestion = Schema.Struct({
  name: identifier.annotate({ description: "Unique answer name." }),
  type: Schema.Literals([
    "text",
    "select",
    "multiselect",
    "confirm",
    "number",
    "path",
    "editor",
    "secret",
  ]).annotate({
    description:
      "Supported prompt control. A secret answer is masked, and only files marked secret: true can read it.",
  }),
  message: text.annotate({ description: "Human-facing question." }),
  default: PromptSpec.fields.default,
  validate: Schema.optionalKey(Schema.Struct(validationFields)),
  choices: PromptSpec.fields.choices,
  when: Schema.optionalKey(
    text.annotate({ description: "Condition expression over available answers and values." }),
  ),
  choicesFrom: Schema.optionalKey(
    text.annotate({ description: "Expression yielding a list of choices instead of static choices." }),
  ),
  flag: Schema.optionalKey(identifier.annotate({ description: "Override the per-question flag name." })),
}).check(
  Schema.makeFilter(
    ({ choices, choicesFrom }) =>
      choices === undefined || choicesFrom === undefined
        ? undefined
        : { path: ["choicesFrom"], issue: "Use either choices or choicesFrom." },
    { toJsonSchema: () => ({ not: { required: ["choices", "choicesFrom"] } }) },
  ),
  Schema.makeFilter(
    (question) => {
      const field =
        question.type === "secret"
          ? secretQuestionRefuses.find((name) => question[name] !== undefined)
          : undefined;
      return field === undefined
        ? undefined
        : {
            path: [field],
            issue: `A question with type secret cannot set ${field}. Use only name, type, message, when, and validate.`,
          };
    },
    {
      toJsonSchema: () => ({
        not: {
          properties: { type: { const: "secret" } },
          required: ["type"],
          anyOf: secretQuestionRefuses.map((name) => ({ required: [name] })),
        },
      }),
    },
  ),
);
export type TemplateQuestion = typeof TemplateQuestion.Type;

const TemplateCheck = Schema.Struct({
  assert: text.annotate({
    description: "Boolean expression over declared answers and values, the instance name, and the project.",
  }),
  message: text.annotate({ description: "Literal explanation shown when the assertion is false." }),
  remediation: Schema.optionalKey(
    text.annotate({ description: "Literal instruction that tells the user how to satisfy the check." }),
  ),
});

const mergeFields = {
  path: text.annotate({ description: "Destination-relative merge target." }),
  step: Schema.optionalKey(text.annotate({ description: "ID of the files step that owns this merge." })),
};
const TemplateMergeSchema = Schema.Union([
  Schema.Struct({
    ...mergeFields,
    format: Schema.Literals(["json", "yaml", "env"]),
    set: Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        "Values to add without replacing existing values. Keys and strings at any depth accept {{ }} expressions, and a string that is one whole expression keeps the value's type.",
    }),
  }),
  Schema.Struct({
    ...mergeFields,
    format: Schema.Literal("text"),
    block: text.annotate({ description: "Managed text block. Accepts {{ }} expressions." }),
  }),
]);
export type TemplateMerge = typeof TemplateMergeSchema.Type;

const TemplateFileStepSource = Schema.Struct(templateFileStepFields).annotate({
  identifier: "TemplateFileStepSource",
  description: "Authored standalone file-set step.",
});
const TemplateMessageStepSource = Schema.Struct(templateMessageStepFields).annotate({
  identifier: "TemplateMessageStepSource",
  description: "Authored standalone message step.",
});
const TemplateLandoStepSource = Schema.Struct({
  id: Schema.optionalKey(identifier.annotate({ description: "Step identifier." })),
  lando: Schema.Literal(true).annotate({ description: "Apply the template's Lando configuration." }),
  when: templateFileStepFields.when,
  group: templateFileStepFields.group,
});

const TemplateApplicationStepSource = Schema.Struct({
  id: Schema.optionalKey(
    identifier.annotate({
      description:
        "Step identifier and prefix for the nested template's answers. Required for exposed questions.",
    }),
  ),
  template: text.annotate({ description: "Template locator to apply within this run." }),
  answers: Schema.optionalKey(
    Schema.Record(identifier, PromptAnswer).annotate({
      description: "Map child questions to literals or expressions evaluated in the parent template's scope.",
    }),
  ),
  path: Schema.optionalKey(
    text.annotate({
      description: "Relative destination for the child template.",
    }),
  ),
  instance: Schema.optionalKey(
    identifier.annotate({ description: "Distinct instance name for this application of the template." }),
  ),
  when: templateFileStepFields.when,
  group: templateFileStepFields.group,
}).annotate({
  identifier: "TemplateApplicationStepSource",
  description: "Application of a bundled or local template within a local template.",
});

const { authors, tags, deprecated } = RecipeSource.fields;

export const TemplateTarget = Schema.Literals(["new", "existing", "either"]);
export type TemplateTarget = typeof TemplateTarget.Type;

/** Author input, not a compiled plan. Compilation validates references, ordering and merge assignment. */
export const TemplateSource = Schema.Struct({
  id: patternString(KEBAB_CASE_ID_PATTERN, {
    toJsonSchema: () => ({ pattern: KEBAB_CASE_ID_PATTERN.source }),
    message: "Template id must be lowercase kebab-case (a-z, 0-9, hyphen).",
  }).annotate({ description: "Template identifier." }),
  title: text.annotate({ description: "Display title." }),
  description: text.annotate({ description: "Template purpose." }),
  version: patternString(SEMVER_PATTERN, {
    toJsonSchema: () => ({ pattern: SEMVER_PATTERN.source }),
    message: "Template version must be a semver string (e.g. 1.0.0).",
  })
    .check(
      Schema.isPattern(/^(?!\d+\.\d+\.\d+-(?:[0-9A-Za-z-]+\.)*0\d+(?:[.+]|$))/u, {
        message: "Numeric prerelease identifiers cannot start with zero.",
      }),
    )
    .annotate({ description: "Template author source version (semver)." }),
  authors: authors.annotate({ description: "Template authors." }),
  tags,
  deprecated: deprecated.annotate({ description: "Template deprecation guidance." }),
  extends: Schema.optionalKey(
    parentTemplateLocator.annotate({
      description: "One bundled template ID or local directory as the parent of a local template.",
    }),
  ),
  target: Schema.optionalKey(
    TemplateTarget.annotate({
      description: "Supported project modes; defaults to new during compilation.",
    }),
  ),
  addTo: Schema.optionalKey(
    text.annotate({
      description:
        "Project-relative parent folder for an --add run without a destination. Lando creates <addTo>/<name>, where <name> is --name or else the template ID. A literal path or an expression over the project.",
    }),
  ),
  requires: Schema.optionalKey(
    Schema.Struct({
      lando: Schema.optionalKey(
        Schema.String.check(
          Schema.makeFilter(isNpmSemverRange, {
            message: 'requires.lando must be a valid npm semver range such as ">=4.1 <5" or "^4".',
          }),
        ).annotate({ description: "Semver range the running Lando core must satisfy to use this template." }),
      ),
      templates: Schema.optionalKey(
        Schema.Array(text).annotate({
          description: "Template locators that must be present or applied first.",
        }),
      ),
      plugins: Schema.optionalKey(
        Schema.Array(text).annotate({
          description: "Installed plugin package names required by this template.",
        }),
      ),
    }).annotate({ description: "Prerequisites for planning or creating a project." }),
  ),
  lando: Schema.optionalKey(
    Schema.Struct({
      recipe: Schema.optionalKey(
        Schema.Union([text, RecipeSource]).annotate({
          description: "Recipe locator or inline recipe source used to prepare a new root Landofile.",
        }),
      ),
      options: Schema.optionalKey(
        Schema.Record(identifier, PromptAnswer).annotate({
          description: "Map recipe options to literal answers or template expressions.",
        }),
      ),
      fragment: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Json).annotate({
          description: "Landofile fragment to publish and include in the project.",
        }),
      ),
    }).annotate({ description: "Recipe and fragment contributed to the project configuration." }),
  ),
  questions: Schema.optionalKey(
    Schema.Array(TemplateQuestion).annotate({ description: "Ordered questions." }),
  ),
  values: Schema.optionalKey(
    Schema.Record(identifier, Schema.String).annotate({ description: "Named computed expressions." }),
  ),
  detect: Schema.optionalKey(
    text.annotate({
      description: "Boolean project expression that detects an existing application of this template.",
    }),
  ),
  conflicts: Schema.optionalKey(
    Schema.Array(text).annotate({
      description: "Template locators that must not be present in the project or selected in the run.",
    }),
  ),
  checks: Schema.optionalKey(
    Schema.Array(TemplateCheck).annotate({
      description: "Ordered requirements checked before writing files.",
    }),
  ),
  rules: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        match: text.annotate({ description: "Glob matching source file paths." }),
        render: Schema.optionalKey(Schema.Union([Schema.Literal(false), text])),
        mode: Schema.optionalKey(fileMode),
        replace: Schema.optionalKey(Schema.Boolean),
        secret: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "Let matching files read secret answers. Lando writes them owner-only and requires this template's .gitignore files to ignore them.",
          }),
        ),
        when: Schema.optionalKey(text),
      }),
    ).annotate({ description: "File rendering, permissions, and replacement rules." }),
  ),
  merges: Schema.optionalKey(
    Schema.Array(TemplateMergeSchema).annotate({ description: "Declared additive file merges." }),
  ),
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        TemplateFileStepSource,
        TemplateMessageStepSource,
        TemplateApplicationStepSource,
        TemplateLandoStepSource,
      ]),
    ).annotate({
      description: "Ordered files, message, template, and Lando steps before defaults and merge assignment.",
    }),
  ),
}).annotate({
  identifier: "TemplateSource",
  description:
    "Public standalone template author source. Compilation derives the plan inputs and validates expressions, references and ordering.",
});
export type TemplateSource = typeof TemplateSource.Type;
