import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import { buildInfoSummary, renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";
import { docSections, sectionRows } from "./ui-document-test-helpers.ts";

const restartField = (restartCount: number | undefined) =>
  sectionRows(
    docSections(
      buildInfoSummary(result(service("web", undefined, restartCount === undefined ? {} : { restartCount }))),
    )[0],
  )[0]?.fields?.find((field) => field.label === "restarts");

test("shows a positive restart count on both human surfaces", () => {
  const info = result(service("web", undefined, { restartCount: 2 }));
  expect(restartField(2)?.value).toBe("2");
  expect(stripAnsi(renderInfoAppResult(info, decorated(160)))).toContain("restarts");
  expect(renderInfoAppResult(info)).toContain("web\trestarts\t2");
  expect(renderInfoAppResult(info).split("\n")[1]).toBe("service\tstate\tHost\tApp Network");
});

test.each([0, undefined])("adds no restart row when the count is %j", (restartCount) => {
  expect(restartField(restartCount)).toBeUndefined();
  const info = result(service("web", undefined, restartCount === undefined ? {} : { restartCount }));
  expect(renderInfoAppResult(info)).not.toContain("\trestarts\t");
});

test.each([
  { end: "a failed command", facts: { exitCode: 4 }, status: "stopped (exit code 4)" },
  {
    end: "an out-of-memory kill",
    facts: { exitCode: 137, oomKilled: true },
    status: "stopped (exit code 137)",
  },
  { end: "SIGTERM", facts: { exitCode: 143 }, status: "stopped" },
  { end: "the kill after the grace period", facts: { exitCode: 137 }, status: "stopped" },
  {
    end: "its own stop signal",
    facts: { exitCode: 131, stop: { signal: "SIGQUIT" } },
    status: "stopped",
  },
  { end: "a finished command", facts: { exitCode: 0 }, status: "stopped" },
] as const)("a service stopped by $end reads `$status` on both human surfaces", ({ facts, status }) => {
  const info = result(service("web", undefined, { status: "stopped", ...facts }));
  expect(sectionRows(docSections(buildInfoSummary(info))[0])[0]?.value).toBe(status);
  expect(renderInfoAppResult(info)).toContain(`web\t${status}\t`);
});
