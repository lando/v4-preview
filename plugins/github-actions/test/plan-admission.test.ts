import { expect, it } from "bun:test";
import { Effect } from "effect";
import { planWorkflows } from "../src/operations.ts";
import { repository } from "./fixtures.ts";

const ci = `on: push
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os: [linux, mac]
        node: [20]
    steps:
      - run: echo build
  dynamic:
    runs-on: ubuntu-latest
    strategy:
      matrix: \${{ fromJSON(vars.MATRIX) }}
    steps:
      - run: echo dynamic
`;
const plan = async (job: string, matrix: readonly string[]) => {
  await using repo = await repository({ "ci.yml": ci });
  return await Effect.runPromise(planWorkflows({ root: repo.root, event: "push", ref: "main", job, matrix }));
};

it("filters legs by JSON or text value and leaves a runtime matrix to report itself", async () => {
  const build = await plan("build", ["os=mac", "node=20"]);
  expect(build.workflows[0]?.jobs.map((job) => [job.id, job.legs.map((leg) => leg.matrix)])).toEqual([
    ["build", [{ os: "mac", node: 20 }]],
  ]);
  const json = await plan("build", ['os="linux"']);
  expect(json.workflows[0]?.jobs[0]?.legs.map((leg) => leg.matrix)).toEqual([{ os: "linux", node: 20 }]);
  const dynamic = await plan("dynamic", ["os=linux"]);
  expect(dynamic.workflows[0]?.jobs[0]?.strategy).toEqual({
    status: "runtime",
    depends: ["vars"],
    references: ["vars.MATRIX"],
  });
});
