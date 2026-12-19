import { describe, expect, test } from "bun:test";

import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import type { RebuildAppResult } from "@lando/sdk/app";
import { renderRebuildAppResult } from "../../src/cli/commands/rebuild.ts";
import type { RenderContext } from "../../src/cli/renderer-boundary.ts";
import { connections, routeRow } from "./connection-fixtures";

const result: RebuildAppResult = {
  app: "windows-cms-final",
  servicesRebuilt: ["appserver", "database"],
  servicesStarted: [
    {
      name: "appserver",
      state: "running",
      connections: connections(["http://appserver:80"], "app"),
      routes: [
        routeRow({
          hostMatch: "exact",
          host: "windows-cms-final.lndo.site",
          protocol: "https",
          port: 444,
          pathPrefix: "",
          url: "https://windows-cms-final.lndo.site:444",
        }),
        routeRow({
          hostMatch: "exact",
          host: "windows-cms-final.lndo.site",
          protocol: "http",
          port: 8080,
          pathPrefix: "",
          url: "http://windows-cms-final.lndo.site:8080",
        }),
      ],
    },
    {
      name: "database",
      state: "running",
      connections: connections(["tcp://database:3306"], "app"),
      routes: [],
    },
  ],
};

const decorated: RenderContext = {
  mode: "lando",
  format: "text",
  columns: 80,
  isTTY: true,
  colorMode: "auto",
};

describe("rebuild result rendering", () => {
  test("uses the unified open-right pink rail with a Rebuilt heading in a narrow terminal", () => {
    const output = renderRebuildAppResult(result, decorated);
    const visible = stripAnsi(output);
    expect(visible).toContain("\n╭─ Rebuilt\n│ windows-cms-final is ready");
    expect(visible).not.toMatch(/[╮╯┤]/u);
    expect(visible).toContain("├─ Host\n");
    expect(visible).toContain("https://windows-cms-final.lndo.site:444");
    expect(visible).toContain("├─ Services");
    expect(visible).toContain("│ ✓ appserver  running");
    expect(visible).toContain("App Network: http://appserver:80");
    expect(visible).toContain("│ ✓ database  running");
    expect(visible).toContain("App Network: tcp://database:3306");
    expect(visible).toContain("├─ next\n│ lando info");
    expect(visible).not.toContain("no endpoints");
    for (const line of output.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  });

  test("preserves plain text for non-TTY output", () => {
    expect(renderRebuildAppResult(result)).toBe(
      "rebuilt: windows-cms-final - appserver (running) Host: https://windows-cms-final.lndo.site:444, http://windows-cms-final.lndo.site:8080 App Network: http://appserver:80; database (running) App Network: tcp://database:3306",
    );
  });
});
