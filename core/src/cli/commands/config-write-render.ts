import { createStandaloneRedactor } from "@lando/redaction/service";
import { type UiDiffEntry, type UiKvItem, uiCallout, uiVerdict } from "@lando/sdk/ui";
import {
  type RenderContext,
  type UiDocumentResult,
  renderDocumentOrText,
  uiDocumentResult,
} from "../renderer-boundary";
import { configRedactionTokens } from "./config-redaction";

const displayValue = (value: unknown): string => {
  const kind =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "list"
        : typeof value === "object"
          ? "map"
          : typeof value === "string"
            ? "text"
            : typeof value;
  const text = JSON.stringify(value) ?? String(value);
  const escaped = Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code <= 31 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : char;
  }).join("");
  return `${escaped.length > 160 ? `${escaped.slice(0, 157)}...` : escaped} (${kind})`;
};

export interface ConfigWriteRenderInput {
  readonly file: string;
  readonly subcommand?: string | undefined;
  readonly key?: string | undefined;
  readonly value?: unknown;
  readonly changed?: boolean | undefined;
  readonly affectedPaths?: readonly string[] | undefined;
  readonly dryRun?: boolean | undefined;
  readonly merged?: boolean | undefined;
  readonly editSavedLabel: string;
}

/**
 * A no-op (`changed: false`) ends with `(no change)` whether or not it was a dry run, since nothing would
 * be written either way, and never claims validity: a repair-tolerant write can leave pre-existing issues
 * elsewhere in the file.
 */
export const presentConfigWriteResult = (input: ConfigWriteRenderInput): UiDocumentResult | undefined => {
  const { file, key } = input;
  const dryRun = input.dryRun === true;
  const paths = input.affectedPaths ?? [];
  const additionalPaths = paths.filter((path) => path !== key);
  const pathSummary =
    paths.length > 1
      ? `\n${paths.includes(key ?? "") ? "Also changes" : "Changed paths:"} ${additionalPaths.join(", ")}.`
      : "";
  const extraPathKv: UiKvItem[] =
    paths.length > 1
      ? [
          {
            label: paths.includes(key ?? "") ? "Also changes" : "Changed paths",
            value: additionalPaths.join(", "),
          },
        ]
      : [];
  const dryRunCallout = dryRun
    ? uiCallout("Dry run — no changes were written.", { tone: "warn", title: "Preview" })
    : undefined;
  switch (input.subcommand) {
    case "set": {
      const redactor = createStandaloneRedactor("secrets", { redactionTokens: configRedactionTokens(input) });
      const value = displayValue(redactor.redactValue(input.value));
      const noChange = input.changed === false;
      const diff: UiDiffEntry[] =
        key === undefined
          ? []
          : [
              { kind: noChange ? "unchanged" : "change", path: key, after: value },
              ...additionalPaths.map((path) => ({ kind: "change" as const, path })),
            ];
      return uiDocumentResult(
        uiVerdict({
          title: noChange ? "Config unchanged" : dryRun ? "Config set (dry run)" : "Config updated",
          tone: noChange ? "info" : "ok",
          ...(!dryRun ? { variant: "compact" as const } : {}),
          ...(noChange ? { subtitle: "no change" } : {}),
          ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
          diff,
          kv: [{ label: "File", value: file }],
        }),
        () => {
          if (noChange) return `${file}: ${key} is already set to ${value} (no change).`;
          return (
            (dryRun ? `${file}: would set ${key} = ${value} (dry run).` : `${file}: set ${key} = ${value}.`) +
            pathSummary
          );
        },
      );
    }
    case "unset": {
      const noChange = input.changed !== true;
      const diff: UiDiffEntry[] =
        key === undefined
          ? []
          : [
              { kind: noChange ? "unchanged" : "remove", path: key },
              ...additionalPaths.map((path) => ({ kind: "change" as const, path })),
            ];
      return uiDocumentResult(
        uiVerdict({
          title: noChange ? "Config unchanged" : dryRun ? "Config unset (dry run)" : "Config updated",
          tone: noChange ? "info" : "ok",
          ...(!dryRun ? { variant: "compact" as const } : {}),
          ...(noChange ? { subtitle: "not present" } : {}),
          ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
          diff,
          kv: [{ label: "File", value: file }, ...(diff.length === 0 ? extraPathKv : [])],
        }),
        () => {
          if (noChange) return `${file}: ${key} was not present (no change).`;
          return (dryRun ? `${file}: would unset ${key} (dry run).` : `${file}: unset ${key}.`) + pathSummary;
        },
      );
    }
    case "edit": {
      const noChange = input.changed === false;
      return uiDocumentResult(
        uiVerdict({
          title: noChange ? "No edits made" : dryRun ? "Config edit (dry run)" : "Config saved",
          tone: noChange ? "info" : "ok",
          ...(!dryRun ? { variant: "compact" as const } : {}),
          ...(noChange ? { subtitle: "no change" } : {}),
          ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
          kv: [
            { label: "File", value: file },
            { label: "Document", value: input.editSavedLabel },
          ],
          ...(input.merged === true
            ? {
                notes: [
                  `${dryRun ? "Would merge" : "Merged"} your edits with changes made to ${file} while the editor was open.`,
                ],
              }
            : {}),
        }),
        () => {
          const saved = noChange
            ? `${file}: no edits made to ${input.editSavedLabel} (no change).`
            : dryRun
              ? `${file}: would save edited ${input.editSavedLabel} (dry run).`
              : `${file}: saved edited ${input.editSavedLabel}.`;
          if (input.merged !== true) return saved;
          return `${dryRun ? "Would merge" : "Merged"} your edits with changes made to ${file} while the editor was open.\n${saved}`;
        },
      );
    }
    case "validate":
      return uiDocumentResult(
        uiVerdict({
          title: "Config valid",
          tone: "ok",
          variant: "compact",
          subtitle: file,
        }),
        () => `${file}: valid.`,
      );
    default:
      return undefined;
  }
};

export const renderConfigWriteResult = (
  input: ConfigWriteRenderInput,
  ctx?: RenderContext,
): string | undefined => {
  const presented = presentConfigWriteResult(input);
  return presented === undefined ? undefined : renderDocumentOrText(presented, ctx);
};
