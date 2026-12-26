import { Schema } from "effect";
import { BoundText, SchemaNotCredentialAnnotationId, SecretRef } from "./environment-value.ts";
import { AbsolutePath, PortablePath } from "./primitives.ts";

// ==== Planned secret files ====================================================
// A secret a service reads from a file. The plan names where the value comes
// from and never holds it, so nothing here may carry bytes or a digest of them.
// The one exception is the literal text around a reference, which is never annotated as safe to show.

/** Largest secret file Lando delivers, in bytes. */
export const SECRET_FILE_MAX_BYTES = 64 * 1024;

/** Names a secret can have, so one table serves files and comma-separated build mount options. */
export const SECRET_FILE_NAME_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/u;

export const SecretFileSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("value").annotate({ description: "Text built from secret store references." }),
    value: Schema.Union([
      SecretRef,
      BoundText.check(
        Schema.makeFilter(({ parts }) => parts.some((part) => typeof part !== "string"), {
          message: "Secret file text needs at least one secret reference.",
        }),
      ),
    ]).annotate({
      description:
        "Reference, or text around references, resolved when a container starts or an image is built.",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("file").annotate({ description: "A file on the host." }),
    path: AbsolutePath.annotate({
      description: "Host file read when a container starts or an image is built.",
      [SchemaNotCredentialAnnotationId]: true,
    }),
    relativeTo: Schema.optionalKey(Schema.Literal("app")).annotate({
      description: "app when the path was resolved from the app root, so isolation can rebase it.",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("environment").annotate({ description: "A host environment variable." }),
    variable: Schema.NonEmptyString.annotate({
      description: "Host environment variable read when a container starts or an image is built.",
      [SchemaNotCredentialAnnotationId]: true,
    }),
  }),
]).annotate({
  identifier: "SecretFileSource",
  description: "Where a secret file's content comes from; never the content itself.",
});
export type SecretFileSource = typeof SecretFileSource.Type;

/** The largest user or group id a Linux file can have; 4294967295 means "leave the owner unchanged". */
export const SECRET_FILE_MAX_OWNER = 4_294_967_294;

const ownerId = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: SECRET_FILE_MAX_OWNER }));
const secretName = Schema.String.check(Schema.isPattern(SECRET_FILE_NAME_PATTERN));
const permissions = {
  uid: ownerId.annotate({ description: "Numeric owner of the file." }),
  gid: ownerId.annotate({ description: "Numeric group of the file." }),
  mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })).annotate({
    description: "File permission bits.",
  }),
};

export const SecretFilePlan = Schema.Struct({
  name: secretName.annotate({
    description: "Name of the top-level secrets entry or inline reference this file comes from.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  target: PortablePath.annotate({
    description: "File path inside the container.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  ...permissions,
  source: SecretFileSource,
}).annotate({
  identifier: "SecretFilePlan",
  description:
    "One secret delivered to a service as a file, written into its container before the container first starts and never mounted.",
});
export type SecretFilePlan = typeof SecretFilePlan.Type;

export const BuildSecretPlan = Schema.Struct({
  name: secretName.annotate({
    description: "Name of the top-level secrets entry or inline reference this build secret comes from.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  id: secretName.annotate({
    description:
      "Id the image build reads it by, and its file name under /run/secrets in build.artifact steps.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  ...permissions,
  source: SecretFileSource,
}).annotate({
  identifier: "BuildSecretPlan",
  description:
    "One secret an image build can read; resolved only when the image is built, and never part of the image.",
});
export type BuildSecretPlan = typeof BuildSecretPlan.Type;
