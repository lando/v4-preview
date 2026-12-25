import { expect, test } from "bun:test";
import {
  type ToolboxImagePin,
  newestToolboxTag,
  parseToolboxImagePin,
  renderToolboxImagePin,
  reportToolboxImageUpdate,
  toolboxImageRef,
} from "../../../scripts/toolbox-image.ts";
import { type ToolboxFetch, refreshToolboxImagePin } from "../../../scripts/update-toolbox-image.ts";

const digestOf = (body: string) => `sha256:${Bun.CryptoHasher.hash("sha256", body, "hex")}`;

interface FixtureOptions {
  readonly tags?: readonly string[];
  readonly arches?: readonly string[];
  readonly indexSalt?: string;
  readonly corruptIndexDigestHeader?: boolean;
  readonly corruptChild?: boolean;
}

const fixture = (options: FixtureOptions = {}) => {
  const tags = options.tags ?? ["12.11-slim", "12.12-slim", "13.1-slim", "12-slim", "bookworm-slim"];
  const arches = options.arches ?? ["amd64", "arm64"];
  const childBody = (arch: string) => JSON.stringify({ schemaVersion: 2, arch, salt: options.indexSalt });
  const indexBody = (tag: string) =>
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      tag,
      salt: options.indexSalt,
      manifests: arches.map((arch) => ({
        digest: digestOf(childBody(arch)),
        platform: { os: "linux", architecture: arch },
      })),
    });
  const pinFor = (tag: string): ToolboxImagePin => ({ tag, digest: digestOf(indexBody(tag)) });
  const requested: string[] = [];
  const request: ToolboxFetch = async (url) => {
    requested.push(url);
    if (url.startsWith("https://auth.docker.io/token")) return Response.json({ token: "fixture-token" });
    if (url.includes("/tags/list")) return Response.json({ name: "library/debian", tags });
    const manifest = /\/manifests\/(.+)$/u.exec(url)?.[1];
    if (manifest !== undefined) {
      if (manifest.startsWith("sha256:")) {
        const arch = arches.find((candidate) => digestOf(childBody(candidate)) === manifest);
        if (arch === undefined) return new Response(null, { status: 404 });
        const body = options.corruptChild ? `${childBody(arch)} ` : childBody(arch);
        return new Response(body, { headers: { "docker-content-digest": digestOf(body) } });
      }
      const body = indexBody(manifest);
      return new Response(body, {
        headers: {
          "docker-content-digest": options.corruptIndexDigestHeader ? digestOf("other") : digestOf(body),
        },
      });
    }
    return new Response(null, { status: 404 });
  };
  return { request, requested, pinFor };
};

test("resolves the newest Debian 12 point release to its immutable index digest", async () => {
  const { request, pinFor } = fixture();

  const candidate = await refreshToolboxImagePin({ tag: "12.11-slim" }, { request });

  expect(candidate).toEqual(pinFor("12.12-slim"));
  expect(toolboxImageRef(candidate)).toMatch(/^debian:12\.12-slim@sha256:[a-f0-9]{64}$/u);
});

test("is a no-op when the digest pin already names the newest index", async () => {
  const { request, pinFor } = fixture();

  expect(await refreshToolboxImagePin(pinFor("12.12-slim"), { request })).toEqual(pinFor("12.12-slim"));
});

test("proposes a rebuilt index under the same tag", async () => {
  const before = fixture({ tags: ["12.12-slim"] });
  const after = fixture({ tags: ["12.12-slim"], indexSalt: "rebuilt" });

  const candidate = await refreshToolboxImagePin(before.pinFor("12.12-slim"), { request: after.request });

  expect(candidate).toEqual(after.pinFor("12.12-slim"));
  expect(reportToolboxImageUpdate(before.pinFor("12.12-slim"), candidate)).toContain("index rebuilt");
});

test("never downgrades below the pinned point release", async () => {
  const { request, pinFor } = fixture({ tags: ["12.11-slim"] });
  const warnings: string[] = [];

  const candidate = await refreshToolboxImagePin(
    { tag: "12.12-slim" },
    { request, warn: (message) => warnings.push(message) },
  );

  expect(candidate).toEqual(pinFor("12.12-slim"));
  expect(warnings).toHaveLength(1);
});

test.each([
  ["missing arm64", { arches: ["amd64"] }, /exactly one linux\/arm64/],
  ["duplicate amd64", { arches: ["amd64", "amd64", "arm64"] }, /exactly one linux\/amd64/],
  ["index digest header mismatch", { corruptIndexDigestHeader: true }, /digest\/body mismatch/],
  ["child manifest mismatch", { corruptChild: true }, /digest\/body mismatch/],
  ["no in-family tag", { tags: ["13.1-slim", "12-slim"] }, /No Debian 12\.x-slim/],
] as const)("rejects %s and preserves the existing pin", async (_label, options, reason) => {
  const { request } = fixture(options);
  const previous: ToolboxImagePin = { tag: "12.11-slim" };

  await expect(refreshToolboxImagePin(previous, { request })).rejects.toThrow(reason);
  expect(previous).toEqual({ tag: "12.11-slim" });
});

test("selects only exact 12.x-slim tags as candidates", () => {
  expect(newestToolboxTag(["12.9-slim", "12.11-slim", "12.10-slim", "13.0-slim", "12.12"])).toBe(
    "12.11-slim",
  );
  expect(newestToolboxTag(["bookworm-slim"])).toBeUndefined();
});

test("parses and rewrites only the image reference in the reviewed source", () => {
  const source = ["/** pinned */", 'export const TOOLBOX_IMAGE = "debian:12.11-slim";', ""].join("\n");
  const pin: ToolboxImagePin = { tag: "12.12-slim", digest: `sha256:${"b".repeat(64)}` };

  const rendered = renderToolboxImagePin(source, pin);

  expect(parseToolboxImagePin(rendered)).toEqual(pin);
  expect(rendered).toContain("/** pinned */");
  expect(parseToolboxImagePin(`export const TOOLBOX_IMAGE =\n  "${toolboxImageRef(pin)}";`)).toEqual(pin);
  expect(() => parseToolboxImagePin('export const TOOLBOX_IMAGE = "debian:13.1-slim";')).toThrow(
    /does not pin a debian:12\.x-slim/,
  );
  expect(() => renderToolboxImagePin(source, { tag: "12.12-slim" })).toThrow(/without an immutable digest/);
  expect(() => renderToolboxImagePin(source, { tag: "12.12-slim", digest: "sha256:nope" })).toThrow(
    /malformed digest/,
  );
});

test("reports version, digest, and platform verification", () => {
  const candidate: ToolboxImagePin = { tag: "12.12-slim", digest: `sha256:${"c".repeat(64)}` };
  const report = reportToolboxImageUpdate({ tag: "12.11-slim" }, candidate);

  expect(report).toContain("12.11-slim -> 12.12-slim");
  expect(report).toContain(candidate.digest ?? "");
  expect(report).toContain("linux/amd64");
  expect(reportToolboxImageUpdate(candidate, candidate)).toContain("unchanged");
});
