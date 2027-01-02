import {
  type AppConfigResult,
  AppConfigSetEffective,
  AppConfigUnsetEffective,
} from "@lando/engine/operations/app-config-result";
import { isPlainRecord } from "@lando/sdk/landofile";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { type UiDiffEntry, uiCallout, uiVerdict } from "@lando/sdk/ui";
import { Schema } from "effect";
import type { ResultDocument } from "../diagnostic-report";
import { type UiDocumentResult, uiDocumentResult } from "../renderer-boundary";
import { resultPanel } from "./config-text";

export interface ConfigWriteRenderInput {
  readonly file: string;
  readonly subcommand?: string | undefined;
  readonly key?: string | undefined;
  readonly changed?: boolean | undefined;
  readonly affectedPaths?: readonly string[] | undefined;
  readonly dryRun?: boolean | undefined;
  readonly merged?: boolean | undefined;
  readonly editSavedLabel: string;
}

const writeFacts = (input: ConfigWriteRenderInput) => {
  const { file, key } = input;
  const dryRun = input.dryRun === true;
  const paths = input.affectedPaths ?? [];
  const additionalPaths = paths.filter((path) => path !== key);
  const includesSelection = paths.includes(key ?? "");
  const pathLabel = includesSelection ? "Also changes" : "Changed paths";
  const pathText = additionalPaths.join(", ");
  const pathSummary =
    additionalPaths.length === 0 ? "" : `\n${pathLabel}${includesSelection ? "" : ":"} ${pathText}.`;
  const dryRunCallout = dryRun
    ? uiCallout("Dry run — no changes were written.", { tone: "warn", title: "Preview" })
    : undefined;
  return { file, key, dryRun, additionalPaths, pathLabel, pathText, pathSummary, dryRunCallout };
};

const isEffective = Schema.is(Schema.Union([AppConfigSetEffective, AppConfigUnsetEffective]));

const effectiveNote = (result: unknown, preview: boolean): string | undefined => {
  if (!isPlainRecord(result) || result.effective === undefined || !isEffective(result.effective))
    return undefined;
  const { effective } = result;
  const verb = preview ? "would be" : "is";
  if (effective.kind === "absent") return `This key ${verb} absent from the resolved Landofile.`;
  const source = `${escapeDiagnosticText(effective.file)} (${effective.layer} layer)`;
  switch (effective.kind) {
    case "shadowed":
      return `${source} ${preview ? "would override" : "overrides"} this setting.`;
    case "reset":
      return `${source} ${preview ? "would reset" : "resets"} this key.`;
    case "inherited":
      return `This key ${verb} inherited from ${source}.`;
    case "still-present":
      return `${source} ${preview ? "would still set" : "still sets"} this key.`;
  }
};

const composeKeyResult = (input: ConfigWriteRenderInput, result: unknown): UiDocumentResult => {
  const { file, key, dryRun, additionalPaths, pathLabel, pathText, pathSummary, dryRunCallout } =
    writeFacts(input);
  const unset = input.subcommand === "unset";
  const noChange = unset ? input.changed !== true : input.changed === false;
  const note = effectiveNote(result, dryRun);
  const diff: UiDiffEntry[] =
    key === undefined
      ? []
      : [
          {
            kind: noChange ? "unchanged" : unset ? "remove" : "change",
            path: key,
          },
          ...additionalPaths.map((path) => ({ kind: "change" as const, path })),
        ];
  const kv = [{ label: "File", value: file }];
  if (unset && key === undefined && additionalPaths.length > 0)
    kv.push({ label: pathLabel, value: pathText });
  return uiDocumentResult(
    uiVerdict({
      title: noChange
        ? "Config unchanged"
        : dryRun
          ? `Config ${input.subcommand} (dry run)`
          : "Config updated",
      tone: noChange ? "info" : "ok",
      ...(!dryRun ? { variant: "compact" as const } : {}),
      ...(unset && noChange ? { subtitle: "not present" } : {}),
      ...(dryRunCallout !== undefined && !noChange ? { callout: dryRunCallout } : {}),
      diff,
      kv,
      notes: note ? [note] : [],
    }),
    () => {
      const unchanged = unset ? "was not present" : "was already set as requested";
      const action = `${unset ? "unset" : "set"} ${key}`;
      const summary = noChange
        ? `${file}: ${key} ${unchanged} (no change).`
        : `${file}: ${dryRun ? `would ${action} (dry run)` : action}.${pathSummary}`;
      return note ? `${summary}\n${note}` : summary;
    },
  );
};

export const presentConfigBatch = (input: Extract<AppConfigResult, { subcommand: "set" }>) =>
  resultPanel((_result, redact) => {
    const file = redact(input.filePath);
    const entries = input.affectedPaths.map(redact);
    const { changed, dryRun } = input;
    return uiDocumentResult(
      uiVerdict({
        title: !changed ? "Config unchanged" : dryRun ? "Config preview (dry run)" : "Config updated",
        tone: changed ? "ok" : "info",
        kv: [{ label: "File", value: file }],
        diff: entries.map((path) => ({ kind: "change" as const, path })),
      }),
      () =>
        !changed
          ? `${file}: no changes.`
          : `${file}: ${dryRun ? "would change" : "changed"} ${entries.join(", ")}${dryRun ? " (dry run)" : ""}.`,
    );
  });

/** Any effective source comes from the same masked result as JSON. */
export const presentConfigWriteResult = (
  input: ConfigWriteRenderInput,
): UiDocumentResult | ResultDocument | undefined => {
  const { file } = input;
  switch (input.subcommand) {
    case "set":
    case "unset":
      return resultPanel((result, redact) =>
        composeKeyResult(
          {
            ...input,
            file: redact(file),
            key: input.key === undefined ? undefined : redact(input.key),
            affectedPaths: input.affectedPaths?.map(redact),
          },
          result,
        ),
      );
    case "edit": {
      const { dryRun, dryRunCallout } = writeFacts(input);
      const noChange = input.changed === false;
      return uiDocumentResult(
        uiVerdict({
          title: noChange ? "No edits made" : dryRun ? "Config edit (dry run)" : "Config saved",
          tone: noChange ? "info" : "ok",
          ...(!dryRun ? { variant: "compact" as const } : {}),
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
