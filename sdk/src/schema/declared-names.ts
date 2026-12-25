import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";

// ==== Text that holds no credential only when it is a name the same document declares
/** The {@link SchemaNotCredentialAnnotationId} mark of a string that should name a declared secret. */
export const DECLARED_SECRET_NAME = "declared-secret-name" as const;

/**
 * Annotates a string that names an entry of the document's `secrets` table. Redaction shows a declared name. Any other
 * plain text there can be a secret written in the wrong place, so it is masked like a secret field.
 */
export const declaredSecretName = { [SchemaNotCredentialAnnotationId]: DECLARED_SECRET_NAME };

/** Annotates the document whose `secrets` table, and that of its `variants`, declares those names. */
export const SchemaDeclaresSecretsAnnotationId = "lando/schema/DeclaresSecrets" as const;
export const declaresSecrets = { [SchemaDeclaresSecretsAnnotationId]: true };
