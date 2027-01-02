import type { TrustStoreStatus } from "@lando/sdk/schema";

/** Why a store is not confirmed to trust the local CA, as one sentence. */
export const trustStoreSentence = ({
  name,
  location,
  state,
  detail,
}: Pick<TrustStoreStatus, "name" | "location" | "state" | "detail">): string => {
  const where = location === undefined ? "" : ` at ${location}`;
  const verdict = state === "unknown" ? "could not be checked for" : "does not trust";
  const why = detail === undefined ? "" : `: ${detail}`;
  const sentence = `${name}${where} ${verdict} the local CA${why}`;
  return /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
};
