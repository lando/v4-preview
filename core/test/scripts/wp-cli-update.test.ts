import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseFetch } from "../../../scripts/pecl-release.ts";
import { refreshWpCliPin, updateWpCliPin } from "../../../scripts/update-wp-cli.ts";
import {
  type WpCliPin,
  parseWpCliPin,
  phpSatisfiesRange,
  renderWpCliPin,
  wpCliPharUrl,
} from "../../../scripts/wp-cli-pin.ts";

const phar = (version: string) =>
  `#!/usr/bin/env php\n<?php // wp-cli ${version} fixture\n__HALT_COMPILER();`;
const sha256 = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex");
const commit = "d".repeat(40);
const annotatedTag = "a".repeat(40);
const pinFor = (version: string): WpCliPin => ({
  version,
  sha256: sha256(phar(version)),
  url: wpCliPharUrl(version),
});

interface FixtureOptions {
  readonly releases?: readonly {
    readonly tag: string;
    readonly draft?: boolean;
    readonly prerelease?: boolean;
    readonly missingAsset?: boolean;
  }[];
  readonly phpRange?: string;
  readonly composerName?: string;
  readonly assetDigest?: string | null;
  readonly pharBody?: (version: string) => string;
  readonly githubStatus?: number;
  readonly tagType?: "commit" | "annotated" | "wrong-annotated-tag";
}

const fixture = (options: FixtureOptions = {}) => {
  const releases = options.releases ?? [{ tag: "v2.13.0" }, { tag: "v2.12.0" }];
  const authorized: string[] = [];
  const request: ReleaseFetch = async (url, init) => {
    if (new Headers(init?.headers).has("Authorization")) authorized.push(new URL(url).host);
    if (options.githubStatus !== undefined && url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: options.githubStatus });
    }
    if (url.startsWith("https://api.github.com/repos/wp-cli/wp-cli/releases")) {
      return Response.json(
        releases.map((release) => {
          const version = release.tag.replace(/^v/u, "");
          return {
            tag_name: release.tag,
            draft: release.draft ?? false,
            prerelease: release.prerelease ?? false,
            assets: release.missingAsset
              ? []
              : [
                  {
                    name: `wp-cli-${version}.phar`,
                    digest:
                      options.assetDigest === undefined
                        ? `sha256:${sha256(phar(version))}`
                        : options.assetDigest,
                  },
                ],
          };
        }),
      );
    }
    if (url.includes("/git/ref/tags/v")) {
      return Response.json({
        object:
          options.tagType === undefined || options.tagType === "commit"
            ? { type: "commit", sha: commit }
            : { type: "tag", sha: annotatedTag },
      });
    }
    if (url.endsWith(`/git/tags/${annotatedTag}`)) {
      return Response.json({
        tag: options.tagType === "wrong-annotated-tag" ? "v2.14.0" : "v2.13.0",
        object: { type: "commit", sha: commit },
      });
    }
    if (url.endsWith(`composer.json?ref=${commit}`)) {
      return Response.json({
        name: options.composerName ?? "wp-cli/wp-cli",
        require: { php: options.phpRange ?? ">=7.2.24 || ^8.0" },
      });
    }
    const download = /wp-cli-([\d.]+)\.phar$/u.exec(url);
    if (download !== null && download[1] !== undefined) {
      return new Response(options.pharBody?.(download[1]) ?? phar(download[1]));
    }
    return new Response(null, { status: 404 });
  };
  return { request, authorized };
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

const pinSource = ({ version, sha256, url }: WpCliPin) =>
  `export const PHP_WP_CLI = {\n  version: "${version}",\n  sha256: "${sha256}",\n  url: "${url}",\n} as const;\n`;

test("does not rewrite a pin that already names the newest verified release", async () => {
  const { request, authorized } = fixture({ tagType: "annotated" });
  const directory = await mkdtemp(join(tmpdir(), "wp-cli-update-"));
  try {
    const path = join(directory, "php-wp-cli.ts");
    const original = `\n${pinSource(pinFor("2.13.0"))}`;
    await Bun.write(path, original);
    expect(await updateWpCliPin(path, { request, token: "fixture-token" })).toEqual({
      candidate: pinFor("2.13.0"),
      changed: false,
    });
    expect(await Bun.file(path).text()).toBe(original);
    expect(new Set(authorized)).toEqual(new Set(["api.github.com"]));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
  ["checksum mismatch", { assetDigest: `sha256:${"0".repeat(64)}` }, /SHA-256 mismatch/],
  ["asset without a digest", { assetDigest: null }, /published SHA-256 digest/],
  [
    "non-PHAR artifact",
    { pharBody: (version: string) => (version === "2.13.0" ? "not a phar" : phar(version)) },
    /not a PHP PHAR/,
  ],
  ["wrong package identity", { composerName: "someone/else" }, /not wp-cli\/wp-cli/],
  ["PHP range excluding a supported line", { phpRange: "^8.2" }, /excludes supported PHP 8\.1/],
  [
    "unknown alternative after a valid PHP range",
    { phpRange: ">=7.2.24 || dev-main" },
    /Unrecognized WP-CLI PHP requirement/,
  ],
  ["wrong annotated tag", { tagType: "wrong-annotated-tag" }, /does not identify a release commit/],
  ["unauthenticated API refusal", { githubStatus: 403 }, /set GITHUB_TOKEN or GH_TOKEN/],
] as const)("rejects a candidate with %s and writes nothing", async (_label, options, reason) => {
  const { request } = fixture(options);
  const directory = await mkdtemp(join(tmpdir(), "wp-cli-invalid-"));
  try {
    const path = join(directory, "php-wp-cli.ts");
    const original = pinSource(pinFor("2.12.0"));
    await Bun.write(path, original);
    await expect(updateWpCliPin(path, { request, token: undefined })).rejects.toThrow(reason);
    expect(await Bun.file(path).text()).toBe(original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a stable release missing its PHAR instead of using older assets", async () => {
  const { request } = fixture({
    releases: [{ tag: "v2.13.0", missingAsset: true }, { tag: "v2.12.0" }],
  });

  await expect(refreshWpCliPin(pinFor("2.12.0"), { request, token: undefined })).rejects.toThrow(
    /lacks a unique PHAR/,
  );
});

test("rejects a full release search without a release at or above the current pin", async () => {
  const { request } = fixture({ releases: Array.from({ length: 30 }, (_, n) => ({ tag: `v2.11.${n}` })) });

  await expect(refreshWpCliPin(pinFor("2.12.0"), { request, token: undefined })).rejects.toThrow(
    /no stable release at or above 2\.12\.0/,
  );
});

test("rejects an unverifiable current pin", async () => {
  const { request } = fixture();
  const broken = { ...pinFor("2.12.0"), sha256: "0".repeat(64) };

  await expect(refreshWpCliPin(broken, { request, token: undefined })).rejects.toThrow(
    /Current WP-CLI pin .*SHA-256 mismatch/,
  );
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
