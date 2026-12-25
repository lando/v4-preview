import { Schema, SchemaTransformation } from "effect";
import { BoundText, SchemaNotCredentialAnnotationId, SecretRef } from "./environment-value.ts";
import { layerMerge } from "./layer-merge.ts";
import { SECRET_FILE_NAME_PATTERN } from "./secret-files.ts";
import { admitsSecretReference } from "./secret-site-annotation.ts";

const REPLACE = { kind: "replace" } as const;

// A grant names a secret and says where its file goes, so its own fields hold no secret bytes. Annotate each one,
// not the entry: a key the entry does not know (a misplaced `content`) can hold the secret itself.
const NotCredentialText = Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true });
const NotCredentialNumber = Schema.Number.annotate({ [SchemaNotCredentialAnnotationId]: true });
const NumberOrText = Schema.Union([NotCredentialNumber, NotCredentialText]);

/** A file mode: a number, or an octal string. */
export const PERMISSION_MODE = NumberOrText;

export const ExtensionRecord = Schema.Record(
  Schema.TemplateLiteral(["x-", Schema.String]),
  Schema.Unknown,
).annotate({
  description:
    "preserved losslessly; never interpreted by Lando or the provider; implies no vendor-specific behavior.",
});

const composeGrantEntry = <Source extends Schema.Top, Owner extends Schema.Top>(
  source: { readonly schema: Source; readonly description: string },
  owner: Owner,
  target: string,
) =>
  Schema.StructWithRest(
    Schema.Struct({
      source: Schema.optionalKey(source.schema).annotate({ description: source.description }),
      target: Schema.optionalKey(NotCredentialText).annotate({ description: target }),
      uid: Schema.optionalKey(owner).annotate({
        description: "Optional numeric user id applied to the granted file.",
      }),
      gid: Schema.optionalKey(owner).annotate({
        description: "Optional numeric group id applied to the granted file.",
      }),
      mode: Schema.optionalKey(PERMISSION_MODE).annotate({
        description: "Optional file mode as an integer or octal string applied to the granted file.",
      }),
    }),
    [ExtensionRecord],
  );

const ComposeConfigEntry = composeGrantEntry(
  { schema: NotCredentialText, description: "Top-level configs entry name this grant references." },
  Schema.String,
  "In-container path for the mounted config; defaults to /<source>.",
);

// Only a string that can be a name is safe to show: text around a reference can hold the secret.
const SecretName = Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: SECRET_FILE_NAME_PATTERN });
const SECRET_SOURCE = {
  schema: Schema.Union([admitsSecretReference(SecretName, "grant"), SecretRef, BoundText]),
  description:
    "Name of a top-level secrets entry, or one whole secret store reference such as ${secret:NAME}. A reference that is no file name needs a target.",
};

export const ComposeSecretEntry = composeGrantEntry(
  SECRET_SOURCE,
  NumberOrText,
  "In-container path for the secret file; a relative path is under /run/secrets, and the default is /run/secrets/<source>.",
);

export const BuildSecretEntry = composeGrantEntry(
  SECRET_SOURCE,
  NumberOrText,
  "Build secret id: the id in a Dockerfile RUN --mount=type=secret, and the file name under /run/secrets in build.artifact steps; the default is the source name.",
);

/** A grant list accepts a bare source or a long entry, and holds long entries once decoded. */
const grantInput = <Source extends Schema.Top, Entry extends Schema.Top>(
  source: Source,
  entry: Entry,
  toEntry: (grant: Source["Type"] | Entry["Type"]) => Entry["Encoded"],
  description: string,
) =>
  layerMerge(Schema.Array(Schema.Union([source, entry])), REPLACE)
    .annotate({ description })
    .pipe(
      Schema.decodeTo(
        layerMerge(Schema.Array(entry), REPLACE),
        SchemaTransformation.transform<
          ReadonlyArray<Entry["Encoded"]>,
          ReadonlyArray<Source["Type"] | Entry["Type"]>
        >({ decode: (grants) => grants.map(toEntry), encode: (grants) => grants }),
      ),
    )
    .annotate({ description });

export const configGrantInput = (description: string) =>
  grantInput(
    NotCredentialText,
    ComposeConfigEntry,
    (grant) => (typeof grant === "string" ? { source: grant } : grant),
    description,
  );

/** A secret grant carries a name or reference and a layout. */
export const secretGrantInput = (entry: typeof ComposeSecretEntry, description: string) =>
  grantInput(
    SECRET_SOURCE.schema,
    entry,
    (grant) => (typeof grant === "string" || "_tag" in grant ? { source: grant } : grant),
    description,
  );
