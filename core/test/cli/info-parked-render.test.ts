import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import { renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";

test("human info marks a parked service and says what runs its own process", () => {
  const parked = result(service("web", undefined, { status: "running", parked: true }));
  const normal = result(service("web", undefined, { status: "running" }));
  for (const context of [undefined, decorated(200)]) {
    const output = stripAnsi(renderInfoAppResult(parked, context));
    expect(output).toContain("parked");
    expect(output).toContain("lando start");
    expect(stripAnsi(renderInfoAppResult(normal, context))).not.toContain("parked");
  }
});
