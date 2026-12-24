import { COMPLETION_SHELLS, type CompletionShell } from "./shells";

/**
 * The line protocol between a shell adapter and `lando __internal:complete`.
 *
 * Request: `1 <shell> <index> <word>...`, where `words[0]` is the program and `words[index]` the
 * current word up to the cursor. Reply: a header naming what the shell does with an empty list, then
 * one `value` or `value<TAB>description` line per candidate.
 */
export const COMPLETION_PROTOCOL_VERSION = "1";

const MAX_CANDIDATES = 1000;
const MAX_DESCRIPTION_LENGTH = 160;
const UNSAFE_VALUE = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu;

export interface CompletionRequest {
  /** The words between the program and the cursor, unquoted. */
  readonly before: readonly string[];
  /** The current word up to the cursor. */
  readonly current: string;
}

export interface CompletionCandidate {
  readonly value: string;
  readonly description?: string;
}

export interface CompletionReply {
  /** What fits when no candidate is listed: the shell's own file completion, or nothing. */
  readonly fallback: "files" | "none";
  readonly candidates: readonly CompletionCandidate[];
}

type ParsedCompletionRequest =
  | { readonly kind: "request"; readonly request: CompletionRequest }
  | { readonly kind: "invalid"; readonly message: string };

const isCompletionShell = (value: string | undefined): value is CompletionShell =>
  COMPLETION_SHELLS.some((shell) => shell === value);

const invalid = (message: string): ParsedCompletionRequest => ({ kind: "invalid", message });

export const parseCompletionRequest = (argv: readonly string[]): ParsedCompletionRequest => {
  const [version, shell, position, ...words] = argv;
  if (version !== COMPLETION_PROTOCOL_VERSION)
    return invalid(`Unsupported completion protocol version; expected ${COMPLETION_PROTOCOL_VERSION}.`);
  if (!isCompletionShell(shell))
    return invalid(`Unsupported completion shell; expected one of: ${COMPLETION_SHELLS.join(", ")}.`);
  const index = /^[1-9]\d{0,5}$/u.test(position ?? "") ? Number(position) : undefined;
  if (index === undefined || index > words.length)
    return invalid("The completion word index must name a word after the program or the next one.");
  return {
    kind: "request",
    request: { before: words.slice(1, index), current: words[index] ?? "" },
  };
};

export const encodeCompletionReply = (reply: CompletionReply): string => {
  const lines = reply.candidates
    .filter(({ value }) => value !== "" && !UNSAFE_VALUE.test(value))
    .slice(0, MAX_CANDIDATES)
    .map(({ value, description }) => {
      const text = (description ?? "").replace(INVISIBLE, " ").trim();
      if (text === "") return value;
      const characters = [...text];
      return `${value}\t${
        characters.length > MAX_DESCRIPTION_LENGTH
          ? `${characters.slice(0, MAX_DESCRIPTION_LENGTH - 1).join("")}…`
          : text
      }`;
    });
  return [`lando-completion ${COMPLETION_PROTOCOL_VERSION} ${reply.fallback}`, ...lines].join("\n");
};
