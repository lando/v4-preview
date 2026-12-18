import { describe, expect, test } from "bun:test";
import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import { formatPlainDocument, formatRailDocument } from "@lando/renderer/ui";
import {
  uiCallout,
  uiCode,
  uiDiff,
  uiDocument,
  uiKv,
  uiList,
  uiRows,
  uiSection,
  uiTable,
  uiText,
  uiVerdict,
} from "@lando/sdk/ui";

const ESC = String.fromCharCode(27);
const PINK = `${ESC}[95m`;
const CYAN = `${ESC}[36m`;
const AMBER = `${ESC}[33m`;
const GREEN = `${ESC}[32m`;
const RED = `${ESC}[31m`;
const ST = `${ESC}\\`;

const chromaticSGR = new RegExp(
  `${ESC}\\[(?:\\d+;)*(?:3[0-7]|9[0-7]|4[0-7]|10[0-7]|38;[\\d;]+|48;[\\d;]+)(?:;\\d+)*m`,
  "u",
);

describe("formatRailDocument", () => {
  test("renders status rows with packed fields, remedies, and next steps in the open-right pink rail", () => {
    const doc = uiDocument({
      title: "Needs attention",
      tone: "warn",
      subtitle: "Lando 4.0.0 · provider lando",
      sections: [
        uiSection("provider", [
          uiRows([
            {
              label: "preferred-host-ports",
              tone: "warn",
              fields: [
                { label: "host", value: "127.0.0.1" },
                { label: "ports", value: "80,443" },
              ],
              remedy: "Stop the process holding the port. Run `lando restart`.",
            },
            { label: "host-proxy-transport", tone: "error", value: "3×" },
          ]),
        ]),
        uiSection("mcp", [uiRows([{ label: "mcp", tone: "ok", value: "pass" }])]),
      ],
      nextSteps: ["lando restart"],
      footer: "4 checks · 1 failed · 1 warning",
    });

    const out = formatRailDocument(doc, { columns: 80 });
    expect(out.startsWith(`${PINK}╭─`)).toBe(true);
    expect(out).toContain(`${AMBER}! preferred-host-ports`);
    expect(out).toContain(`${RED}✗ host-proxy-transport`);
    expect(out).toContain(`${GREEN}✓ mcp`);
    expect(out).toContain(`${CYAN}\`lando restart\``);
    expect(stripAnsi(out)).toBe(
      [
        "╭─ Needs attention",
        "│ Lando 4.0.0 · provider lando",
        "│",
        "│ provider",
        "│ ! preferred-host-ports",
        "│   host: 127.0.0.1 · ports: 80,443",
        "│   ↳ Stop the process holding the port. Run `lando restart`.",
        "│",
        "│ ✗ host-proxy-transport  3×",
        "│",
        "│ mcp",
        "│ ✓ mcp  pass",
        "│",
        "├─ next",
        "│ lando restart",
        "╰─ 4 checks · 1 failed · 1 warning",
      ].join("\n"),
    );
  });

  test("renders aligned row fields across sibling rows and preserves OSC 8 hyperlinks", () => {
    const doc = uiDocument({
      title: "my-app",
      sections: [
        uiSection("services", [
          uiRows([
            {
              label: "web",
              tone: "ok",
              value: "running",
              fieldLayout: "aligned",
              fields: [
                { label: "type", value: "php" },
                { label: "provider", value: "lando" },
                { label: "url", value: "https://my-app.lndo.site", href: "https://my-app.lndo.site" },
              ],
            },
          ]),
        ]),
      ],
      footer: "1 service",
    });

    const out = formatRailDocument(doc, { columns: 80, hyperlinks: true });
    expect(out).toContain(`${ESC}]8;;https://my-app.lndo.site${ST}https://my-app.lndo.site${ESC}]8;;${ST}`);
    expect(stripAnsi(out)).toBe(
      [
        "╭─ my-app",
        "│",
        "│ services",
        "│ ✓ web  running",
        "│   type     : php",
        "│   provider : lando",
        "│   url      : https://my-app.lndo.site",
        "╰─ 1 service",
      ].join("\n"),
    );
  });

  test("renders tables aligned under the rail, wraps long last columns, and stacks on narrow widths", () => {
    const doc = uiDocument({
      title: "Apps",
      blocks: [
        uiTable(
          ["APP", "STATUS", { label: "SVCS", align: "right" }, "ROOT"],
          [
            [
              "alpha",
              { text: "running", tone: "ok", glyph: true },
              "2",
              { text: "/home/aaron/projects/alpha", href: "file:///home/aaron/projects/alpha" },
            ],
            ["beta", { text: "stopped", tone: "skipped", glyph: true }, "10", "/home/aaron/beta"],
          ],
        ),
      ],
      footer: "2 apps",
    });

    const wide = formatRailDocument(doc, { columns: 80 });
    expect(stripAnsi(wide)).toBe(
      [
        "╭─ Apps",
        "│ APP    STATUS     SVCS  ROOT",
        "│ alpha  ✓ running     2  /home/aaron/projects/alpha",
        "│ beta   – stopped    10  /home/aaron/beta",
        "╰─ 2 apps",
      ].join("\n"),
    );
    expect(wide).toContain(`${ESC}]8;;file:///home/aaron/projects/alpha${ST}`);

    // Narrow terminal stacks rows cleanly without overflowing width.
    const narrow = formatRailDocument(doc, { columns: 30 });
    for (const line of stripAnsi(narrow).split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(30);
    }
    expect(stripAnsi(narrow)).toContain("│ alpha");
    expect(stripAnsi(narrow)).toContain("│   status : ✓ running");
  });

  test("renders kv, list, text, code blocks, and verdicts cleanly", () => {
    const doc = uiDocument({
      title: "Config summary",
      blocks: [
        uiKv([
          { label: "provider", value: "lando", tone: "ok" },
          { label: "root", value: "/tmp/demo" },
        ]),
        uiList(["first item", { text: "second warning", tone: "warn" }], { style: "bullet" }),
        uiText("Run `lando info` to inspect.", { dim: true, codeSpans: true }),
        uiCode("name: demo\nservices:\n  web: {}"),
      ],
      nextCommands: ["info"],
      footer: "done",
    });

    const out = formatRailDocument(doc, { columns: 80 });
    expect(stripAnsi(out)).toBe(
      [
        "╭─ Config summary",
        "│ provider : ✓ lando",
        "│ root     : /tmp/demo",
        "│",
        "│ • first item",
        "│ ! second warning",
        "│",
        "│ Run `lando info` to inspect.",
        "│",
        "│ name: demo",
        "│ services:",
        "│   web: {}",
        "│",
        "├─ next",
        "│ lando info",
        "╰─ done",
      ].join("\n"),
    );

    const verdict = formatRailDocument(
      uiVerdict({
        title: "Stopped demo",
        tone: "ok",
        rows: [{ label: "web", tone: "ok", value: "stopped" }],
        footer: "1 service stopped",
      }),
      { columns: 80 },
    );
    expect(stripAnsi(verdict)).toBe(
      ["╭─ Stopped demo", "│ ✓ web  stopped", "╰─ 1 service stopped"].join("\n"),
    );
  });

  test("suppresses all chromatic SGR when color is false while preserving layout and glyphs", () => {
    const doc = uiDocument({
      title: "Status",
      tone: "error",
      blocks: [
        uiRows([
          {
            label: "db",
            tone: "error",
            value: "failed",
            remedy: "Run `lando logs`.",
          },
        ]),
      ],
      nextSteps: ["lando logs"],
      footer: "1 failed",
    });

    const mono = formatRailDocument(doc, { color: false, columns: 80 });
    expect(chromaticSGR.test(mono)).toBe(false);
    expect(stripAnsi(mono)).toContain("╭─ Status");
    expect(stripAnsi(mono)).toContain("│ ✗ db  failed");
    expect(stripAnsi(mono)).toContain("│   ↳ Run `lando logs`.");
  });

  test("redacts before paint and escapes control characters", () => {
    const doc = uiDocument({
      title: "Secret check",
      blocks: [uiKv([{ label: "token", value: "tok=32;95m-secret\u001b[31m" }])],
    });
    const out = formatRailDocument(doc, {
      columns: 80,
      redact: (text) => text.replaceAll("tok=32;95m-secret", "[redacted]"),
    });
    expect(stripAnsi(out)).toContain("[redacted]\\u001b[31m");
    expect(stripAnsi(out)).not.toContain("tok=32");
  });

  test("handles wide CJK characters without overflowing width", () => {
    const doc = uiDocument({
      title: "你好世界",
      blocks: [
        uiTable(
          ["NAME", "STATUS"],
          [
            ["你好世界-service", { text: "running", tone: "ok", glyph: true }],
            ["데이터베이스", { text: "starting", tone: "warn", glyph: true }],
          ],
        ),
      ],
    });
    const out = formatRailDocument(doc, { columns: 40 });
    for (const line of stripAnsi(out).split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(40);
    }
  });

  test("normalizes mixed-case table headers to uppercase in rail output", () => {
    const doc = uiDocument({
      title: "Tunnels",
      blocks: [uiTable(["Session", "Provider", "Status"], [["s1", "ngrok", "ready"]])],
    });
    const out = stripAnsi(formatRailDocument(doc, { columns: 80 }));
    expect(out).toContain("│ SESSION  PROVIDER  STATUS");
    expect(out).toContain("│ s1       ngrok     ready");
  });

  test("renders diff and callout blocks with semantic glyphs and respects narrow widths", () => {
    const doc = uiDocument({
      title: "Config migration preview",
      tone: "warn",
      blocks: [
        uiCallout("Dry run — no files were written.", {
          tone: "warn",
          title: "Preview",
          remedy: "Rerun without `--dry-run` to apply.",
        }),
        uiDiff([
          { kind: "add", path: "telemetry.enabled", after: "false" },
          { kind: "change", path: "proxy.domain", before: "lndo.site", after: "dev.local" },
          { kind: "remove", path: "legacy.mode", before: "v3" },
          { kind: "unchanged", path: "provider", detail: "unchanged" },
        ]),
      ],
      footer: "3 changes",
    });

    const wide = formatRailDocument(doc, { columns: 80 });
    expect(wide).toContain(`${GREEN}+ telemetry.enabled`);
    expect(wide).toContain(`${AMBER}~ proxy.domain`);
    expect(wide).toContain(`${RED}- legacy.mode`);
    expect(wide).toContain(`${CYAN}\`--dry-run\``);
    expect(stripAnsi(wide)).toBe(
      [
        "╭─ Config migration preview",
        "│ ! Preview  Dry run — no files were written.",
        "│   ↳ Rerun without `--dry-run` to apply.",
        "│",
        "│ + telemetry.enabled  false",
        "│ ~ proxy.domain  lndo.site → dev.local",
        "│ - legacy.mode  v3",
        "│ · provider",
        "│   unchanged",
        "╰─ 3 changes",
      ].join("\n"),
    );

    const narrow = formatRailDocument(doc, { columns: 40 });
    for (const line of stripAnsi(narrow).split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(40);
    }

    const mono = formatRailDocument(doc, { columns: 80, color: false });
    expect(chromaticSGR.test(mono)).toBe(false);
    expect(stripAnsi(mono)).toContain("│ + telemetry.enabled  false");
  });

  test("renders compact variant without rail chrome while preserving width, redaction, and monochrome", () => {
    const oneLine = formatRailDocument(
      uiVerdict({
        title: "Tunnel stopped",
        tone: "ok",
        variant: "compact",
        subtitle: "sess-1",
      }),
      { columns: 80 },
    );
    expect(oneLine).not.toContain("╭─");
    expect(oneLine).not.toContain("╰─");
    expect(stripAnsi(oneLine)).toBe("✓ Tunnel stopped  sess-1");

    const withDetails = formatRailDocument(
      uiVerdict({
        title: "Config updated",
        tone: "ok",
        variant: "compact",
        diff: [{ kind: "change", path: "telemetry.enabled", after: "false (boolean)" }],
        kv: [{ label: "File", value: "/home/user/.config/lando/config.yml" }],
        nextSteps: ["lando config"],
      }),
      { columns: 40 },
    );
    expect(withDetails).not.toContain("╭─");
    for (const line of stripAnsi(withDetails).split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(40);
    }
    expect(stripAnsi(withDetails)).toContain("✓ Config updated");
    expect(stripAnsi(withDetails)).toContain("  ~ telemetry.enabled");
    expect(stripAnsi(withDetails)).toContain("  ↳ lando config");

    const mono = formatRailDocument(
      uiVerdict({ title: "Tunnel stopped", tone: "ok", variant: "compact", subtitle: "sess-1" }),
      { columns: 80, color: false },
    );
    expect(chromaticSGR.test(mono)).toBe(false);
    expect(stripAnsi(mono)).toBe("✓ Tunnel stopped  sess-1");
  });
});

