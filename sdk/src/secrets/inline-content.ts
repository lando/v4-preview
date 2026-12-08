const readOwn = (value: object, key: string): unknown => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
};

const INLINE_CONTENT_MASK = /^\[inline content: \d+ bytes\]$/u;

/**
 * The text that replaces an inline mount's `content` in every redacted
 * projection, or `undefined` when `key` of `owner` is not inline mount content.
 * A Landofile setting rendered into an inline file may be confidential, so a
 * projection keeps only its byte length (a digest would let a reader confirm a
 * guessed secret), and masking a mask keeps it. Only the planned shape
 * (`type: "inline"`, `readOnly: true`, string `target` and `content`) qualifies.
 */
export const inlineMountContentMask = (owner: object, key: string): string | undefined => {
  if (key !== "content") return undefined;
  const content = readOwn(owner, "content");
  if (
    typeof content !== "string" ||
    readOwn(owner, "type") !== "inline" ||
    readOwn(owner, "readOnly") !== true ||
    typeof readOwn(owner, "target") !== "string"
  )
    return undefined;
  if (INLINE_CONTENT_MASK.test(content)) return content;
  return `[inline content: ${new TextEncoder().encode(content).length} bytes]`;
};
