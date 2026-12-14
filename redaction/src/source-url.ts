const URL_SPAN = /[a-z][a-z\d+.-]*:\/\/[^\s]+/giu;

const CLOSING_WRAPPER: Readonly<Record<string, string>> = {
  "'": "'",
  '"': '"',
  "<": ">",
  "(": ")",
  "[": "]",
};

const stripUrlCredentials = (raw: string): string => {
  const schemeEnd = raw.indexOf("://") + 3;
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    const formatted = url.toString();
    // Avoid synthesizing a trailing `/` on origin-only URLs (`http://host:8080`).
    const queryOrHash = raw.search(/[?#]/u);
    const beforeQuery = queryOrHash >= 0 ? raw.slice(schemeEnd, queryOrHash) : raw.slice(schemeEnd);
    return !beforeQuery.includes("/") && formatted.endsWith("/") ? formatted.slice(0, -1) : formatted;
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    let authorityEnd = raw.length;
    for (let index = schemeEnd; index < raw.length; index += 1) {
      const code = raw.charCodeAt(index);
      if (code === 47 || code === 63 || code === 35) {
        authorityEnd = index;
        break;
      }
    }
    const lastAt = raw.lastIndexOf("@", authorityEnd - 1);
    const withoutUserinfo = lastAt >= schemeEnd ? `${raw.slice(0, schemeEnd)}${raw.slice(lastAt + 1)}` : raw;
    return withoutUserinfo.replace(/[?#].*$/u, "");
  }
};

const TRAILING_SENTENCE_PUNCTUATION = /[,.:;)\]}]/u;

const countChar = (text: string, end: number, char: string): number => {
  let count = 0;
  for (let index = 0; index < end; index += 1) {
    if (text[index] === char) count += 1;
  }
  return count;
};

const isUnwrappedTrailingPunctuation = (candidate: string, trimEnd: number): boolean => {
  const char = candidate[trimEnd - 1];
  if (char === undefined || !TRAILING_SENTENCE_PUNCTUATION.test(char)) return false;
  if (char === "]") return countChar(candidate, trimEnd, "]") > countChar(candidate, trimEnd, "[");
  if (char === ")") return countChar(candidate, trimEnd, ")") > countChar(candidate, trimEnd, "(");
  return true;
};

// Locator forms without `scheme://` that can still carry `user:password@`: protocol-relative `//`
// and UNC `\\` tokens, and scp-style `user:password@host:path`, whose password may hold `/`.
const SEPARATOR_TOKEN = /(?<=^|[\s'"<([])(?:\/\/|\\\\)\S+/gu;
const SCP_USERINFO =
  /(?<=^|[\s'"<([])(?![a-z][a-z\d+.-]*:\/\/)[^\s@:/\\'"<>()[\]]+:\S*@(?=(?:\[[^\]\s]+\]|(?!sha(?:256|384|512):)[^\s@:/\\]+):)/giu;

const stripSeparatorToken = (token: string): string => {
  const rest = token.slice(2);
  const authority = rest.split(/[/\\?#]/u, 1)[0] ?? "";
  // A password holding `/` ends the authority early, so a `:` before a later `@` marks userinfo too.
  const colon = rest.indexOf(":");
  const at = authority.includes("@")
    ? authority.lastIndexOf("@")
    : colon >= 0 && rest.lastIndexOf("@") > colon
      ? rest.lastIndexOf("@")
      : -1;
  const stripped = `${token.slice(0, 2)}${rest.slice(at + 1)}`;
  return token.startsWith("//") ? stripped.replace(/[?#][^\s'")\]>]*/u, "") : stripped;
};

const stripUrlSpans = (source: string): string =>
  source.replace(URL_SPAN, (raw, offset: number, full: string) => {
    const opener = offset > 0 ? full[offset - 1] : undefined;
    const closer = opener === undefined ? undefined : CLOSING_WRAPPER[opener];
    let candidate = raw;
    let suffix = "";
    if (closer !== undefined) {
      let trimEnd = candidate.length;
      while (
        trimEnd > 0 &&
        TRAILING_SENTENCE_PUNCTUATION.test(candidate[trimEnd - 1] ?? "") &&
        candidate[trimEnd - 1] !== closer
      ) {
        trimEnd -= 1;
      }
      if (trimEnd > 0 && candidate[trimEnd - 1] === closer) {
        const splitAt = trimEnd - 1;
        suffix = candidate.slice(splitAt);
        candidate = candidate.slice(0, splitAt);
      }
    } else {
      let trimEnd = candidate.length;
      while (trimEnd > 0 && isUnwrappedTrailingPunctuation(candidate, trimEnd)) {
        trimEnd -= 1;
      }
      if (trimEnd < candidate.length) {
        suffix = candidate.slice(trimEnd);
        candidate = candidate.slice(0, trimEnd);
      }
    }
    return `${stripUrlCredentials(candidate)}${suffix}`;
  });

export const displaySource = (source: string): string =>
  stripUrlSpans(source).replace(SEPARATOR_TOKEN, stripSeparatorToken).replace(SCP_USERINFO, "");

/** Match diagnostic prose without mistaking credentials or URL paths for error text. */
export const omitSourceUrls = (text: string): string => text.replace(URL_SPAN, "");
