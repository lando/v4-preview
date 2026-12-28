import { describe, expect, test } from "bun:test";

import {
  dimText,
  displayWidth,
  fieldLabelWidth,
  hyperlink,
  linkKnownHttpUrls,
  paintRail,
  resolveSummaryWidth,
  stripAnsi,
  toneGlyph,
  truncateToWidth,
  wrapFieldToWidth,
  wrapIndentedToWidth,
  wrapToWidth,
} from "@lando/renderer/console-layout";
import { terminalPalette } from "@lando/renderer/palette";

const palette = terminalPalette(true);

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ST = `${ESC}\\`;

describe("displayWidth", () => {
  test("counts ASCII as one column each", () => {
    expect(displayWidth("hello")).toBe(5);
  });

  test("counts CJK/wide characters as two columns each", () => {
    expect(displayWidth("你好")).toBe(4);
    expect(displayWidth("こんにちは")).toBe(10);
    expect(displayWidth("한글")).toBe(4);
    // Fullwidth digits
    expect(displayWidth("１２３")).toBe(6);
  });

  test("counts emoji presentation characters as two columns", () => {
    expect(displayWidth("✅")).toBe(2);
    expect(displayWidth("❌")).toBe(2);
    expect(displayWidth("✅ ready")).toBe(8);
  });

  test("counts a text-presentation symbol plus VS16 as one two-column glyph", () => {
    // U+26A0 WARNING SIGN + U+FE0F VARIATION SELECTOR-16
    expect(displayWidth("\u26a0\ufe0f")).toBe(2);
  });

  test("counts text-presentation check marks as one column", () => {
    expect(displayWidth("✔")).toBe(1);
    expect(displayWidth("✓")).toBe(1);
  });

  test("counts a multi-code-point emoji cluster as one two-column glyph", () => {
    expect(displayWidth("🇺🇸")).toBe(2); // regional indicator pair
    expect(displayWidth("👍🏽")).toBe(2); // skin-tone modifier
    expect(displayWidth("👨‍👩‍👧")).toBe(2); // ZWJ family sequence
  });

  test("counts CJK ideographs as two columns each", () => {
    expect(displayWidth("中文")).toBe(4);
  });

  test("ignores ANSI escape sequences", () => {
    expect(displayWidth(`${ESC}[32mok${ESC}[0m`)).toBe(2);
    expect(displayWidth(`${ESC}[32m中文${ESC}[0m`)).toBe(4);
  });

  test("treats combining marks and variation selectors as zero width", () => {
    // base 'e' + combining acute accent
    expect(displayWidth("e\u0301")).toBe(1);
  });
});

describe("truncateToWidth", () => {
  test("returns text unchanged when it fits", () => {
    expect(truncateToWidth("short", 10)).toBe("short");
  });

  test("truncates ASCII with an ellipsis within the budget", () => {
    const out = truncateToWidth("abcdefghij", 5);
    expect(displayWidth(out)).toBeLessThanOrEqual(5);
    expect(out.endsWith("…")).toBe(true);
  });

  test("does not split a wide char across the budget boundary", () => {
    const out = truncateToWidth("你好世界", 5);
    // 5 columns: two wide chars = 4 cols + ellipsis = 5 cols
    expect(displayWidth(out)).toBeLessThanOrEqual(5);
    expect(out.endsWith("…")).toBe(true);
  });

  test("never splits a flag or ZWJ sequence when the cut lands inside the cluster", () => {
    // Given clusters of several code points; when only part of one fits the budget,
    // then the whole cluster is dropped rather than cut into stray code points.
    expect(truncateToWidth("🇺🇸🇫🇷", 3)).toBe("🇺🇸…");
    expect(truncateToWidth("ab👨‍👩‍👧cd", 5)).toBe("ab👨‍👩‍👧…");
    expect(truncateToWidth("ab👨‍👩‍👧cd", 4)).toBe("ab…");
    expect(truncateToWidth("ab👍🏽cd", 5)).toBe("ab👍🏽…");
    expect(truncateToWidth("e\u0301e\u0301e\u0301", 2)).toBe("e\u0301…");
  });
});

test("truncateToWidth reads line breaks on single-line surfaces as spaces", () => {
  expect(truncateToWidth("APP\nINFO", 20)).toBe("APP INFO");
  expect(truncateToWidth("one\r\ntwo three", 8)).toBe("one two…");
});

