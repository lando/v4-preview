/** The issues a refused plan reports, with each path relative to its service. */
export const refusedIssues = async (planned: Promise<unknown>) => {
  const error: unknown = await planned.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(typeof error === "object" && error !== null && "issues" in error && Array.isArray(error.issues)))
    throw new Error(`expected planning to fail with issues, got ${String(error)}`);
  return error.issues.map(
    (issue: { path: ReadonlyArray<unknown>; reason?: unknown; suggestion?: unknown }) => ({
      path: issue.path.slice(2),
      reason: issue.reason,
      suggestion: issue.suggestion,
    }),
  );
};
