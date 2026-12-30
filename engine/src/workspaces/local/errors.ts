export const remediationOr = (
  error: { readonly remediation?: string | undefined },
  fallback: string,
): string =>
  error.remediation !== undefined && error.remediation.trim() !== "" ? error.remediation : fallback;
