import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { formatValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { type SelectorResolution, entryHasField, getAtPath } from "./dot-path.ts";

export type Resolved = Extract<SelectorResolution, { readonly _tag: "Resolved" }>;
export type Unmatched = Extract<SelectorResolution, { readonly _tag: "Unmatched" }>;
export type Ambiguous = Extract<SelectorResolution, { readonly _tag: "Ambiguous" }>;
/** What a write addresses: a path, or a `[field=value]` entry that no list entry matches. */
export type WriteTarget = Resolved | Unmatched;

/** Several entries match a `[field=value]` segment; every verb refuses to pick one. */
export const ambiguousSelectorError = (
  key: string,
  file: string,
  ambiguous: Ambiguous,
): LandofileWriteValidationError => {
  const list = formatValidationIssuePath(ambiguous.list);
  const entries = ambiguous.indexes.map((index) => `\`${list}[${index}]\``);
  return new LandofileWriteValidationError({
    message: `\`${key}\` matches ${entries.length} entries of \`${list}\` whose \`${ambiguous.field}\` is ${JSON.stringify(ambiguous.value)}.`,
    file,
    path: key,
    issues: [
      {
        ...validationIssue(
          ambiguous.list,
          `Entries ${ambiguous.indexes.join(", ")} all have this \`${ambiguous.field}\`.`,
          `Select one by index, for example ${entries[0]}.`,
        ),
        reason: "ambiguous-selector",
      },
    ],
    remediation: `Address one entry by index (${entries.join(", ")}), or give the entries distinct \`${ambiguous.field}\` values.`,
  });
};

export const noMatchError = (
  key: string,
  file: string,
  unmatched: Unmatched,
): LandofileWriteValidationError => {
  const list = formatValidationIssuePath(unmatched.list);
  const append = `Append one with \`${list}[+]\` whose \`${unmatched.field}\` is ${JSON.stringify(unmatched.value)}.`;
  return new LandofileWriteValidationError({
    message: `\`${key}\` selects no entry: no entry of \`${list}\` has \`${unmatched.field}\` ${JSON.stringify(unmatched.value)}.`,
    file,
    path: key,
    issues: [
      {
        ...validationIssue(unmatched.list, `No entry has this \`${unmatched.field}\`.`, append),
        reason: "no-match",
      },
    ],
    remediation: `${append} A \`[${unmatched.field}=...]\` selector only addresses existing entries. The file was left unchanged.`,
  });
};

/**
 * An edit through `[field=value]` must leave each entry it selected a map whose `field` is still `value`;
 * renaming goes through the index. An `unset` that removes the entry itself is not a rename.
 */
export const selectedEntryRefusal = (
  target: Resolved,
  edit: { readonly next: unknown; readonly operation: "set" | "unset" },
  document: { readonly key: string; readonly file: string },
): LandofileWriteValidationError | undefined => {
  const entry = target.selected.find(
    ({ position, field, value }) =>
      (edit.operation === "set" || position < target.path.length - 1) &&
      !entryHasField(getAtPath(edit.next, target.path.slice(0, position + 1)), field, value),
  );
  if (entry === undefined) return undefined;
  const indexed = target.path.slice(0, entry.position + 1);
  const rename = `Address the entry by index to change its \`${entry.field}\`, for example \`${formatValidationIssuePath([...indexed, entry.field])}\`.`;
  return new LandofileWriteValidationError({
    message: `\`${document.key}\` selects an entry by its \`${entry.field}\`, so it cannot change or remove that \`${entry.field}\`.`,
    file: document.file,
    path: document.key,
    issues: [
      {
        ...validationIssue(
          [...indexed, entry.field],
          `The selected entry must keep \`${entry.field}\` ${JSON.stringify(entry.value)}.`,
          rename,
        ),
        reason: "selected-field-change",
      },
    ],
    remediation: `${rename} To replace \`${formatValidationIssuePath(indexed)}\` as a whole, keep \`${entry.field}\` in the new value. The file was left unchanged.`,
  });
};
