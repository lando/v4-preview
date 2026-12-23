import { Schema } from "effect";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { PromptAnswer } from "./prompt.ts";
import { TemplateQuestion, TemplateSource } from "./template-source.ts";

export const TemplateConsentVia = Schema.Literals([
  "exempt",
  "stored",
  "yes",
  "approved",
  "trust",
  "trust-once",
  "review",
]).annotate({
  description:
    "How template approval was satisfied: exempt (bundled or local source), stored receipt, one-time --yes, exact --approve plan digest, saved --trust, one-time trust, or interactive review.",
});
export type TemplateConsentVia = typeof TemplateConsentVia.Type;

const TemplateIdentity = Schema.Struct({
  id: Schema.String.annotate({ description: "Template ID." }),
  version: Schema.String.annotate({ description: "Template version." }),
  title: Schema.String.annotate({ description: "Human-facing template title." }),
  description: Schema.String.annotate({ description: "One-line template description." }),
}).annotate({ description: "Identity declared by the template manifest." });

const BundledProvenance = Schema.Struct({
  kind: Schema.Literal("bundled").annotate({ description: "A template bundled with Lando." }),
});
const LocalProvenance = Schema.Struct({
  kind: Schema.Literal("local").annotate({ description: "A template directory on this host." }),
});
const RemoteProvenance = Schema.Struct({
  kind: Schema.Literals(["git", "index"]).annotate({
    description: "A Git template, named directly or through the reviewed index.",
  }),
  url: Schema.String.annotate({ description: "Credential-free display URL of the Git repository." }),
  commit: Schema.String.annotate({ description: "Resolved full commit the template was read from." }),
  subdir: Schema.optionalKey(
    Schema.String.annotate({ description: "Repository subdirectory that holds the template." }),
  ),
});

export const TemplateProvenance = Schema.Union([
  BundledProvenance,
  LocalProvenance,
  RemoteProvenance,
]).annotate({
  description: "Where the template came from.",
});
export type TemplateProvenance = typeof TemplateProvenance.Type;

const approvalFields = {
  trustReasons: Schema.Array(Schema.String).annotate({
    description: "Why the run needs an explicit trust decision instead of one-time --yes.",
  }),
  items: Schema.Array(
    Schema.Struct({
      kind: Schema.Literal("files").annotate({ description: "The template writes files." }),
    }).annotate({ description: "One kind of action that approval covers." }),
  ).annotate({ description: "Actions that approval covers. Empty when the template is exempt." }),
};

const TemplateApproval = Schema.Struct({
  requirement: Schema.Literals(["exempt", "consent", "trust"]).annotate({
    description:
      "Approval a run needs, computed without reading saved approvals or prompting: exempt (none); consent (--yes, --trust, --approve with the plan digest, a matching saved approval, or an accepted terminal review); or trust (an explicit trust decision such as --trust, a matching saved approval, or an accepted terminal review; --yes is not enough).",
  }),
  ...approvalFields,
}).annotate({ description: "What approval a run of this template requires." });

const PlanDigest = Schema.String.check(Schema.isPattern(/^v1:[a-f0-9]{64}$/u)).annotate({
  description:
    "Plan digest that identifies this exact plan for --approve. Present only when requirement is consent.",
});

const PlannedTemplateApproval = Schema.Union([
  Schema.Struct({
    requirement: Schema.Literal("consent").annotate({
      description:
        "Approval this plan needs: consent (--yes, --trust, --approve with this plan digest, a matching saved approval, or an accepted terminal review).",
    }),
    ...approvalFields,
    planDigest: Schema.optionalKey(PlanDigest),
  }).annotate({ description: "A planned run that needs consent, with its plan digest." }),
  Schema.Struct({
    requirement: Schema.Literals(["exempt", "trust"]).annotate({
      description:
        "Approval this plan needs: exempt (none); or trust (an explicit trust decision such as --trust, a matching saved approval, or an accepted terminal review; --yes is not enough). A trust-required plan issues no plan digest.",
    }),
    ...approvalFields,
  }).annotate({ description: "A planned run that needs no consent or an explicit trust decision." }),
]).annotate({
  description: "What approval a planned run requires, with its plan digest when consent is required.",
});

const DescribedTemplateQuestion = TemplateQuestion.mapFields(
  (fields) => ({
    ...fields,
    flag: Schema.optionalKey(
      Schema.String.annotate({
        description: "Effective command-line flag. Absent for reserved names and nested questions.",
      }),
    ),
    address: Schema.String.annotate({
      description: "Answer address, qualified by the step path for nested template questions.",
    }),
  }),
  // The choices and secret checks apply unchanged to the projected fields.
  { unsafePreserveChecks: true },
).annotate({ description: "A template question with its answer address and effective flag." });

const describedFields = {
  status: Schema.Literal("described").annotate({ description: "The template was described, not planned." }),
  template: TemplateIdentity,
  target: Schema.Literals(["new", "existing", "either"]).annotate({
    description: "Whether the template creates a new project, extends an existing one, or both.",
  }),
  extends: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String.annotate({ description: "Parent template ID." }),
      source: Schema.Literals(["bundled", "local"]).annotate({ description: "Where the parent came from." }),
    }).annotate({ description: "Parent template this template extends." }),
  ),
  questions: Schema.Array(DescribedTemplateQuestion).annotate({
    description: "Questions in prompt order, including nested template questions.",
  }),
  values: Schema.Record(Schema.String, Schema.String).annotate({
    description: "Computed value expressions by name.",
  }),
  steps: TemplateSource.fields.steps.schema,
  approval: TemplateApproval,
  checks: TemplateSource.fields.checks,
  requires: TemplateSource.fields.requires,
  landoCompatibility: Schema.optionalKey(
    Schema.Struct({
      runningVersion: Schema.String.annotate({ description: "Installed Lando core version." }),
      satisfied: Schema.Boolean.annotate({ description: "Whether this Lando satisfies the required range." }),
    }).annotate({ description: "Compatibility with the declared Lando version requirement." }),
  ),
};

