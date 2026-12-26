/** Where each unit of a text read in another form stands in the text it came from. */
export class SourceMap {
  // Units of the read text from `readAt[i]` on are written from `sourceAt[i]` on.
  readonly #readAt: number[] = [0];
  readonly #sourceAt: number[];

  constructor(sourceStart: number) {
    this.#sourceAt = [sourceStart];
  }

  add(readAt: number, sourceAt: number): void {
    this.#readAt.push(readAt);
    this.#sourceAt.push(sourceAt);
  }

  readonly sourceOffset = (index: number): number => {
    let low = 0;
    let high = this.#readAt.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((this.#readAt[middle] ?? 0) <= index) low = middle;
      else high = middle - 1;
    }
    return (this.#sourceAt[low] ?? 0) + index - (this.#readAt[low] ?? 0);
  };
}