describe("wrapToWidth", () => {
  test("keeps a short line as one row", () => {
    expect(wrapToWidth("one two", 40)).toEqual(["one two"]);
  });

  test("wraps long content on word boundaries within width", () => {
    const rows = wrapToWidth("alpha beta gamma delta epsilon", 12);
    for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(12);
    expect(rows.join(" ")).toBe("alpha beta gamma delta epsilon");
  });

  test("hard-breaks a single token longer than the width", () => {
    const rows = wrapToWidth("/very/long/unbreakable/path/segment", 10);
    for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(10);
  });

  test("starts a new row at every embedded line break and drops blank rows", () => {
    expect(wrapToWidth("one\ntwo", 40)).toEqual(["one", "two"]);
    expect(wrapToWidth("a\r\nb\rc", 40)).toEqual(["a", "b", "c"]);
    expect(wrapToWidth("a\n\n  \nb", 40)).toEqual(["a", "b"]);
    expect(wrapToWidth("\n", 40)).toEqual([""]);
    expect(wrapToWidth("alpha beta\ngamma", 6)).toEqual(["alpha", "beta", "gamma"]);
  });

  test("hard-breaks between grapheme clusters, never inside a flag or ZWJ sequence", () => {
    const family = "👨‍👩‍👧";
    const rows = wrapToWidth(`${family}🇺🇸👍🏽${family}🇫🇷`, 3);
    expect(rows).toEqual([family, "🇺🇸", "👍🏽", family, "🇫🇷"]);
    for (const row of rows) expect(displayWidth(row)).toBe(2);
    expect(wrapToWidth("x🇺🇸y", 2)).toEqual(["x", "🇺🇸", "y"]);
  });
});

test("wrapFieldToWidth moves a fitting path or URL below its separator", () => {
  const path = "/home/u/.local/share/lando/providers/provider-lando";
  const url = "http://appserver.myapp.internal:8080";
  expect(wrapFieldToWidth("target", path, 6, 54)).toEqual(["target :", path]);
  expect(wrapFieldToWidth("internal", url, 8, 44)).toEqual(["internal :", url]);
  expect(displayWidth(path)).toBeLessThanOrEqual(54);
  expect(displayWidth(url)).toBeLessThanOrEqual(44);
});

test("wrapFieldToWidth preserves spaces in a wrapped Windows path", () => {
  const value = "C:\\Program Files\\Lando\\logs\\my app server.log";
  const lines = wrapFieldToWidth("logFile", value, 7, 18);
  const prefixWidth = lines[0]?.indexOf(" : ") ?? -1;
  expect(prefixWidth).toBe(7);
  const valueStart = prefixWidth + 3;
  const reconstructed = [
    lines[0]?.slice(valueStart) ?? "",
    ...lines.slice(1).map((line) => line.slice(valueStart)),
  ].join("");
  expect(reconstructed).toBe(value);
  expect(lines.length).toBeGreaterThan(1);
  expect(lines.every((line) => displayWidth(line) <= 18)).toBe(true);
});

test("wrapFieldToWidth prefers spaces for log details and endpoint lists at 80 columns", () => {
  const logDetails = "probe: GET http://127.0.0.1:8000/health returned 302; strategy: redirect after startup";
  const endpoints = "http://127.0.0.1:49152/windows-cms http://127.0.0.1:49153/windows-cms";
  for (const value of [logDetails, endpoints]) {
    const lines = wrapFieldToWidth("logDetails", value, 12, 74);
    const valueStart = 15;
    const chunks = [
      lines[0]?.slice(valueStart) ?? "",
      ...lines.slice(1).map((line) => line.slice(valueStart)),
    ];
    expect(chunks.join("")).toBe(value);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.slice(0, -1).every((chunk) => chunk.endsWith(" "))).toBe(true);
    expect(lines.every((line) => displayWidth(line) <= 74)).toBe(true);
  }
});

test("wrapFieldToWidth stacks a label wider than the label column over its full-width value", () => {
  // Given an 18-column field whose shared label column is 4 wide, when a label is wider than
  // that column, then it stays whole on its own `label :` line and the value wraps beneath it.
  expect(
    wrapFieldToWidth("rootPassword", "C:\\Program Files\\Lando\\logs\\my app server.log", 4, 18),
  ).toEqual(["rootPassword :", "C:\\Program ", "Files\\Lando\\logs\\m", "y app server.log"]);
  expect(wrapFieldToWidth("detail", "line one\nline two", 0, 12)).toEqual([
    "detail :",
    "line one",
    "line two",
  ]);
});

test("wrapFieldToWidth splits a stacked label only when it cannot fit beside its separator", () => {
  expect(wrapFieldToWidth("very-long-diagnostic-field-name", "y", 4, 18)).toEqual([
    "very-long-diagno",
    "stic-field-name :",
    "y",
  ]);
  expect(wrapFieldToWidth("sixteen-columns!", "y", 4, 18)).toEqual(["sixteen-columns! :", "y"]);
});

