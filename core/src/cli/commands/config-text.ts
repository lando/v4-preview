import { createStandaloneRedactor } from "@lando/redaction/service";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { isPlainRecord } from "@lando/sdk/landofile";
import { redactUiDocument } from "@lando/sdk/ui";
import { Schema } from "effect";
import type { RedactComponent, ResultDocument, ResultUiDocument } from "../diagnostic-report";
import {
  type RenderContext,
  type UiDocumentResult,
  renderDocumentOrText,
  renderUiResult,
} from "../ui-render";

export type ConfigPresentation = UiDocumentResult | ResultUiDocument | ResultDocument | string;

export const resultDocument = (serialize: ResultDocument["serialize"]): ResultDocument => ({
  _tag: "ResultDocument",
  serialize,
});

/** A panel and its plain fallback, both built from the masked result, so neither shows what JSON hides. */
export const resultPanel = (
  compose: (result: unknown, redact: RedactComponent) => UiDocumentResult,
): ResultDocument => ({
  _tag: "ResultDocument",
  serialize: (result, redact) => renderDocumentOrText(compose(result, redact)),
  doc: (result, redact) => compose(result, redact).doc,
});

/** The `value` of an encoded result. */
export const resultValue = (result: unknown): unknown => (isPlainRecord(result) ? result.value : undefined);

/** A selected value: scalars as text, lists and maps in the given serialization. */
export const presentConfigValue = (
  value: unknown,
  serialize: (value: unknown) => string = JSON.stringify,
): ResultDocument | string => {
  if (value === undefined) return "";
  return typeof value === "object" && value !== null
    ? resultDocument((result) => serialize(resultValue(result)))
    : String(value);
};

/** Text for a host that renders a config result without the output boundary, so it masks the result here. */
export const renderConfigPresentation = (
  presented: ConfigPresentation,
  schema: Schema.Codec<unknown, unknown>,
  result: unknown,
  ctx: RenderContext | undefined,
  redactionTokens: readonly string[],
): string => {
  const standalone = createStandaloneRedactor("secrets", { redactionTokens });
  // The host's redactor knows the values registered while the command ran.
  const redactString = (text: string) => {
    const masked = standalone.redactString(text);
    return ctx?.redact === undefined ? masked : ctx.redact(masked);
  };
  const encoded = () =>
    redactValueWithPolicy(
      { redactString },
      structuralRedaction(schema),
      Schema.encodeUnknownSync(schema)(result),
    );
  const serialize = (document: ResultDocument) => document.serialize(encoded(), redactString);
  if (typeof presented === "string") return redactString(presented);
  if (presented._tag === "ResultDocument")
    return presented.doc === undefined
      ? serialize(presented)
      : renderUiResult(presented.doc(encoded(), redactString), ctx, () => serialize(presented));
  const { doc, plain } = presented;
  const plainText = () => {
    const text = typeof plain === "function" ? plain() : plain;
    return typeof text === "object" ? serialize(text) : redactString(text ?? "");
  };
  return renderUiResult(
    redactUiDocument(doc, redactString),
    ctx,
    plain === undefined ? undefined : plainText,
  );
};
