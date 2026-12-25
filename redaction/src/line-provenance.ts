interface SourceRecord {
  readonly offset: number;
  readonly source: number | undefined;
}

interface OutputSpan {
  readonly offset: number;
  readonly length: number;
  readonly copied: boolean;
}

/** Map value-safe physical lines to their first contributing input record. */
export const createLineProvenance = () => {
  const records: SourceRecord[] = [];
  const spans: OutputSpan[] = [];
  let recordIndex = 0;
  let inputOffset = 0;
  let firstSource: SourceRecord | undefined;

  const sourceAt = (offset: number): SourceRecord | undefined => {
    let next = records[recordIndex + 1];
    while (next !== undefined && next.offset <= offset) {
      recordIndex += 1;
      next = records[recordIndex + 1];
    }
    if (recordIndex > 64 && recordIndex * 2 >= records.length) {
      records.splice(0, recordIndex);
      recordIndex = 0;
    }
    return records[recordIndex];
  };

  const finishLine = (): SourceRecord | undefined => {
    const source = firstSource;
    firstSource = undefined;
    return source;
  };

  return {
    register: (byteLength: number, source: number | undefined) => {
      records.push({ offset: inputOffset, source });
      inputOffset += byteLength;
    },
    observeSpan: (offset: number, length: number, copied: boolean) => {
      if (length > 0) spans.push({ offset, length, copied });
    },
    observeOutput: (bytes: Uint8Array): Array<number | undefined> => {
      const sources: Array<number | undefined> = [];
      let start = 0;
      for (const span of spans) {
        const end = start + span.length;
        let cursor = start;
        while (cursor < end) {
          const offset = span.offset + (span.copied ? cursor - start : 0);
          firstSource ??= sourceAt(offset);
          const relativeNewline = bytes.subarray(cursor, end).indexOf(10);
          if (relativeNewline < 0) break;
          sources.push(finishLine()?.source);
          cursor += relativeNewline + 1;
        }
        start = end;
      }
      spans.length = 0;
      return sources;
    },
    discardCommitted: (retainedBytes: number) => {
      sourceAt(inputOffset - retainedBytes);
    },
    finishLine: () => (finishLine() ?? sourceAt(inputOffset))?.source,
  };
};
