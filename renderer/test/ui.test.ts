import { describe, expect, test } from "bun:test";
import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import { formatPlainDocument, formatRailDocument } from "@lando/renderer/ui";
import {
  type UiTone,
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
        "├─ provider",
        "│ ! preferred-host-ports",
        "│   host: 127.0.0.1 · ports: 80,443",
        "│   ↳ Stop the process holding the port. Run `lando restart`.",
        "│",
        "│ ✗ host-proxy-transport  3×",
        "│",
        "├─ mcp",
        "│ ✓ mcp  pass",
        "│",
        "├─ Next",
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
        "├─ services",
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
        "├─ Next",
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

  test("keeps wrapped row and diff values dim with a two-space gap from their toned head", () => {
    const doc = uiDocument({
      title: "Findings",
      tone: "error",
      blocks: [
        uiRows([
          {
            label: "services.web.unknown_key",
            tone: "error",
            value: "[landofile.validation] Expected no excess property on this service definition",
          },
          {
            label: "resolve",
            tone: "skipped",
            value:
              "Resolve checks and final planning did not run because no effective Landofile was available.",
          },
        ]),
        uiDiff([
          {
            kind: "change",
            path: "services.appserver.url",
            before: "https://old-demo.lndo.site",
            after: "https://new-demo.lndo.site",
          },
        ]),
      ],
    });

    const out = formatRailDocument(doc, { columns: 80 });
    const lines = out.split("\n");
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(80);
    }
    const errFirst = lines.find((line) => line.includes("services.web.unknown_key"));
    const errCont = lines.find((line) => line.includes("on this service definition"));
    expect(errFirst).toContain(`${RED}✗ services.web.unknown_key${ESC}[0m${ESC}[2m  [landofile.validation]`);
    expect(errCont).toBeDefined();
    expect(errCont).not.toContain(RED);
    expect(errCont).toContain(`${ESC}[2m`);
    expect(stripAnsi(errCont ?? "")).toStartWith("│   ");

    const skipFirst = lines.find((line) => line.includes("– resolve"));
    expect(stripAnsi(skipFirst ?? "")).toContain("– resolve  Resolve checks");

    const diffFirst = lines.find((line) => line.includes("services.appserver.url"));
    const diffCont = lines.find((line) => line.includes("new-demo.lndo.site"));
    expect(diffFirst).toContain(
      `${AMBER}~ services.appserver.url${ESC}[0m${ESC}[2m  https://old-demo.lndo.site`,
    );
    expect(diffCont).not.toContain(AMBER);
    expect(diffCont).toContain(`${ESC}[2m`);
  });

  test("colors a panel title only when its tone is a verdict", () => {
    const header = (tone?: UiTone) =>
      formatRailDocument(uiDocument({ title: "Remotes", ...(tone === undefined ? {} : { tone }) }), {
        columns: 40,
      }).split("\n")[0];

    expect(header("info")).toBe(header());
    expect(header("info")).toBe(`${PINK}╭─${ESC}[0m ${ESC}[1mRemotes${ESC}[0m`);
    expect(header("ok")).toContain(GREEN);
    expect(header("warn")).toContain(AMBER);
    expect(header("error")).toContain(RED);
  });

  test("paints opt-in inline code spans across table cells, kv items, and list items", () => {
    const doc = uiDocument({
      title: "Schema",
      tone: "info",
      blocks: [
        uiTable(
          ["Key", "Takes"],
          [
            ["agentEnv", { text: "`true` or `false`", codeSpans: true }],
            [
              "tooling",
              {
                text: "a mapping of names to mappings, `false`, or text of at least 1 character",
                codeSpans: true,
              },
            ],
          ],
        ),
        uiKv([{ label: "Hint", value: "Pass `--format=yaml` to export raw YAML.", codeSpans: true }]),
        uiList([{ text: "Run `lando app:config:lint` to check syntax.", codeSpans: true }], {
          style: "bullet",
        }),
      ],
    });

    const wide = formatRailDocument(doc, { columns: 80 });
    expect(wide).toContain(`${CYAN}\`true\`${ESC}[39m or ${CYAN}\`false\`${ESC}[39m`);
    expect(wide).toContain(`${CYAN}\`--format=yaml\`${ESC}[39m`);
    expect(wide).toContain(`${CYAN}\`lando app:config:lint\`${ESC}[39m`);

    const narrow = formatRailDocument(doc, { columns: 36 });
    for (const line of narrow.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(36);
    }
    expect(narrow).toContain(`${CYAN}\`true\`${ESC}[39m`);

    const mono = formatRailDocument(doc, { columns: 80, color: false });
    expect(chromaticSGR.test(mono)).toBe(false);
    expect(stripAnsi(mono)).toContain("`true` or `false`");
  });

  test("preserves outer tone color after closing code spans and keeps wrapped stacked labels dim", () => {
    const doc = uiDocument({
      title: "Tone & codeSpans",
      tone: "info",
      blocks: [
        uiText("Before `cmd` after text", { tone: "warn", codeSpans: true }),
        uiList([{ text: "Check `lando info` right now", tone: "ok", codeSpans: true }], { style: "bullet" }),
        uiTable(
          ["Key", "Note"],
          [["cfg", { text: "Use `lando config` here", tone: "warn", codeSpans: true }]],
        ),
        uiKv([
          {
            label: "very long field label that wraps",
            value: "Run `lando info` soon",
            tone: "ok",
            codeSpans: true,
          },
        ]),
      ],
    });

    const wide = formatRailDocument(doc, { columns: 80 });
    // After closing backtick, foreground restores to amber/green rather than defaultFg.
    expect(wide).toContain(`${AMBER}Before ${CYAN}\`cmd\`${AMBER} after text${ESC}[0m`);
    expect(wide).toContain(`${GREEN}✓ Check ${CYAN}\`lando info\`${GREEN} right now${ESC}[0m`);
    expect(wide).toContain(`${AMBER}Use ${CYAN}\`lando config\`${AMBER} here${ESC}[0m`);
    expect(wide).toContain(`${GREEN}✓ Run ${CYAN}\`lando info\`${GREEN} soon${ESC}[0m`);

    // Multi-line wrapped stacked KV label stays dim across all label lines while value keeps green + cyan code span.
    const narrow = formatRailDocument(doc, { columns: 26 });
    const narrowLines = narrow.split("\n");
    for (const line of narrowLines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(26);
    }
    const labelLine1 = narrowLines.find((line) => stripAnsi(line).includes("very long field"));
    const labelLine2 = narrowLines.find((line) => stripAnsi(line).includes("wraps :"));
    expect(labelLine1).toContain(`${ESC}[2m`);
    expect(labelLine1).not.toContain(GREEN);
    expect(labelLine2).toContain(`${ESC}[2m`);
    expect(labelLine2).not.toContain(GREEN);
  });

  test("styles yaml and json code blocks with 16-color tokens while respecting width and monochrome", () => {
    const yaml = [
      "# app config",
      "name: demo-app",
      "services:",
      "  appserver:",
      "    type: php:8.3",
      "    cmd: |",
      "      echo literal: value",
      "events:",
      "  post-start:",
      '    - "hello: world"',
      "    - 'single: quoted'",
      "    - { inline: map }",
      "    - run: |",
      "        echo nested: literal",
      "      service: appserver",
      "    - - |2- # indent-before-chomp with comment",
      "        in_block: 1",
      "      - after_block: 2",
      "commands:",
      "  app:info: enabled",
      "proxy:",
      "  appserver:",
      "    - https://demo-app.lndo.site/very/long/path/segment/for/wrapping",
    ].join("\n");
    const json = '{\n  "name": "demo-app",\n  "port": 8080\n}';
    const doc = uiDocument({
      title: "App config",
      tone: "info",
      sections: [
        uiSection("YAML", [uiCode(yaml, { language: "yaml" })]),
        uiSection("JSON", [uiCode(json, { language: "json" })]),
      ],
    });

    const wide = formatRailDocument(doc, { columns: 80 });
    for (const line of wide.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(80);
    }
    expect(wide).toContain(`${ESC}[2m# app config`);
    expect(wide).toContain(`${CYAN}name${ESC}[39m${ESC}[2m:${ESC}[22m${ESC}[0m demo-app`);
    expect(wide).toContain(`${CYAN}type${ESC}[39m${ESC}[2m:${ESC}[22m${ESC}[0m php:8.3`);
    // Block scalar body stays unstyled literal content, while sibling keys/items after block scalars resume highlighting.
    expect(wide).not.toContain(`${CYAN}echo literal`);
    expect(wide).not.toContain(`${CYAN}echo nested`);
    expect(wide).not.toContain(`${CYAN}in_block`);
    expect(wide).toContain(`${CYAN}service${ESC}[39m${ESC}[2m:${ESC}[22m${ESC}[0m appserver`);
    expect(wide).toContain(`${CYAN}after_block${ESC}[39m${ESC}[2m:${ESC}[22m${ESC}[0m 2`);
    // Unquoted YAML keys containing non-separator colons still highlight.
    expect(wide).toContain(`${CYAN}app:info${ESC}[39m${ESC}[2m:${ESC}[22m${ESC}[0m enabled`);
    // Quoted scalars, flow mappings, and URLs in sequences are not misread as mapping keys.
    expect(wide).not.toContain(`${CYAN}"hello`);
    expect(wide).not.toContain(`${CYAN}'single`);
    expect(wide).not.toContain(`${CYAN}{ inline`);
    expect(wide).not.toContain(`${CYAN}https`);
    // JSON key highlighted in cyan.
    expect(wide).toContain(`${CYAN}"name"${ESC}[39m${ESC}[2m:${ESC}[22m${ESC}[0m "demo-app",`);
    // Non-wrapped YAML lines preserve exact visible text.
    expect(stripAnsi(wide)).toContain("│     type: php:8.3");
    expect(stripAnsi(wide)).toContain("│       echo literal: value");

    // Narrow 40-col wraps long YAML lines cleanly inside the rail.
    const narrow = formatRailDocument(doc, { columns: 40 });
    for (const line of narrow.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(40);
    }

    // Deeply indented lines and tab-indented lines never emit ghost blank rail lines or exceed width.
    const edgeDoc = uiDocument({
      title: "Edges",
      blocks: [
        uiRows([{ label: "ok", tone: "ok", value: "   \n   " }]),
        uiCode("            deep_key: value\nkey:\tval\twith\ttabs\tand\tmore\ttext", { language: "yaml" }),
      ],
    });
    const tight = formatRailDocument(edgeDoc, { columns: 20 });
    const tightVisible = stripAnsi(tight).split("\n");
    for (const line of tightVisible) {
      expect(displayWidth(line)).toBeLessThanOrEqual(20);
      expect(line).not.toContain("\t");
    }
    // No spurious blank rail line between the row/block separator and `deep_key`.
    expect(tightVisible.filter((line) => line === "│")).toHaveLength(1);
    expect(tightVisible.some((line) => /^│\s+$/u.test(line))).toBe(false);

    // Monochrome emits no chromatic SGR.
    const mono = formatRailDocument(doc, { columns: 80, color: false });
    expect(chromaticSGR.test(mono)).toBe(false);
    expect(stripAnsi(mono)).toContain("│ name: demo-app");

    // Untyped verbatim code blocks stay unwrapped so copyable paths survive verbatim.
    const longPath = `/tmp/${"segment-".repeat(12)}file.yml`;
    const verbatim = stripAnsi(
      formatRailDocument(uiDocument({ title: "Path", blocks: [uiCode(longPath)] }), { columns: 40 }),
    );
    expect(verbatim.split("\n")).toContain(`│ ${longPath}`);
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
