import { expect, test } from "bun:test";
import { renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";

test("human info marks a removed service without replacing its observed status", () => {
  const info = result(service("db", undefined, { status: "stopped", removedFromLandofile: true }));
  for (const context of [undefined, decorated(200)]) {
    const output = renderInfoAppResult(info, context);
    expect(output).toContain("stopped");
    expect(output).toContain("Removed");
    expect(output).toContain("lando start");
  }
});
