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