test("fieldLabelWidth keeps eight value columns and leaves wider labels to stack", () => {
  expect(fieldLabelWidth(["host", "rootPassword"], 74)).toBe(12);
  // 18 columns leave a 7-column cap: rootPassword stacks, host still aligns.
  expect(fieldLabelWidth(["host", "rootPassword"], 18)).toBe(4);
  expect(fieldLabelWidth(["host"], 8)).toBe(0);
  expect(fieldLabelWidth([], 40)).toBe(0);
});

test("resolveSummaryWidth reads unknown column counts as the default width", () => {
  expect(resolveSummaryWidth(120)).toBe(120);
  expect(resolveSummaryWidth(7)).toBe(10);
  for (const columns of [undefined, 0, -20, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(resolveSummaryWidth(columns)).toBe(80);
  }
});

describe("toneGlyph", () => {
  test("produces a single-cell glyph per tone", () => {
    expect(toneGlyph("ok")).toBe("✓");
    expect(toneGlyph("warn")).toBe("!");
    expect(toneGlyph("error")).toBe("✗");
    expect(toneGlyph("info")).toBe("·");
    expect(toneGlyph("pending")).toBe("◌");
    expect(toneGlyph("skipped")).toBe("–");
    for (const tone of ["ok", "warn", "error", "info", "pending", "skipped"] as const) {
      expect(displayWidth(toneGlyph(tone))).toBe(1);
    }
  });
});

describe("stripAnsi OSC 8", () => {
  test("removes OSC 8 sequences terminated by ST and preserves visible text", () => {
    // Given a hyperlink wrapped with OSC 8 ST terminators.
    const linked = `${ESC}]8;;https://example.com${ST}visible${ESC}]8;;${ST}`;

    // When ANSI is stripped, then only the visible label remains and width matches it.
    expect(stripAnsi(linked)).toBe("visible");
    expect(displayWidth(linked)).toBe(displayWidth("visible"));
  });

  test("removes OSC 8 sequences terminated by BEL and preserves visible text", () => {
    // Given a hyperlink wrapped with OSC 8 BEL terminators.
    const linked = `${ESC}]8;;https://example.com${BEL}visible${ESC}]8;;${BEL}`;

    // When ANSI is stripped, then only the visible label remains and width matches it.
    expect(stripAnsi(linked)).toBe("visible");
    expect(displayWidth(linked)).toBe(displayWidth("visible"));
  });

  test("still strips CSI/SGR around OSC 8", () => {
    // Given dim SGR wrapping an OSC 8 ST hyperlink.
    const mixed = `${ESC}[2m${ESC}]8;;https://example.com${ST}visible${ESC}]8;;${ST}${ESC}[22m`;

    // When ANSI is stripped, then CSI and OSC are both gone.
    expect(stripAnsi(mixed)).toBe("visible");
    expect(displayWidth(mixed)).toBe(7);
  });
});

describe("hyperlink", () => {
  test("wraps a safe https target in OSC 8 with ST terminators", () => {
    // Given visible text and a safe https href.
    // When hyperlink is applied, then OSC 8 ST wraps the visible text.
    expect(hyperlink("docs", "https://example.com/docs")).toBe(
      `${ESC}]8;;https://example.com/docs${ST}docs${ESC}]8;;${ST}`,
    );
  });

  test("wraps a safe http target in OSC 8 with ST terminators", () => {
    expect(hyperlink("local", "http://localhost:3000")).toBe(
      `${ESC}]8;;http://localhost:3000${ST}local${ESC}]8;;${ST}`,
    );
  });

  test("returns visible text unchanged for an empty target", () => {
    expect(hyperlink("docs", "")).toBe("docs");
  });

  test("wraps a safe file target in OSC 8 with ST terminators", () => {
    expect(hyperlink("/tmp/app", "file:///tmp/app")).toBe(
      `${ESC}]8;;file:///tmp/app${ST}/tmp/app${ESC}]8;;${ST}`,
    );
  });

  test("returns visible text unchanged for a non-http non-file target", () => {
    expect(hyperlink("db", "tcp://localhost:5432")).toBe("db");
    expect(hyperlink("ide", "vscode://file/tmp/x")).toBe("ide");
    expect(hyperlink("script", "javascript:alert(1)")).toBe("script");
    expect(hyperlink("payload", "data:text/plain,hi")).toBe("payload");
    expect(hyperlink("rel", "/tmp/app")).toBe("rel");
    expect(hyperlink("rel", "./readme")).toBe("rel");
  });

  test("keeps an SGR-styled label linked as the summary painters hand it over", () => {
    const dimmed = dimText("https://example.com/docs");
    expect(hyperlink(dimmed, "https://example.com/docs")).toBe(
      `${ESC}]8;;https://example.com/docs${ST}${dimmed}${ESC}]8;;${ST}`,
    );
  });

  test("returns visible text unchanged when the target contains C0, DEL, or ESC", () => {
    expect(hyperlink("x", `https://example.com/${ESC}[31m`)).toBe("x");
    expect(hyperlink("x", `https://example.com/${BEL}`)).toBe("x");
    expect(hyperlink("x", "https://example.com/\u0000")).toBe("x");
    expect(hyperlink("x", "https://example.com/\u007f")).toBe("x");
    expect(hyperlink("x", `file:///tmp/${ESC}x`)).toBe("x");
  });
});

describe("linkKnownHttpUrls", () => {
  test("wraps each intact http(s) URL and leaves other text alone", () => {
    const text = "web\thttps://app.lndo.site, http://localhost:3000, tcp://localhost:5432";
    expect(
      linkKnownHttpUrls(text, ["https://app.lndo.site", "http://localhost:3000", "tcp://localhost:5432"]),
    ).toBe(
      `web\t${hyperlink("https://app.lndo.site", "https://app.lndo.site")}, ${hyperlink("http://localhost:3000", "http://localhost:3000")}, tcp://localhost:5432`,
    );
  });

  test("leaves a URL plain when wrapping split the label", () => {
    expect(linkKnownHttpUrls("https://example.com/very", ["https://example.com/very/long"])).toBe(
      "https://example.com/very",
    );
  });

  test("links a prefix pair as whole tokens with one OSC each", () => {
    const shortUrl = "http://localhost:80";
    const longUrl = "http://localhost:8080";
    const line = `${shortUrl}, ${longUrl}`;
    const out = linkKnownHttpUrls(line, [shortUrl, longUrl]);
    const hrefs = [...out.matchAll(new RegExp(`${ESC}\\]8;;(.*?)(?:${ESC}\\\\|\\x07)`, "g"))]
      .map((match) => match[1] ?? "")
      .filter((href) => href.length > 0);
    expect(hrefs).toEqual([shortUrl, longUrl]);
    expect(out).toContain(hyperlink(shortUrl, shortUrl));
    expect(out).toContain(hyperlink(longUrl, longUrl));
    expect(out).not.toContain(`${ESC}]8;;${shortUrl}${ST}${ESC}]8;`);
    expect(stripAnsi(out)).toBe(line);
  });

  test("does not rewrite a URL already wrapped in OSC 8", () => {
    const longUrl = "http://localhost:8080";
    const shortUrl = "http://localhost:80";
    const already = hyperlink(longUrl, longUrl);
    expect(linkKnownHttpUrls(`${already}, ${shortUrl}`, [shortUrl, longUrl])).toBe(
      `${already}, ${hyperlink(shortUrl, shortUrl)}`,
    );
  });

  test("leaves a wrapped head of a longer endpoint plain even when it equals a shorter one", () => {
    const shortUrl = "http://localhost:80";
    const longUrl = "http://localhost:8080";
    const wrapped = `${shortUrl}\n80`;
    expect(linkKnownHttpUrls(wrapped, [shortUrl, longUrl])).toBe(wrapped);
    expect(linkKnownHttpUrls(`${shortUrl}, ${longUrl}`, [shortUrl, longUrl])).toBe(
      `${hyperlink(shortUrl, shortUrl)}, ${hyperlink(longUrl, longUrl)}`,
    );
  });

  test("links a shorter endpoint on its own line when a longer prefix sibling is also known", () => {
    const shortUrl = "http://localhost:80";
    const longUrl = "http://localhost:8080";
    const line = `${shortUrl}\n${longUrl}`;
    const out = linkKnownHttpUrls(line, [shortUrl, longUrl]);
    expect(out).toBe(`${hyperlink(shortUrl, shortUrl)}\n${hyperlink(longUrl, longUrl)}`);
    expect(stripAnsi(out)).toBe(line);
  });

  test("leaves a multi-break wrapped head plain when the first line equals a shorter endpoint", () => {
    const shortUrl = "http://localhost:80";
    const longUrl = "http://localhost:8080/very/long/extra/path";
    const label = "endpoints";
    const width = shortUrl.length + label.length + 3;
    const lines = wrapFieldToWidth(label, longUrl, label.length, width);
    expect(lines[0]?.endsWith(shortUrl)).toBe(true);
    expect(lines.length).toBeGreaterThan(2);
    const text = lines.join("\n");
    const suffix = longUrl.slice(shortUrl.length);
    const afterHead = text.indexOf(shortUrl) + shortUrl.length;
    let rest = afterHead;
    while (rest < text.length && text.charCodeAt(rest) <= 0x20) rest += 1;
    expect(text.slice(rest).startsWith(suffix)).toBe(false);
    expect(text.slice(rest)).toContain("\n");
    const out = linkKnownHttpUrls(text, [shortUrl, longUrl]);
    expect(out).toBe(text);
    expect(out).not.toContain(`${ESC}]8;`);
  });

  test("leaves a rail-framed multi-break wrapped head plain when the first line equals a shorter endpoint", () => {
    const shortUrl = "http://localhost:80";
    const longUrl = "http://localhost:8080/very/long/extra/path";
    const label = "endpoints";
    const width = 37;
    const innerWidth = width - 4;
    const lines = wrapFieldToWidth(label, longUrl, label.length, innerWidth - 2);
    expect(lines[0]?.endsWith(shortUrl)).toBe(true);
    expect(lines.length).toBeGreaterThan(2);
    const framed = lines.map((segment) => `${paintRail("│", palette)}   ${dimText(segment)}`).join("\n");
    expect(stripAnsi(framed)).toContain(shortUrl);
    expect(stripAnsi(framed)).not.toContain(longUrl);
    const out = linkKnownHttpUrls(framed, [shortUrl, longUrl]);
    expect(out).toBe(framed);
    expect(out).not.toContain(`${ESC}]8;`);
  });

  test("links a shorter endpoint on its own rail-framed line when a longer prefix sibling is also known", () => {
    const shortUrl = "http://localhost:80";
    const longUrl = "http://localhost:8080";
    const other = "http://example.com/other";
    const framed = [shortUrl, other]
      .map((url) => `${paintRail("│", palette)}   ${dimText(`endpoints : ${url}`)}`)
      .join("\n");
    const out = linkKnownHttpUrls(framed, [shortUrl, longUrl, other]);
    expect(out).toContain(hyperlink(shortUrl, shortUrl));
    expect(out).toContain(hyperlink(other, other));
    expect(stripAnsi(out)).toBe(stripAnsi(framed));
  });

  test("copies a BEL-terminated OSC 8 span whole instead of re-linking its label", () => {
    const url = "http://localhost:8080";
    const already = `${ESC}]8;;${url}${BEL}${url}${ESC}]8;;${BEL}`;
    expect(linkKnownHttpUrls(`${already} ${url}`, [url])).toBe(`${already} ${hyperlink(url, url)}`);
  });

  test("links a URL immediately preceded by a CSI SGR reset after a dim field prefix", () => {
    const url = "http://localhost:3000";
    const styled = `${paintRail("│", palette)}   ${dimText("Host : ")}${url}`;
    expect(linkKnownHttpUrls(styled, [url])).toBe(
      `${paintRail("│", palette)}   ${dimText("Host : ")}${hyperlink(url, url)}`,
    );
  });
});

describe("wrapIndentedToWidth", () => {
  test("wraps an indented line inside longer text", () => {
    const rows = wrapToWidth(`Lando asks first:\n    ${"x".repeat(12)}   from here`, 18);
    expect(rows[0]).toBe("Lando asks first:");
    for (const row of rows.slice(1)) expect(row).toMatch(/^ {4}/u);
    expect(rows.some((row) => /^ {8}.*from/u.test(row))).toBe(true);
  });

  test("goes on deeper than the line it wraps, and keeps every character", () => {
    const line = `    ${"x".repeat(30)}  from here`;
    const [first = "", ...rest] = wrapIndentedToWidth(line, 24);
    expect(first).toBe(line.slice(0, 24));
    for (const row of rest) expect(row).toMatch(/^ {8}/u);
    expect(first + rest.map((row) => row.slice(8)).join("")).toBe(line);
    for (const row of [first, ...rest]) expect(displayWidth(row)).toBeLessThanOrEqual(24);
  });

  test("leaves a line that fits alone, and still makes progress in a terminal of a few columns", () => {
    expect(wrapIndentedToWidth("    short", 24)).toEqual(["    short"]);
    const rows = wrapIndentedToWidth(`      ${"y".repeat(20)}`, 6);
    expect(rows.join("").replaceAll(" ", "")).toBe("y".repeat(20));
    for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(6);
  });
});
