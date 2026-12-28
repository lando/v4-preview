// Recovery advice for a command that failed after it changed or may have changed storage. Each
// storage command records its work under its own failure-context keys, so the advice always names
// the command that did the work.

/** Failure-context keys a storage reset writes once it deleted, created, or may have deleted a store. */
export const STORAGE_RESET_CONTEXT_KEYS = [
  "storageDeleted",
  "storageCreated",
  "storageDeleteUnconfirmed",
] as const;

/** Failure-context keys `storage:prune` writes once it deleted or may have deleted a volume. */
export const STORAGE_PRUNE_CONTEXT_KEYS = ["storagePruned", "storagePruneUnconfirmed"] as const;

/**
 * Failure-context key an interrupted database command writes with its next step, such as `lando start`
 * after a restore that already replaced the data. Running that command again would be wrong.
 */
export const DATABASE_NEXT_STEP_CONTEXT_KEY = "databaseNextStep";

/** Recovery once `storage:reset` changed or may have changed storage. */
export const storageResetStartRemediation =
  "Do not repeat the storage reset. Run `lando start` to recreate the services from your Landofile after resolving the reported error.";

/** Recovery once `storage:prune` deleted or may have deleted a volume. */
export const storagePruneRetryRemediation =
  "Run `lando storage:prune` again after resolving the reported error; volumes it already deleted are no longer listed.";

/** Recovery advice and the command that collects its diagnostics, owned by the command that did the work. */
interface StorageWorkRecovery {
  readonly remediation: string;
  readonly diagnostics: string;
}

const STORAGE_WORK_RECOVERY: ReadonlyArray<StorageWorkRecovery & { readonly keys: readonly string[] }> = [
  {
    keys: STORAGE_RESET_CONTEXT_KEYS,
    remediation: storageResetStartRemediation,
    diagnostics: "To collect diagnostics during recovery, use `lando start --debug --trace`.",
  },
  {
    keys: STORAGE_PRUNE_CONTEXT_KEYS,
    remediation: storagePruneRetryRemediation,
    diagnostics: "To collect diagnostics, use `lando storage:prune --debug --trace`.",
  },
];

/**
 * The recovery for storage work a failure context records (a store deleted, created, or its delete
 * attempted without an answer, or a database command cut short), or `undefined` when the context records none.
 */
export const storageWorkRecovery = (
  context: Readonly<Record<string, unknown>> | undefined,
): StorageWorkRecovery | undefined => {
  if (context === undefined) return undefined;
  const databaseNextStep = context[DATABASE_NEXT_STEP_CONTEXT_KEY];
  if (typeof databaseNextStep === "string")
    return {
      remediation: databaseNextStep,
      diagnostics: "To collect diagnostics, use `lando start --debug --trace`.",
    };
  return STORAGE_WORK_RECOVERY.find(({ keys }) =>
    keys.some((key) => {
      const value = context[key];
      return Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.length > 0;
    }),
  );
};
