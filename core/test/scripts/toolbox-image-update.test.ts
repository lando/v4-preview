import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MaintenanceFetch } from "../../../scripts/_maintenance-http.ts";
import {
  type ToolboxImagePin,
  parseToolboxImagePin,
  renderToolboxImagePin,
  toolboxImageRef,
} from "../../../scripts/toolbox-image.ts";
import { refreshToolboxImagePin, updateToolboxImagePin } from "../../../scripts/update-toolbox-image.ts";

const digestOf = (body: string) => `sha256:${Bun.CryptoHasher.hash("sha256", body, "hex")}`;

interface FixtureOptions {
  readonly tags?: readonly string[];
  readonly arches?: readonly string[];
  readonly indexSalt?: string;
  readonly corruptIndexDigestHeader?: boolean;
  readonly corruptChild?: boolean;
  readonly childBody?: string;
  readonly missingIndexDigestHeader?: boolean;
}

const tagListUrl = "https://registry-1.docker.io/v2/library/debian/tags/list";

const fixture = (options: FixtureOptions = {}) => {
  const tags = options.tags ?? ["12.11-slim", "12.12-slim", "13.1-slim", "12-slim", "bookworm-slim"];
  const arches = options.arches ?? ["amd64", "arm64"];
  const childBody = (arch: string) =>
    options.childBody ??
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest: digestOf(arch),
        size: arch.length,
      },
      layers: [],
    });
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
  const request: MaintenanceFetch = async (url) => {
    requested.push(url);
    if (url.startsWith("https://auth.docker.io/token")) return Response.json({ token: "fixture-token" });
    if (url.includes("/tags/list")) return Response.json({ name: "library/debian", tags });
    const manifest = /\/manifests\/(.+)$/u.exec(url)?.[1];
    if (manifest !== undefined) {
      if (manifest.startsWith("sha256:")) {
        const pinned = indexBody("12.12-slim");
        if (digestOf(pinned) === manifest) {
          return new Response(pinned, { headers: { "docker-content-digest": manifest } });
        }
        const arch = arches.find((candidate) => digestOf(childBody(candidate)) === manifest);
        if (arch === undefined) return new Response(null, { status: 404 });
        const body = options.corruptChild ? `${childBody(arch)} ` : childBody(arch);
        return new Response(body, { headers: { "docker-content-digest": digestOf(body) } });
      }
      const body = indexBody(manifest);
      return new Response(body, {
        headers: options.missingIndexDigestHeader
          ? {}
          : {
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

  const candidate = await refreshToolboxImagePin(pinFor("12.11-slim"), { request });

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
});

test("verifies and retains the immutable pin when the listing would downgrade its version", async () => {
  const { request, pinFor, requested } = fixture({ tags: ["12.11-slim"] });
  const previous = pinFor("12.12-slim");
  const warnings: string[] = [];
  const movedTag = fixture({ indexSalt: "moved" });

  const candidate = await refreshToolboxImagePin(previous, {
    request: (url, init) => (url.endsWith("/12.12-slim") ? movedTag.request(url, init) : request(url, init)),
    warn: (message) => warnings.push(message),
  });

  expect(candidate).toEqual(previous);
  expect(requested.some((url) => url.endsWith(`/manifests/${previous.digest}`))).toBe(true);
  expect(warnings).toHaveLength(1);
});

test.each([
  ["missing arm64", { arches: ["amd64"] }, /exactly one linux\/arm64/],
  ["duplicate amd64", { arches: ["amd64", "amd64", "arm64"] }, /exactly one linux\/amd64/],
  ["index digest header mismatch", { corruptIndexDigestHeader: true }, /digest\/body mismatch/],
  ["missing index digest header", { missingIndexDigestHeader: true }, /digest\/body mismatch/],
  ["child manifest mismatch", { corruptChild: true }, /digest\/body mismatch/],
  ["child that is not JSON", { childBody: "not JSON" }, /invalid image manifest/],
  ["child that is not an image manifest", { childBody: '{"schemaVersion":2}' }, /invalid image manifest/],
  ["no in-family tag", { tags: ["13.1-slim", "12-slim"] }, /No Debian 12\.x-slim/],
] as const)("rejects %s without rewriting the pin", async (_label, options, reason) => {
  const { request, pinFor } = fixture(options);
  const directory = await mkdtemp(join(tmpdir(), "toolbox-invalid-"));
  try {
    const path = join(directory, "image.ts");
    const original = `export const TOOLBOX_IMAGE = "${toolboxImageRef(pinFor("12.11-slim"))}";\n`;
    await Bun.write(path, original);
    await expect(updateToolboxImagePin(path, { request })).rejects.toThrow(reason);
    expect(await Bun.file(path).text()).toBe(original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("finds the newest point release on a relative next page", async () => {
  const { request, pinFor } = fixture({ tags: ["12.12-slim", "13.1-slim"] });

  const candidate = await refreshToolboxImagePin(pinFor("12.11-slim"), {
    request: (url, init) =>
      url.startsWith(tagListUrl) && !new URL(url).searchParams.has("last")
        ? Promise.resolve(
            Response.json(
              { name: "library/debian", tags: ["12.11-slim", "12.9-slim"] },
              { headers: { link: '<?n=10000&last=12.9-slim>; rel="next"' } },
            ),
          )
        : request(url, init),
  });

  expect(candidate).toEqual(pinFor("12.12-slim"));
});

test.each([
  '<https://other.example/v2/library/debian/tags/list>; rel="next"',
  '</v2/library/alpine/tags/list>; rel="next"',
  '</v2/library/debian/manifests/12.11-slim>; rel="next"',
  '<https://user:secret@registry-1.docker.io/v2/library/debian/tags/list>; rel="next"',
  '<>; rel="next"',
])("refuses unsafe or malformed pagination without requesting its target: %s", async (link) => {
  const { request, pinFor } = fixture();
  const unexpectedRequests: string[] = [];

  const result = refreshToolboxImagePin(pinFor("12.11-slim"), {
    request: (url, init) => {
      if (url.startsWith("https://auth.docker.io/")) return request(url, init);
      if (url === `${tagListUrl}?n=10000`) {
        return Promise.resolve(
          Response.json({ name: "library/debian", tags: ["12.12-slim"] }, { headers: { link } }),
        );
      }
      unexpectedRequests.push(url);
      return Promise.resolve(new Response(null, { status: 404 }));
    },
  });

  await expect(result).rejects.toThrow(/pagination link/);
  expect(unexpectedRequests).toEqual([]);
});

test("rejects an incomplete tag listing at the page limit", async () => {
  const { request, pinFor } = fixture();
  let pages = 0;

  const result = refreshToolboxImagePin(pinFor("12.11-slim"), {
    request: (url, init) =>
      url.startsWith(tagListUrl)
        ? Promise.resolve(
            Response.json(
              { name: "library/debian", tags: ["12.12-slim"] },
              { headers: { link: `<?n=10000&last=page-${++pages}>; rel="next"` } },
            ),
          )
        : request(url, init),
  });

  await expect(result).rejects.toThrow(/bounded page search/);
  expect(pages).toBe(10);
});

test("rejects a page that identifies a different repository", async () => {
  const { request, pinFor } = fixture();

  const result = refreshToolboxImagePin(pinFor("12.11-slim"), {
    request: async (url, init) =>
      url.startsWith(tagListUrl)
        ? Response.json({ name: "library/alpine", tags: ["12.12-slim"] })
        : request(url, init),
  });

  await expect(result).rejects.toThrow(/another repository/);
});

test("updates a pinned image reference and preserves the surrounding source", () => {
  const before: ToolboxImagePin = { tag: "12.11-slim", digest: digestOf("before") };
  const pin: ToolboxImagePin = { tag: "12.12-slim", digest: digestOf("after") };
  const prefix = 'export const OTHER_IMAGE = "alpine:3.23";\n';
  const rendered = renderToolboxImagePin(
    `${prefix}export const TOOLBOX_IMAGE =\n  "${toolboxImageRef(before)}";\n`,
    pin,
  );
  expect(parseToolboxImagePin(rendered)).toEqual(pin);
  expect(rendered.startsWith(prefix)).toBe(true);
  expect(() => renderToolboxImagePin(rendered, { tag: pin.tag, digest: "sha256:nope" })).toThrow();
});

test.each(["debian:12.11-slim", "debian:12.11-slim@sha256:nope", `debian:13.1-slim@${digestOf("13")}`])(
  "refuses a nonconforming local reference: %s",
  (ref) => {
    expect(() => parseToolboxImagePin(`export const TOOLBOX_IMAGE = "${ref}";`)).toThrow();
  },
);
