import { expect, test } from "bun:test";
import { type WpCliFetch, refreshWpCliPin } from "../../../scripts/update-wp-cli.ts";
import {
  type WpCliPin,
  parseWpCliPin,
  phpSatisfiesRange,
  renderWpCliPin,
  reportWpCliUpdate,
  wpCliPharUrl,
} from "../../../scripts/wp-cli-pin.ts";

const phar = (version: string) => `#!/usr/bin/env php\n<?php // wp-cli ${version} fixture\n`;
const sha256 = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex");
const pinFor = (version: string): WpCliPin => ({
  version,
  sha256: sha256(phar(version)),
  url: wpCliPharUrl(version),
});

interface FixtureOptions {
  readonly releases?: readonly { tag: string; draft?: boolean; prerelease?: boolean; assets?: string[] }[];
  readonly phpRange?: string;
  readonly composerName?: string;
  readonly publishedSha256?: (version: string) => string;
  readonly pharBody?: (version: string) => string;
}

const fixture = (options: FixtureOptions = {}) => {
  const releases = options.releases ?? [{ tag: "v2.13.0" }, { tag: "v2.12.0" }];
  const requested: string[] = [];
  const request: WpCliFetch = async (url) => {
    requested.push(url);
    if (url.startsWith("https://api.github.com/repos/wp-cli/wp-cli/releases")) {
      return Response.json(
        releases.map((release) => {
          const version = release.tag.replace(/^v/u, "");
          return {
            tag_name: release.tag,
            draft: release.draft ?? false,
            prerelease: release.prerelease ?? false,
            assets: (release.assets ?? [`wp-cli-${version}.phar`, `wp-cli-${version}.phar.sha256`]).map(
              (name) => ({ name }),
            ),
          };
        }),
      );
    }
    const composer = /composer\.json\?ref=v([\d.]+)$/u.exec(url);
    if (composer !== null) {
      return Response.json({
        name: options.composerName ?? "wp-cli/wp-cli",
        require: { php: options.phpRange ?? ">=7.2.24 || ^8.0" },
      });
    }
    const checksum = /wp-cli-([\d.]+)\.phar\.sha256$/u.exec(url);
    if (checksum !== null && checksum[1] !== undefined) {
      return new Response(`${options.publishedSha256?.(checksum[1]) ?? sha256(phar(checksum[1]))}\n`);
    }
    const download = /wp-cli-([\d.]+)\.phar$/u.exec(url);
    if (download !== null && download[1] !== undefined) {
      return new Response(options.pharBody?.(download[1]) ?? phar(download[1]));
    }
    return new Response(null, { status: 404 });
  };
  return { request, requested };
};

test("proposes the newest stable release with its upstream-verified checksum", async () => {
  const { request } = fixture({
    releases: [
      { tag: "v2.14.0-beta.1", prerelease: true },
      { tag: "v2.13.0" },
      { tag: "v2.12.0" },
      { tag: "v9.9.9", draft: true },
    ],
  });

  expect(await refreshWpCliPin(pinFor("2.12.0"), { request, token: undefined })).toEqual(pinFor("2.13.0"));
});

test("is a no-op when the pin already names the newest stable release", async () => {
  const { request, requested } = fixture();

  expect(await refreshWpCliPin(pinFor("2.13.0"), { request, token: undefined })).toEqual(pinFor("2.13.0"));
  // Verifying the pin and the identical candidate downloads the PHAR once.
  expect(requested.filter((url) => url.endsWith("wp-cli-2.13.0.phar"))).toHaveLength(1);
});

test("never downgrades when the bounded search only sees older releases", async () => {
  const { request } = fixture({ releases: [{ tag: "v2.12.0" }] });
  const warnings: string[] = [];

  const candidate = await refreshWpCliPin(pinFor("2.13.0"), {
    request,
    token: undefined,
    warn: (message) => warnings.push(message),
  });

  expect(candidate).toEqual(pinFor("2.13.0"));
  expect(warnings).toHaveLength(1);
});