describe("formatPlainDocument", () => {
  test("renders clean undecorated plain text with zero ANSI or rail glyphs", () => {
    const doc = uiDocument({
      title: "Apps",
      blocks: [
        uiTable(
          ["APP", "STATUS"],
          [
            ["alpha", { text: "running", tone: "ok", glyph: true }],
            ["beta", { text: "stopped", tone: "skipped", glyph: true }],
          ],
        ),
      ],
      nextCommands: ["info"],
      footer: "2 apps",
    });

    const plain = formatPlainDocument(doc);
    expect(plain).not.toContain(ESC);
    expect(plain).not.toMatch(/[╭╮╰╯├┤│─]/u);
    expect(plain).toBe(
      [
        "Apps",
        "",
        "APP    STATUS",
        "alpha  running",
        "beta   stopped",
        "",
        "Next:",
        "  lando info",
        "",
        "2 apps",
      ].join("\n"),
    );
  });

  test("renders diff and callout blocks cleanly in plain mode", () => {
    const doc = uiDocument({
      title: "Preview",
      variant: "compact",
      blocks: [
        uiCallout("No changes were written.", { tone: "warn", title: "Dry run", remedy: "Pass --yes." }),
        uiDiff([
          { kind: "add", path: "a", after: "1" },
          { kind: "change", path: "b", before: "2", after: "3" },
          { kind: "remove", path: "c", before: "4" },
          { kind: "unchanged", path: "d", detail: "same" },
        ]),
      ],
    });
    const plain = formatPlainDocument(doc);
    expect(plain).not.toContain(ESC);
    expect(plain).toBe(
      [
        "Preview",
        "",
        "Dry run: No changes were written.",
        "  Pass --yes.",
        "",
        "+ a = 1",
        "~ b: 2 -> 3",
        "- c (was 4)",
        "  d",
        "  same",
      ].join("\n"),
    );
  });

  test("preserves compact verdict footer on narrow widths when it does not fit inline", () => {
    const out = stripAnsi(
      formatRailDocument(
        uiDocument({
          title: "Stopped my-long-application-name",
          tone: "info",
          variant: "compact",
          footer: "0 services stopped",
        }),
        { color: false, columns: 30 },
      ),
    );
    const lines = out.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines[0]).toContain("Stopped my-long-application");
    expect(out).toContain("0 services stopped");
  });

  test("flattens table header line breaks and preserves extra cells beyond declared columns", () => {
    const doc = uiDocument({
      title: "Edge\ncase",
      blocks: [uiTable(["a\nb", "c"], [["x", "y", "EXTRA"]]), uiTable([], [["only-a", "only-b"]])],
    });
    const rail = stripAnsi(formatRailDocument(doc, { color: false, columns: 80 }));
    expect(rail).toContain("╭─ Edge case");
    expect(rail).toContain("│ A B");
    expect(rail).toContain("EXTRA");
    expect(rail).toContain("only-a");
    expect(rail).toContain("only-b");
    for (const line of rail.split("\n").slice(1)) {
      expect(line.startsWith("│") || line.startsWith("╰")).toBe(true);
    }

    const plain = formatPlainDocument(doc);
    expect(plain).toContain("a b");
    expect(plain).toContain("EXTRA");
    expect(plain).toContain("only-a");
    expect(plain).toContain("only-b");
  });

  test("escapes bare carriage returns in plain documents while normalizing CRLF", () => {
    const doc = uiDocument({
      title: "Status",
      blocks: [uiRows([{ label: "web", value: "ok\rFAKE-OK" }]), uiCode("first\r\nsecond")],
    });
    const plain = formatPlainDocument(doc);
    expect(plain).not.toContain("\r");
    expect(plain).toContain("web: ok\\u000dFAKE-OK");
    expect(plain).toContain("first\nsecond");
  });
});
