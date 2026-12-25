import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Schema } from "effect";

import { PROVIDER_ACCEPTANCE_CELLS } from "../../../scripts/provider-matrix-plan.ts";

const Workflow = Schema.Struct({
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      if: Schema.optionalKey(Schema.String),
      uses: Schema.optionalKey(Schema.String),
      with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      strategy: Schema.optionalKey(
        Schema.Struct({
          matrix: Schema.Struct({
            include: Schema.Array(Schema.Struct({ cell: Schema.String, "runs-on": Schema.String })),
          }),
        }),
      ),
    }),
  ),
});

const { jobs } = Schema.decodeUnknownSync(Workflow)(
  Bun.YAML.parse(
    await Bun.file(resolve(import.meta.dirname, "../../../.github/workflows/provider-matrix.yml")).text(),
  ),
);

test("every macOS and Windows cell is its own job, skipped when no runner can take it", () => {
  const native = PROVIDER_ACCEPTANCE_CELLS.filter((cell) => cell.platform !== "linux");
  expect(native.length).toBeGreaterThan(0);
  for (const cell of native) {
    const variable = `vars.${cell.runnerVariable}`;
    expect(jobs[cell.id]).toMatchObject({
      if:
        cell.runsOn === undefined
          ? `\${{ github.event_name != 'pull_request' && ${variable} != '' }}`
          : "${{ github.event_name != 'pull_request' }}",
      uses: "./.github/workflows/_provider-cell.yml",
      with: {
        cell: cell.id,
        "runs-on":
          cell.runsOn === undefined ? `\${{ ${variable} }}` : `\${{ ${variable} || '${cell.runsOn}' }}`,
      },
    });
    expect(jobs[cell.id]?.with?.["starts-app"] === true).toBe(cell.setup === "app-lifecycle");
  }
});

test("the Linux matrix runs exactly the plan's Linux cells on their runners", () => {
  const rows = jobs["provider-contracts"]?.strategy?.matrix.include ?? [];
  expect(rows.map((row) => [row.cell, row["runs-on"]]).sort()).toEqual(
    PROVIDER_ACCEPTANCE_CELLS.filter((cell) => cell.platform === "linux")
      .map((cell) => [cell.id, cell.runsOn ?? ""])
      .sort(),
  );
});
