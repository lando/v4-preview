import { describe, expect, test } from "bun:test";

import { stripAnsi } from "@lando/renderer/console-layout";
import type { CheckAppResult, CheckResult } from "@lando/sdk/schema";
import { ServiceName } from "@lando/sdk/schema";
import { renderCheckAppResult } from "../../src/cli/commands/check.ts";
import type { RenderContext } from "../../src/cli/renderer-boundary.ts";

const web = ServiceName.make("web");
const check = (url: string, fields: Omit<CheckResult, "id" | "kind" | "service" | "url">): CheckResult => ({
  id: `http:web:${url}`,
  kind: "http",
  service: web,
  url,
  ...fields,
});

const result: CheckAppResult = {
  app: "demo",
  checks: [
    check("http://localhost:3000/", { verdict: "ready", statusCode: 200 }),
    check("http://localhost:3001/", {
      verdict: "expected",
      detail: "nothing is listening on port 3001 yet",
      next: "Start your server or set `command:` in your Landofile.",
    }),
    check("http://localhost:3002/", { verdict: "app-error", statusCode: 500 }),
    check("http://localhost:3003/", { verdict: "service-error", statusCode: 502 }),
    check("http://localhost:3004/", {
      verdict: "lando-error",
      detail: "connection refused",
      next: "Bind it to all interfaces (0.0.0.0) instead of loopback.",
    }),
  ],
};

const decorated: RenderContext = {
  mode: "lando",
  format: "text",
  columns: 120,
  isTTY: true,
  colorMode: "never",
};

describe("check result rendering", () => {
  test("plain output prints one line per check with its verdict words", () => {
    expect(renderCheckAppResult(result)).toBe(
      [
        "web\thttp://localhost:3000/\t200",
        "web\thttp://localhost:3001/\texpected: nothing is listening on port 3001 yet; start your server or set `command:` in your Landofile.",
        "web\thttp://localhost:3002/\t500 from your app",
        "web\thttp://localhost:3003/\t502 from the web server",
        "web\thttp://localhost:3004/\tunreachable",
      ].join("\n"),
    );
  });

  test("an unreachable check leaves its advice to the warning", () => {
    // The LANDO_URL_UNREACHABLE warning prints the remediation; the result must not repeat it.
    for (const ctx of [undefined, decorated]) {
      expect(stripAnsi(renderCheckAppResult(result, ctx))).not.toContain("Bind it to all interfaces");
    }
  });

  test("decorated output lists each URL with its verdict words and a count", () => {
    const text = stripAnsi(renderCheckAppResult(result, decorated));
    expect(text).toContain("Checked");
    expect(text).toContain("demo");
    expect(text).toContain("http://localhost:3000/ 200");
    expect(text).toContain("http://localhost:3001/ · expected: nothing is listening on port 3001 yet;");
    expect(text).toContain("http://localhost:3003/ 502 from the web server");
    expect(text).toContain("http://localhost:3004/ unreachable");
    expect(text).toContain("5 URLs checked");
  });

  test.each([undefined, decorated])(
    "says why nothing was checked and names services that are down",
    (ctx) => {
      const text = stripAnsi(renderCheckAppResult({ app: "demo", checks: [], servicesDown: ["db"] }, ctx));
      expect(text).toContain("No URLs to check for demo");
      expect(text).toContain("db");
    },
  );
});
