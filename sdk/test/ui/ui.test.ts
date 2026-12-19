import { describe, expect, test } from "bun:test";
import {
  UiDocument,
  expandUiNextCommands,
  formatPlainUiDocument,
  redactUiDocument,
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
  worstUiTone,
} from "@lando/sdk/ui";
import { Schema } from "effect";

describe("@lando/sdk/ui", () => {
  test("validates declarative documents across all block kinds", () => {
    const doc = uiDocument({
      title: "App status",
      tone: "ok",
      subtitle: "demo · running",
      blocks: [
        uiTable(
          ["NAME", { label: "PORT", align: "right" }],
          [["web", { text: "8080", tone: "ok", glyph: true, codeSpans: true }]],
          { empty: "none" },
        ),
        uiKv([{ label: "root", value: "/tmp/demo", href: "file:///tmp/demo", codeSpans: true }]),
        uiList(["note one", { text: "note `two`", tone: "warn", codeSpans: true }], { style: "bullet" }),
        uiText("Run `lando info` for details.", { dim: true, codeSpans: true }),
        uiCode("name: demo\nservices: {}", { language: "yaml" }),
        uiDiff([
          { kind: "add", path: "telemetry.enabled", after: "false" },
          { kind: "change", path: "proxy.domain", before: "lndo.site", after: "dev.local" },
          { kind: "remove", path: "legacy.flag", before: "true" },
          { kind: "unchanged", path: "provider", detail: "kept" },
        ]),
        uiCallout("Dry run — no files were written.", {
          tone: "warn",
          title: "Preview",
          remedy: "Rerun without `--dry-run`.",
        }),
      ],
      sections: [
        uiSection("services", [
          uiRows([
            {
              label: "web",
              tone: "ok",
              value: "running",
              fields: [{ label: "url", value: "https://demo.lndo.site" }],
              fieldLayout: "aligned",
              detail: "healthy",
              remedy: "Run `lando logs`",
              href: "https://demo.lndo.site",
            },
          ]),
        ]),
      ],
      nextCommands: ["info", "logs"],
      nextSteps: ["lando check"],
      footer: "1 service",
    });

    expect(Schema.is(UiDocument)(doc)).toBe(true);
    const encoded = Schema.encodeSync(UiDocument)(doc);
    expect(Schema.decodeUnknownSync(UiDocument)(encoded)).toEqual(doc);
    const expanded = expandUiNextCommands(doc);
    expect(expanded.nextSteps).toEqual(["lando check", "lando info", "lando logs"]);
    expect(expanded.nextCommands).toBeUndefined();
  });

  test("redacts every string field across all block kinds while retaining tones and built-in commands", () => {
    const mask = (text: string) => text.replaceAll("SECRET", "[redacted]");
    const doc = uiDocument({
      title: "SECRET title",
      tone: "warn",
      subtitle: "sub SECRET",
      blocks: [
        uiRows([
          {
            label: "row SECRET",
            tone: "error",
            value: "val SECRET",
            detail: "detail SECRET",
            remedy: "fix SECRET",
            href: "https://example.com/SECRET",
            fields: [{ label: "k SECRET", value: "v SECRET", href: "https://example.com/f/SECRET" }],
          },
        ]),
        uiTable(
          ["COL SECRET"],
          [
            [
              "cell SECRET",
              { text: "obj SECRET", tone: "ok", href: "https://example.com/t/SECRET", codeSpans: true },
            ],
          ],
          { empty: "empty SECRET" },
        ),
        uiKv([
          {
            label: "kv SECRET",
            value: "kvv SECRET",
            detail: "kvd SECRET",
            remedy: "kvr SECRET",
            codeSpans: true,
          },
        ]),
        uiList([
          "list SECRET",
          { text: "objl SECRET", detail: "ld SECRET", remedy: "lr SECRET", codeSpans: true },
        ]),
        uiText("text SECRET", { dim: true }),
        uiCode("code SECRET", { language: "yaml-SECRET" }),
        uiDiff(
          [
            {
              kind: "change",
              path: "path SECRET",
              before: "before SECRET",
              after: "after SECRET",
              detail: "detail SECRET",
            },
          ],
          { empty: "empty diff SECRET" },
        ),
        uiCallout("callout body SECRET", {
          tone: "warn",
          title: "callout title SECRET",
          remedy: "callout remedy SECRET",
        }),
      ],
      sections: [uiSection("sec SECRET", [uiText("in-sec SECRET")])],
      nextSteps: ["step SECRET"],
      nextCommands: ["info"],
      footer: "foot SECRET",
    });

    const redacted = redactUiDocument(doc, mask);
    expect(JSON.stringify(redacted)).not.toContain("SECRET");
    expect(redacted.tone).toBe("warn");
    expect(redacted.nextCommands).toEqual(["info"]);
    const tableBlock = redacted.blocks?.[1];
    const kvBlock = redacted.blocks?.[2];
    const listBlock = redacted.blocks?.[3];
    expect(
      tableBlock?._tag === "table" &&
        typeof tableBlock.rows[0]?.[1] === "object" &&
        tableBlock.rows[0][1].codeSpans,
    ).toBe(true);
    expect(kvBlock?._tag === "kv" && kvBlock.items[0]?.codeSpans).toBe(true);
    expect(
      listBlock?._tag === "list" && typeof listBlock.items[1] === "object" && listBlock.items[1].codeSpans,
    ).toBe(true);
  });

  test("uiVerdict supports compact variant, diff, callout, and plain formatting", () => {
    const verdict = uiVerdict({
      title: "Config preview",
      tone: "info",
      variant: "compact",
      callout: uiCallout("Dry run — no changes were written.", { tone: "warn", title: "Preview" }),
      rows: [{ label: "web", tone: "ok", value: "stopped" }],
      diff: [{ kind: "change", path: "provider", before: "docker", after: "lando" }],
      kv: [{ label: "app", value: "demo" }],
      notes: ["All services stopped."],
      footer: "1 change",
    });
    expect(Schema.is(UiDocument)(verdict)).toBe(true);
    expect(verdict.variant).toBe("compact");
    expect(verdict.blocks?.map((block) => block._tag)).toEqual(["callout", "rows", "diff", "kv", "list"]);

    const plain = formatPlainUiDocument(verdict);
    expect(plain).toContain("Preview: Dry run — no changes were written.");
    expect(plain).toContain("~ provider: docker -> lando");

    expect(worstUiTone(["ok", "info"])).toBe("ok");
    expect(worstUiTone(["ok", "skipped"])).toBe("warn");
    expect(worstUiTone(["ok", "warn", "error"])).toBe("error");
    expect(worstUiTone([])).toBe("info");
  });
});
