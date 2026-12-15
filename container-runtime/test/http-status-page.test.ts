import { expect, test } from "bun:test";
import { renderAppStatusPage, renderStarterWelcome } from "../src/http-status-page.ts";

const snapshot = {
  kind: "observed",
  app: "orbit",
  capturedAt: "12:30 UTC",
  selected: true,
} as const;

const commandsIn = (html: string) => {
  const commands: string[] = [];
  new HTMLRewriter()
    .on("code", {
      text(chunk) {
        if (chunk.text) commands.push(chunk.text);
      },
    })
    .transform(html);
  return commands;
};

test("an empty snapshot asks for another observation instead of recommending a start", () => {
  const html = renderAppStatusPage({ ...snapshot, kind: "stopped", services: [] });
  expect(commandsIn(html)).toEqual(["lando info --web"]);
});

test.each([
  { checks: [], command: "lando logs" },
  { checks: ["Unreachable · HTTP 504"], command: "lando check" },
])("attention suggests $command based on available web evidence", ({ checks, command }) => {
  const html = renderAppStatusPage({
    ...snapshot,
    kind: "attention",
    services: [{ name: "queue", state: "Unhealthy", checks, urls: [] }],
  });
  expect(commandsIn(html)).toEqual([command]);
});

test("an interrupted start has a distinct tab title and offers a manual recheck without refreshing", () => {
  const html = renderAppStatusPage({ kind: "interrupted" });
  const titles = (["interrupted", "failed", "unavailable"] as const).map(
    (kind) => renderAppStatusPage({ kind }).match(/<title>([^<]+)<\/title>/u)?.[1],
  );
  expect(titles).not.toContain(undefined);
  expect(new Set(titles).size).toBe(3);
  expect(commandsIn(html)).toEqual(["lando info --web"]);
  expect(html).not.toMatch(/<script\b|http-equiv="refresh"/iu);
});

test("the local snapshot links only to HTTP(S) origins without credentials, paths, controls, queries or fragments", () => {
  const urls = [
    "https://orbit.lndo.site",
    "http://[::1]:8080/",
    "https://orbit.lndo.site/path",
    "https://orbit.lndo.site/secret",
    "https://orbit.lndo.site/secret/..",
    "https://orbit.lndo.site//",
    "https://name:secret@orbit.lndo.site/",
    "https://name@orbit.lndo.site/",
    "https://@orbit.lndo.site/",
    "https://orbit.lndo.site/?secret",
    "https://orbit.lndo.site/?",
    "https://orbit.lndo.site/#secret",
    "https://orbit.lndo.site/#",
    "https://orbit.lndo.site/\tsecret",
    "https://orbit.lndo.site/%0Dsecret",
    "https://orbit.lndo.site:65536/",
    "https:///",
    "https:orbit.lndo.site",
    "file:///secret",
    "javascript:alert(1)",
    "//orbit.lndo.site",
  ];
  const html = renderAppStatusPage({
    ...snapshot,
    services: [{ name: "web", state: "Running", urls, checks: [] }],
  });
  const links: [string | null, string | null][] = [];
  new HTMLRewriter()
    .on("a", {
      element(link) {
        links.push([link.getAttribute("href"), link.getAttribute("rel")]);
      },
    })
    .transform(html);
  expect(links).toEqual([
    ["https://orbit.lndo.site/", "noreferrer"],
    ["http://[::1]:8080/", "noreferrer"],
  ]);
  expect(html).not.toContain("secret");
});

test("snapshot fields remain text in both the document title and the service report", () => {
  const label = `</title><img src="x"><script>0</script>`;
  const html = renderAppStatusPage({
    ...snapshot,
    app: label,
    capturedAt: label,
    services: [
      {
        name: label,
        state: label,
        health: label,
        readiness: label,
        checks: [label],
        urls: [`https://orbit.lndo.site/"onclick="test`],
      },
    ],
  });
  const active: string[] = [];
  new HTMLRewriter()
    .on("img,script,[onclick]", {
      element(element) {
        active.push(element.tagName);
      },
    })
    .transform(html);
  expect(active).toEqual([]);
  expect(html).toContain("&lt;img");
});

test("the starting report authorizes its exact inline script without granting arbitrary script access", () => {
  const html = renderAppStatusPage({ kind: "starting", deadlineMs: 1_900_000_000_000 });
  let script = "";
  let policy = "";
  new HTMLRewriter()
    .on("script", {
      text(chunk) {
        script += chunk.text;
      },
    })
    .on('meta[http-equiv="Content-Security-Policy"]', {
      element(meta) {
        policy = meta.getAttribute("content") ?? "";
      },
    })
    .transform(html);
  expect(script).not.toBe("");
  const hash = Bun.CryptoHasher.hash("sha256", script, "base64");
  expect(policy).toContain("default-src 'none'");
  expect(policy).toMatch(new RegExp(`script-src 'sha256-${RegExp.escape(hash)}'(?:;|$)`, "u"));
});

test.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "an invalid deadline (%s) cannot initiate an automatic reload",
  (deadlineMs) => {
    const html = renderAppStatusPage({ kind: "starting", deadlineMs });
    expect(html).not.toMatch(/<script\b|http-equiv="refresh"/iu);
  },
);

test.each(["node-postgres", "mean", "hugo"] as const)(
  "%s home is self-contained and script-free before scaffold substitution",
  (starter) => {
    const html = renderStarterWelcome(starter);
    expect(html).not.toMatch(/<script\b|\bsrc\s*=|@import\b|url\s*\(|Content-Security-Policy|noindex/iu);
    if (starter !== "hugo") expect(html).not.toContain("{{");
  },
);
