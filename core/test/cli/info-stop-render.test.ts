import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import type { InfoAppService } from "@lando/sdk/app";
import { buildInfoSummary, renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";
import { docSections, sectionRows } from "./ui-document-test-helpers.ts";

const stopField = (stop: InfoAppService["stop"]) =>
  sectionRows(
    docSections(buildInfoSummary(result(service("web", undefined, stop === undefined ? {} : { stop }))))[0],
  )[0]?.fields?.find((field) => field.label === "stop");

test("shows the observed stop signal and grace period on both human surfaces", () => {
  const info = result(service("web", undefined, { stop: { signal: "SIGTERM", gracePeriodSeconds: 10 } }));
  expect(stopField({ signal: "SIGTERM", gracePeriodSeconds: 10 })?.value).toBe("SIGTERM, 10s grace");
  expect(stripAnsi(renderInfoAppResult(info, decorated(160)))).toContain("SIGTERM, 10s grace");
  const plain = renderInfoAppResult(info);
  expect(plain).toContain("web\tstop\tSIGTERM, 10s grace");
  expect(plain.split("\n")[1]).toBe("service\tstate\tHost\tApp Network");
});

test.each([
  [{ signal: "SIGINT" }, "SIGINT"],
  [{ gracePeriodSeconds: 0 }, "0s grace"],
])("shows only the observed part of %j", (stop, text) => {
  expect(stopField(stop)?.value).toBe(text);
});

test.each([undefined, {}])("adds no stop line when nothing was observed: %j", (stop) => {
  expect(stopField(stop)).toBeUndefined();
  const info = result(service("web", undefined, stop === undefined ? {} : { stop }));
  expect(renderInfoAppResult(info)).not.toContain("\tstop\t");
});
