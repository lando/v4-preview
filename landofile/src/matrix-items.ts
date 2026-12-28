/** One item for each combination of a matrix's axes, the last axis changing fastest. */
export const matrixItems = <Value>(axes: readonly (readonly [name: string, values: readonly Value[]])[]) => {
  let items: ReadonlyArray<Readonly<Record<string, Value>>> = [{}];
  for (const [name, values] of axes) {
    items = items.flatMap((item) => values.map((value) => ({ ...item, [name]: value })));
  }
  return items;
};
