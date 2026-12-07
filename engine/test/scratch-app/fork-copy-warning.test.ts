import { expect, test } from "bun:test";
import { scratchForkCopyWarnings } from "../../src/scratch-app/fork-copy-warning.ts";

test.each([undefined, 1_073_741_823])("does not warn for %s copied bytes", (sizeBytes) => {
  expect(
    scratchForkCopyWarnings({ accelerated: false, ...(sizeBytes === undefined ? {} : { sizeBytes }) }),
  ).toEqual([]);
});

test.each([1_073_741_824, 1_073_741_825])("warns once for %s copied bytes", (sizeBytes) => {
  expect(scratchForkCopyWarnings({ accelerated: false, sizeBytes })).toMatchObject([
    { code: "LANDO_SCRATCH_FORK_LARGE_COPY", context: { bytes: String(sizeBytes) } },
  ]);
});
