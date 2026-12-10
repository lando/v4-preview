/** A replacement absorbed physical lines after `line` in the current text. */
export type LineMergeObserver = (line: number, absorbed: number) => void;

const countBreaks = (text: string, start: number, end: number): number => {
  let count = 0;
  for (
    let index = text.indexOf("\n", start);
    index >= 0 && index < end;
    index = text.indexOf("\n", index + 1)
  ) {
    count += 1;
  }
  return count;
};

/** Report a masking span's line merge using only numeric metadata. */
export const observeLineMerge = (
  text: string,
  span: { readonly start: number; readonly end: number; readonly replacement: string },
  observe: LineMergeObserver,
): void => {
  const absorbed =
    countBreaks(text, span.start, span.end) - countBreaks(span.replacement, 0, span.replacement.length);
  if (absorbed > 0) observe(countBreaks(text, 0, span.start), absorbed);
};