export const TemplateDescription = Schema.Union([
  Schema.Struct({
    ...describedFields,
    source: Schema.Union([BundledProvenance, LocalProvenance]).annotate({
      description: "A bundled or local template, whose files depend on its answers.",
    }),
  }).annotate({ description: "A bundled or local template's questions, steps and approval." }),
  Schema.Struct({
    ...describedFields,
    source: RemoteProvenance,
    files: Schema.Array(
      Schema.Struct({
        path: Schema.String.annotate({ description: "Destination-relative output path." }),
        action: Schema.Literals(["copy", "render"]).annotate({
          description: "Whether the file is copied as is or rendered.",
        }),
      }).annotate({ description: "One declared output file." }),
    ).annotate({ description: "Fixed file inventory that Git and reviewed-index templates declare." }),
  }).annotate({ description: "A Git or reviewed-index template's questions, steps, approval and files." }),
]).annotate({ description: "A template's questions, steps and approval, without a destination." });
export type TemplateDescription = typeof TemplateDescription.Type;

const fileEntryFields = {
  path: Schema.String.annotate({ description: "Destination-relative output path." }),
  action: Schema.Literals(["copy", "render", "merge"]).annotate({
    description: "Whether the file is copied, rendered, or merged into an earlier output.",
  }),
  mode: Schema.String.annotate({ description: "Effective file mode as four octal digits, such as 0644." }),
  replaced: Schema.Boolean.annotate({
    description: "Whether it replaced an earlier output of the same run.",
  }),
};

const TemplateFileEntry = Schema.Union([
  Schema.Struct({
    ...fileEntryFields,
    digest: Schema.String.annotate({ description: "SHA-256 hex digest of the planned bytes." }),
    byteLength: Schema.Number.annotate({ description: "Size of the planned bytes." }),
  }).annotate({ description: "An output file and the identity of its bytes." }),
  Schema.Struct({
    ...fileEntryFields,
    secret: Schema.Literal(true).annotate({
      description: "The file can hold secret answers, so its digest and size are withheld.",
      [SchemaNotCredentialAnnotationId]: true,
    }),
  }).annotate({ description: "An owner-only output file that can hold secret answers." }),
]).annotate({ description: "One planned output file." });

const stepEntry = <const S extends readonly [string, ...string[]]>(statuses: S) =>
  Schema.Struct({
    id: Schema.String.annotate({ description: "Step ID, qualified for nested templates." }),
    kind: Schema.Literals(["files", "lando", "message", "template"]).annotate({ description: "Step kind." }),
    status: Schema.Literals(statuses).annotate({ description: "Step status in this run." }),
  }).annotate({ description: "One template step." });

const planFields = {
  template: TemplateIdentity,
  source: TemplateProvenance,
  mode: Schema.Literal("new").annotate({ description: "The run creates a new project." }),
  destination: Schema.String.annotate({ description: "Canonical absolute destination path." }),
  instance: Schema.String.annotate({ description: "Project instance name." }),
  answers: Schema.Record(Schema.String, PromptAnswer).annotate({
    description: "Answers by question address.",
  }),
  files: Schema.Array(TemplateFileEntry).annotate({ description: "Output files in publication order." }),
  messages: Schema.Array(Schema.String).annotate({ description: "Notes from message steps." }),
  lando: Schema.optionalKey(
    Schema.Struct({
      app: Schema.String.annotate({ description: "App name written to the root Landofile." }),
      root: Schema.String.annotate({ description: "Destination-relative root Landofile path." }),
      fragments: Schema.Array(
        Schema.Struct({
          path: Schema.String.annotate({ description: "Destination-relative fragment path." }),
          included: Schema.Boolean.annotate({
            description: "Whether the root Landofile includes the fragment.",
          }),
        }).annotate({ description: "One Landofile fragment." }),
      ).annotate({ description: "Landofile fragments. Empty for a recipe-only plan." }),
    }).annotate({ description: "Landofile the run writes. Absent when it writes none." }),
  ),
};

export const TemplatePlanResult = Schema.Struct({
  status: Schema.Literal("planned").annotate({ description: "The run was planned; no files were written." }),
  ...planFields,
  steps: Schema.Array(stepEntry(["planned", "skipped"])).annotate({ description: "Steps in run order." }),
  approval: PlannedTemplateApproval,
}).annotate({ description: "The files a template run would write." });
export type TemplatePlanResult = typeof TemplatePlanResult.Type;

const TemplateCreatedResult = Schema.Struct({
  status: Schema.Literal("created").annotate({ description: "The run wrote its files." }),
  ...planFields,
  steps: Schema.Array(stepEntry(["completed", "skipped"])).annotate({ description: "Steps in run order." }),
  consent: TemplateConsentVia,
  started: Schema.Literal(false).annotate({ description: "Whether the new app was started." }),
}).annotate({ description: "The files a template run wrote." });

export const CreateResult = Schema.Union([
  TemplateDescription,
  TemplatePlanResult,
  TemplateCreatedResult,
]).annotate({
  identifier: "CreateResult",
  description:
    "Result of lando create, lando templates:describe and lando templates:validate: a described template, a planned run, or a created project.",
});
export type CreateResult = typeof CreateResult.Type;
