import { Schema, SchemaTransformation } from "effect";
import { declaredSecretName } from "./declared-names.ts";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { layerMerge } from "./layer-merge.ts";

const REPLACE = { kind: "replace" } as const;

// A grant names a secret and says where its file goes, so its own fields hold no secret bytes. Annotate each one,
// not the entry: a key the entry does not know (a misplaced `content`) can hold the secret itself.
const NotCredentialText = Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true });
const NotCredentialNumber = Schema.Number.annotate({ [SchemaNotCredentialAnnotationId]: true });
// The source of a secret grant is safe only when it is a declared name; `secrets: [hunter2]` can hold the secret.
const SecretName = Schema.String.annotate(declaredSecretName);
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

const composeGrantEntry = <Owner extends Schema.Top>(
  source: typeof Schema.String,
  owner: Owner,
  target: string,
) =>
  Schema.StructWithRest(
    Schema.Struct({
      source: Schema.optionalKey(source).annotate({
        description: "Top-level configs or secrets entry name this grant references.",
      }),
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

export const ComposeConfigEntry = composeGrantEntry(
  NotCredentialText,
  Schema.String,
  "In-container path for the mounted config; defaults to /<source>.",
);
export const ComposeSecretEntry = composeGrantEntry(
  SecretName,
  NumberOrText,
  "In-container path for the secret file; a relative path is under /run/secrets, and the default is /run/secrets/<source>.",
);

export const BuildSecretEntry = composeGrantEntry(
  SecretName,
  NumberOrText,
  "Build secret id: the id in a Dockerfile RUN --mount=type=secret, and the file name under /run/secrets in build.artifact steps; the default is the source name.",
);

/** Source-name strings or long entries. */
export const composeGrantInput = <
  Entry extends typeof ComposeConfigEntry | typeof ComposeSecretEntry | typeof BuildSecretEntry,
>(
  entry: Entry,
  description: string,
) =>
  layerMerge(Schema.Array(Schema.Union([entry.schema.fields.source.schema, entry])), REPLACE)
    .annotate({ description })
    .pipe(
      Schema.decodeTo(
        layerMerge(Schema.Array(entry), REPLACE),
        SchemaTransformation.transform<
          ReadonlyArray<Entry["Encoded"]>,
          ReadonlyArray<string | Entry["Type"]>
        >({
          decode: (entries) =>
            entries.map((entry) => (typeof entry === "string" ? { source: entry } : entry)),
          encode: (entries) => entries,
        }),
      ),
    )
    .annotate({ description });
