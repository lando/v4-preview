import { Schema, SchemaTransformation } from "effect";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { layerMerge } from "./layer-merge.ts";

const REPLACE = { kind: "replace" } as const;

/** A file mode: a number, or an octal string. */
export const PERMISSION_MODE = Schema.Union([Schema.Number, Schema.String]);

export const ExtensionRecord = Schema.Record(
  Schema.TemplateLiteral(["x-", Schema.String]),
  Schema.Unknown,
).annotate({
  description:
    "preserved losslessly; never interpreted by Lando or the provider; implies no vendor-specific behavior.",
});

const composeGrantEntry = <Owner extends Schema.Top>(owner: Owner, target: string) =>
  Schema.StructWithRest(
    Schema.Struct({
      source: Schema.optionalKey(Schema.String).annotate({
        description: "Top-level configs or secrets entry name this grant references.",
      }),
      target: Schema.optionalKey(Schema.String).annotate({ description: target }),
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
  Schema.String,
  "In-container path for the mounted config; defaults to /<source>.",
);
export const ComposeSecretEntry = composeGrantEntry(
  Schema.Union([Schema.Number, Schema.String]),
  "In-container path for the secret file; a relative path is under /run/secrets, and the default is /run/secrets/<source>.",
);

export const BuildSecretEntry = composeGrantEntry(
  Schema.Union([Schema.Number, Schema.String]),
  "Build secret id: the id in a Dockerfile RUN --mount=type=secret, and the file name under /run/secrets in build.artifact steps; the default is the source name.",
);

/** Source-name strings or long entries carry a reference and layout, never secret bytes. */
export const composeGrantInput = <
  Entry extends typeof ComposeConfigEntry | typeof ComposeSecretEntry | typeof BuildSecretEntry,
>(
  entry: Entry,
  description: string,
) =>
  layerMerge(Schema.Array(Schema.Union([Schema.String, entry])), REPLACE)
    .annotate({ description, [SchemaNotCredentialAnnotationId]: true })
    .pipe(
      Schema.decodeTo(
        layerMerge(Schema.Array(entry), REPLACE).annotate({ [SchemaNotCredentialAnnotationId]: true }),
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
    .annotate({ description, [SchemaNotCredentialAnnotationId]: true });
