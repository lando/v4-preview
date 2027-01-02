import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { TrustStoreStatus } from "@lando/sdk/schema";

export const trustStoreDisplayText = (text: string): string =>
  escapeDiagnosticText(text).replace(/[`\p{Cf}]/gu, "?");

/** Why a store is not confirmed to trust the local CA, as one sentence. */
export const trustStoreSentence = ({
  name,
  location,
  state,
  detail,
}: Pick<TrustStoreStatus, "name" | "location" | "state" | "detail">): string => {
  const where = location === undefined ? "" : ` at ${trustStoreDisplayText(location)}`;
  const verdict = state === "unknown" ? "may not trust" : "does not trust";
  const why = detail === undefined ? "" : `: ${detail}`;
  const sentence = `${trustStoreDisplayText(name)}${where} ${verdict} the local CA${why}`;
  return /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
};
