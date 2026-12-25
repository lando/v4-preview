// =============================================================================
// Environment names. Runtimes receive each variable as NAME=value and split it
// at the first =, so a name containing = arrives under a different name.
// =============================================================================

export const ASSIGNABLE_ENVIRONMENT_NAME = /^[^=]*$/u;

export const isAssignableEnvironmentName = (name: string): boolean => ASSIGNABLE_ENVIRONMENT_NAME.test(name);

/** Names the key's location only; the value never appears in the finding. */
export const EQUALS_IN_ENVIRONMENT_NAME = {
  message:
    'Environment names cannot contain "=": the container reads everything before the first = as the name.',
  reason: "environment.equals-in-name",
} as const;
