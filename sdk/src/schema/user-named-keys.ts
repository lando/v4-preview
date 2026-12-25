// ==== Records whose keys are names a user chose
export const SchemaUserNamedKeysAnnotationId = "lando/schema/UserNamedKeys" as const;

/**
 * Annotates a record whose keys are names its author chose (a service, a task, a package). Such a key says nothing
 * about the value beside it, so redaction does not judge it as a field name. Leave it off a record whose keys
 * describe their values: variables, labels, options, and free-form settings.
 */
export const userNamedKeys = { [SchemaUserNamedKeysAnnotationId]: true };