test.each([
  ["checksum mismatch", { publishedSha256: () => "0".repeat(64) }, /SHA-256 mismatch/],
  ["non-PHAR artifact", { pharBody: () => "not a phar" }, /not a PHP PHAR/],
  ["wrong package identity", { composerName: "someone/else" }, /not wp-cli\/wp-cli/],
  ["PHP range excluding a supported line", { phpRange: "^8.2" }, /excludes supported PHP 8\.1/],
  ["unrecognized PHP range", { phpRange: "dev-main" }, /Unrecognized WP-CLI PHP requirement/],
] as const)("rejects a candidate with %s and writes nothing", async (_label, options, reason) => {
  const { request } = fixture(options);

  await expect(refreshWpCliPin(pinFor("2.12.0"), { request, token: undefined })).rejects.toThrow(reason);
});

test("rejects a stable release missing its published checksum asset", async () => {
  const { request } = fixture({
    releases: [{ tag: "v2.13.0", assets: ["wp-cli-2.13.0.phar"] }, { tag: "v2.12.0" }],
  });

  await expect(refreshWpCliPin(pinFor("2.12.0"), { request, token: undefined })).rejects.toThrow(
    /missing its PHAR or published SHA-256/,
  );
});

test("rejects an unverifiable current pin before release discovery", async () => {
  const { request, requested } = fixture();
  const broken = { ...pinFor("2.12.0"), sha256: "0".repeat(64) };

  await expect(refreshWpCliPin(broken, { request, token: undefined })).rejects.toThrow(
    /Current WP-CLI pin .*SHA-256 mismatch/,
  );
  expect(requested.some((url) => url.startsWith("https://api.github.com/"))).toBe(false);
});

test("parses and rewrites only the pin block in the reviewed source", () => {
  const source = [
    'import type { ServiceBuildStepIntent } from "@lando/sdk/services";',
    "",
    "export const PHP_WP_CLI = {",
    '  version: "2.12.0",',
    `  sha256: "${"a".repeat(64)}",`,
    `  url: "${wpCliPharUrl("2.12.0")}",`,
    "} as const;",
    "",
    "export const PHP_WP_CLI_STEP = {};",
    "",
  ].join("\n");

  const rendered = renderWpCliPin(source, pinFor("2.13.0"));

  expect(parseWpCliPin(rendered)).toEqual(pinFor("2.13.0"));
  expect(rendered).toContain("export const PHP_WP_CLI_STEP = {};");
  expect(() => parseWpCliPin(source.replace(wpCliPharUrl("2.12.0"), "https://example.com/wp.phar"))).toThrow(
    /not the official PHAR URL/,
  );
  expect(() => renderWpCliPin(source, { ...pinFor("2.13.0"), sha256: "not-a-digest" })).toThrow(
    /inconsistent WP-CLI pin/,
  );
});

test("evaluates Composer PHP ranges against supported lines", () => {
  expect(phpSatisfiesRange("8.1", ">=7.2.24 || ^8.0")).toBe(true);
  expect(phpSatisfiesRange("8.6", ">=7.2.24 || ^8.0")).toBe(true);
  expect(phpSatisfiesRange("8.1", "^8.2")).toBe(false);
  expect(phpSatisfiesRange("8.6", ">=8.1 <8.7")).toBe(true);
  expect(phpSatisfiesRange("8.6", "~8.1.0")).toBe(false);
  expect(phpSatisfiesRange("8.6", "8.*")).toBe(true);
  expect(() => phpSatisfiesRange("8.6", ">=8.1 ||")).toThrow(/Unrecognized/);
});

test("reports major version changes for review", () => {
  const report = reportWpCliUpdate(pinFor("2.12.0"), pinFor("3.0.1"));

  expect(report).toContain("2.12.0 -> 3.0.1 (major version change");
  expect(report).toContain(pinFor("3.0.1").sha256);
  expect(reportWpCliUpdate(pinFor("2.12.0"), pinFor("2.12.0"))).toContain("unchanged");
});
