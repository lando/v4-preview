import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "./_maintenance-http.ts";
import { checkGuideImages, guideImageInventory, loadGuideImages } from "./guide-image-report.ts";

test("inventory groups aliases by fixture, with only literal service images from guide Landofiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-images-"));
  const prefix = "docs/guides/web/fixtures";
  const first = `${prefix}/a/.lando.yml`;
  const second = `${prefix}/b/nested/.lando.local.yaml`;
  try {
    await Bun.write(join(root, second), "services:\n  api:\n    image: docker.io/library/alpine:latest\n");
    await Bun.write(
      join(root, first),
      `services:
  web:
    image: "alpine" # also used by api
    environment:
      image: ignored:1
  worker:
    image: index.docker.io/alpine
  mock:
    image: registry.example.com/acme/api:1
  fake:
    image: ghcr.io/example/api:latest
  cache:
    image: valkey/valkey:8-alpine
`,
    );
    for (const path of [
      "web/.lando.yml",
      "web/fixtures/a/compose.yml",
      "web/fixtures/db-legacy-image/.lando.yml",
    ]) {
      await Bun.write(join(root, "docs/guides", path), "services:\n  db:\n    image: mariadb:10.3\n");
    }
    expect(await guideImageInventory(root)).toEqual([
      { image: "docker.io/library/alpine:latest", stock: false, fixtures: [first, second] },
      { image: "docker.io/valkey/valkey:8-alpine", stock: false, fixtures: [first] },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("follows only local service fragments inside each fixture, even across cycles", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-includes-"));
  const fixture = "docs/guides/web/fixtures/app";
  const dir = join(root, fixture);
  try {
    await Bun.write(
      join(dir, ".lando.yml"),
      `includes:
  - source: nested/compose.yaml
    kind: compose
  - source: ./cache.yml
    when: "{{ recipe.cache }}"
  - source: ./tasks.yml
    kind: tooling
  - user:profile.yml
  - ../other/db.yml
  - link.yml
  - missing.yml
`,
    );
    await Bun.write(
      join(dir, "nested/compose.yaml"),
      "includes:\n  - ../db.yml\nservices:\n  mail:\n    image: mailpit:1",
    );
    await Bun.write(
      join(dir, "db.yml"),
      "includes:\n  - ./.lando.yml\nservices:\n  db:\n    image: postgres:16",
    );
    await Bun.write(join(dir, "cache.yml"), "services:\n  cache:\n    image: redis:7");
    for (const path of ["../other/db.yml", "tasks.yml", "user:profile.yml", "unused.yml"]) {
      await Bun.write(join(dir, path), "services:\n  ignored:\n    image: ignored:1");
    }
    await symlink("unused.yml", join(dir, "link.yml"));
    expect((await guideImageInventory(root)).map(({ image, fixtures }) => [image, fixtures])).toEqual([
      ["docker.io/library/mailpit:1", [`${fixture}/nested/compose.yaml`]],
      ["docker.io/library/postgres:16", [`${fixture}/db.yml`]],
      ["docker.io/library/redis:7", [`${fixture}/cache.yml`]],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const fixture = (image: string) => ({ image, stock: false, fixtures: ["fixture"] });
const now = () => Date.parse("2026-12-01T00:00:00Z");

test("checks age independently of missing and newer tags, reusing one list per repository", async () => {
  let lists = 0;
  const rows = await checkGuideImages(
    ["v1.9", "v1.10"].map((tag) => fixture(`docker.io/traefik/whoami:${tag}`)),
    {
      now,
      fetch: async (url) => {
        if (url === "https://registry-1.docker.io/v2/traefik/whoami/tags/list?n=1000") {
          lists++;
          return Response.json({
            name: "traefik/whoami",
            tags: ["v2.0-rc1", "v1.11", "v1.10", "v1.9.1", "v3.0-alpine", "v1.8"],
          });
        }
        if (url.endsWith("/tags/v1.9")) return new Response(null, { status: 404 });
        return Response.json({ last_updated: "2026-08-01T00:00:00Z" });
      },
    },
  );
  expect(lists).toBe(1);
  expect(rows[0]).toMatchObject({
    age: { verdict: "unknown", detail: "Docker Hub HTTP 404" },
    status: "missing",
    newer: "v1.11",
  });
  expect(rows[1]).toMatchObject({ age: { verdict: "stale" }, status: "present", newer: "v1.11" });
});

test("uses the OCI bearer challenge and verified config for a variant pin", async () => {
  const config = JSON.stringify({ created: "2026-11-30T00:00:00Z" });
  const digest = `sha256:${sha256Hex(new TextEncoder().encode(config))}`;
  const rows = await checkGuideImages([fixture("mcr.microsoft.com/playwright:v1.64.1-noble")], {
    now,
    fetch: async (url, init) => {
      if (url === "https://auth.example.org/token") return Response.json({ token: "abc" });
      if (new Headers(init.headers).get("authorization") !== "Bearer abc")
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="https://auth.example.org/token"' },
        });
      if (url.includes("/tags/list"))
        return Response.json({
          name: "playwright",
          tags: ["v1.64.1-noble", "v1.65.0-noble", "v2.0.0-jammy", "v1.66.0-noble-rc1"],
        });
      if (url.endsWith(`/blobs/${digest}`)) return new Response(config);
      return Response.json({ config: { digest } });
    },
  });
  expect(rows[0]).toMatchObject({
    age: { verdict: "fresh", source: "registry-config-created" },
    status: "present",
    newer: "v1.65.0-noble",
  });
});

test("a partial listing never implies a missing tag and arbitrary fixture hosts are never contacted", async () => {
  const calls: string[] = [];
  const rows = await checkGuideImages(
    [fixture("docker.io/pgvector/pgvector:pg18"), fixture("localhost:5000/team/app:1")],
    {
      now,
      fetch: async (url) => {
        calls.push(url);
        if (url === "https://registry-1.docker.io/v2/pgvector/pgvector/tags/list?n=1000") {
          return Response.json(
            { name: "pgvector/pgvector", tags: ["pg19"] },
            {
              headers: {
                link: '</v2/pgvector/pgvector/tags/list?n=1000&last=pg19>; rel="next"',
              },
            },
          );
        }
        return new Response(null, { status: 404 });
      },
    },
  );
  expect(rows[0]).toMatchObject({ tagError: "incomplete tag list" });
  expect(rows[0]).toMatchObject({ status: "unavailable" });
  expect(rows[1]).toMatchObject({ skipped: "unrecognized registry" });
  expect(calls).toHaveLength(3);
});

test("follows OCI tag-list pagination and reuses bearer auth across pages", async () => {
  const base = "https://quay.io/v2/keycloak/keycloak";
  const page1 = `${base}/tags/list?n=1000`;
  const page2 = `${base}/tags/list?n=1000&last=26.7`;
  const digest = `sha256:${"a".repeat(64)}`;
  let tokenCalls = 0;
  const requested: string[] = [];
  const rows = await checkGuideImages([fixture("quay.io/keycloak/keycloak:26.8")], {
    now,
    fetch: async (url, init) => {
      requested.push(url);
      if (url === "https://auth.example/token") {
        tokenCalls++;
        return Response.json({ token: "paged" });
      }
      if (url === `${base}/manifests/26.8`) {
        if (new Headers(init.headers).get("authorization") !== "Bearer paged")
          return new Response(null, {
            status: 401,
            headers: { "www-authenticate": 'Bearer realm="https://auth.example/token"' },
          });
        return Response.json({ config: { digest } });
      }
      if (url === `${base}/blobs/${digest}`) return new Response(null, { status: 404 });
      if (url === page1) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer paged");
        return Response.json(
          { name: "keycloak/keycloak", tags: ["26.7"] },
          { headers: { link: `</v2/keycloak/keycloak/tags/list?n=1000&last=26.7>; rel="next"` } },
        );
      }
      if (url === page2) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer paged");
        return Response.json({ name: "keycloak/keycloak", tags: ["26.8", "26.9"] });
      }
      return new Response(null, { status: 404 });
    },
  });
  expect(tokenCalls).toBe(1);
  expect(requested).toContain(page2);
  expect(rows[0]).toMatchObject({
    status: "present",
    newer: "26.9",
    age: { verdict: "unknown", detail: "registry config HTTP 404" },
  });
});

test("a failed tag-list page yields an incomplete tag list", async () => {
  const base = "https://quay.io/v2/keycloak/keycloak";
  const [row] = await checkGuideImages([fixture("quay.io/keycloak/keycloak:26.8")], {
    now,
    fetch: async (url) => {
      if (url === `${base}/tags/list?n=1000`)
        return Response.json(
          { name: "keycloak/keycloak", tags: ["26.7"] },
          { headers: { link: `</v2/keycloak/keycloak/tags/list?n=1000&last=26.7>; rel="next"` } },
        );
      if (url === `${base}/tags/list?n=1000&last=26.7`) return new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    },
  });
  expect(row).toMatchObject({ status: "unavailable", tagError: "incomplete tag list" });
});

test("caps tag-list pagination and reports an incomplete tag list", async () => {
  const base = "https://quay.io/v2/keycloak/keycloak";
  let pages = 0;
  const [row] = await checkGuideImages([fixture("quay.io/keycloak/keycloak:26.8")], {
    now,
    fetch: async (url) => {
      if (url.startsWith(`${base}/tags/list`)) {
        pages++;
        return Response.json(
          { name: "keycloak/keycloak", tags: [String(pages)] },
          { headers: { link: `</v2/keycloak/keycloak/tags/list?n=1000&page=${pages}>; rel="next"` } },
        );
      }
      return new Response(null, { status: 404 });
    },
  });
  expect(pages).toBe(20);
  expect(row).toMatchObject({ status: "unavailable", tagError: "incomplete tag list" });
});

test("resolves a query-only next link against the current tag-list URL", async () => {
  const base = "https://quay.io/v2/acme/tool";
  const page1 = `${base}/tags/list?n=1000`;
  const page2 = `${base}/tags/list?n=1000&last=0`;
  const digest = `sha256:${"a".repeat(64)}`;
  const requested: string[] = [];
  const rows = await checkGuideImages([fixture("quay.io/acme/tool:1")], {
    now,
    fetch: async (url) => {
      requested.push(url);
      if (url === page1)
        return Response.json(
          { name: "acme/tool", tags: ["0"] },
          { headers: { link: '<?n=1000&last=0>; rel="next"' } },
        );
      if (url === page2) return Response.json({ name: "acme/tool", tags: ["1", "2"] });
      if (url === `${base}/manifests/1`) return Response.json({ config: { digest } });
      if (url === `${base}/blobs/${digest}`) return new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    },
  });
  expect(requested).toContain(page2);
  expect(rows[0]).toMatchObject({ status: "present", newer: "2" });
});

test("rejects an unparseable or unresolvable next link as an incomplete tag list", async () => {
  const base = "https://quay.io/v2/acme/tool";
  for (const link of [
    'rel="next"',
    '</v2/acme/tool/tags/list; rel="next"',
    '</v2/acme/tool/tags/list>; rel="next',
    '<https://other.example/v2/acme/tool/tags/list>; rel="next"',
    '<?n=1000&last=0> rel="next"',
  ]) {
    const [row] = await checkGuideImages([fixture("quay.io/acme/tool:1")], {
      now,
      fetch: async (url) => {
        if (url === `${base}/tags/list?n=1000`)
          return Response.json({ name: "acme/tool", tags: ["0"] }, { headers: { link } });
        return new Response(null, { status: 404 });
      },
    });
    expect(row).toMatchObject({ status: "unavailable", tagError: "incomplete tag list" });
  }
});

test("treats a Link header with only a non-next relation as the last page", async () => {
  const base = "https://quay.io/v2/acme/tool";
  const page1 = `${base}/tags/list?n=1000`;
  const digest = `sha256:${"a".repeat(64)}`;
  const requested: string[] = [];
  const rows = await checkGuideImages([fixture("quay.io/acme/tool:1")], {
    now,
    fetch: async (url) => {
      requested.push(url);
      if (url === page1)
        return Response.json(
          { name: "acme/tool", tags: ["1", "2"] },
          { headers: { link: '<?n=1000&last=0>; rel="prev"' } },
        );
      if (url === `${base}/manifests/1`) return Response.json({ config: { digest } });
      if (url === `${base}/blobs/${digest}`) return new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    },
  });
  expect(requested.filter((url) => url.includes("/tags/list"))).toEqual([page1]);
  expect(rows[0]).toMatchObject({ status: "present", newer: "2" });
});

test("redacts URL credentials and signed query values from transport errors", async () => {
  const [row] = await checkGuideImages([fixture("ghcr.io/perftools/xhgui:0.25")], {
    now,
    sleep: async () => undefined,
    fetch: async () => {
      throw new Error(
        "fetch failed for https://user:pass@cdn.example/blob?X-Amz-Signature=abc123&token=secret",
      );
    },
  });
  const published = JSON.stringify(row);
  expect(published).toContain("fetch failed for");
  expect(published).toContain("[redacted]");
  expect(published).not.toContain("pass");
  expect(published).not.toContain("abc123");
  expect(published).not.toContain("secret");
});

test("keeps bare date tags out of version families", async () => {
  const rows = await checkGuideImages(
    [
      fixture("docker.io/library/alpine:3"),
      fixture("docker.io/library/app:20261010"),
      fixture("docker.io/library/sdk:10.0.100"),
    ],
    {
      now,
      fetch: async (url) => {
        if (url === "https://registry-1.docker.io/v2/library/alpine/tags/list?n=1000")
          return Response.json({ name: "library/alpine", tags: ["3", "20261127", "20261128"] });
        if (url === "https://registry-1.docker.io/v2/library/app/tags/list?n=1000")
          return Response.json({ name: "library/app", tags: ["20261010", "20261127", "20261128"] });
        if (url === "https://registry-1.docker.io/v2/library/sdk/tags/list?n=1000")
          return Response.json({ name: "library/sdk", tags: ["10.0.100", "10.0.101", "20261128"] });
        return Response.json({ last_updated: "2026-11-30T00:00:00Z" });
      },
    },
  );
  expect(rows.find((row) => row.image === "docker.io/library/alpine:3")).toMatchObject({
    status: "present",
    newer: null,
  });
  expect(rows.find((row) => row.image === "docker.io/library/app:20261010")).toMatchObject({
    status: "present",
    newer: "20261128",
  });
  expect(rows.find((row) => row.image === "docker.io/library/sdk:10.0.100")).toMatchObject({
    status: "present",
    newer: "10.0.101",
  });
});

test("invalid or empty listings cannot establish disappearance or suggest upgrades", async () => {
  for (const listing of [
    { name: "different/repo", tags: ["2"] },
    { name: "library/app", tags: [] },
    { name: "library/app", tags: ["2", "bad tag"] },
    { tags: ["2"] },
  ]) {
    const [row] = await checkGuideImages([fixture("docker.io/library/app:1")], {
      now,
      fetch: async (url) =>
        url.includes("/tags/list")
          ? Response.json(listing)
          : Response.json({ last_updated: "2026-11-30T00:00:00Z" }),
    });
    expect(row).toMatchObject({ status: "unavailable", targetStatus: "found" });
    expect(row).not.toHaveProperty("newer");
  }
});

test("keeps both sides of conflicting evidence and prioritizes actionable rows", async () => {
  const rows = await checkGuideImages(
    ["1", "2", "3", "4", "5", "latest", "7"].map((tag) => fixture(`docker.io/library/app:${tag}`)),
    {
      now,
      sleep: async () => {},
      fetch: async (url) => {
        if (url.includes("/tags/list"))
          return Response.json({ name: "library/app", tags: ["2", "4", "5", "latest", "7"] });
        if (url.endsWith("/2") || url.endsWith("/3")) return new Response(null, { status: 404 });
        if (url.endsWith("/4")) return new Response(null, { status: 429 });
        return Response.json({
          last_updated: url.endsWith("/latest") ? "2026-07-01T00:00:00Z" : "2026-11-30T00:00:00Z",
        });
      },
    },
  );
  expect(rows.map((row) => [row.image.split(":").at(-1), row.status])).toEqual([
    ["3", "missing"],
    ["5", "present"],
    ["latest", "present"],
    ["1", "conflict"],
    ["2", "conflict"],
    ["4", "unavailable"],
    ["7", "present"],
  ]);
  expect(rows[3]).toMatchObject({ targetStatus: "found", listed: false });
  expect(rows[4]).toMatchObject({ targetStatus: "not-found", listed: true });
  expect(rows[5]).toMatchObject({ age: { detail: "Docker Hub HTTP 429" } });
  for (const row of rows.slice(3, 6)) expect(row).not.toHaveProperty("newer");
});

test("a manifest 404 and a failed listing are observations, not proof of a missing pin", async () => {
  const [row] = await checkGuideImages([fixture("ghcr.io/perftools/xhgui:0.25")], {
    now,
    fetch: async () => new Response(null, { status: 404 }),
  });
  expect(row).toMatchObject({
    status: "unavailable",
    targetStatus: "not-found",
    age: { verdict: "unknown", detail: "registry manifest HTTP 404" },
    tagError: "HTTP 404",
  });
});

test("loadGuideImages skips stock images and reports inventory failures without throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-images-load-"));
  const brokenRoot = await mkdtemp(join(tmpdir(), "guide-images-broken-"));
  try {
    await Bun.write(
      join(root, "docs/guides/demo/fixtures/app/.lando.yml"),
      "services:\n  db:\n    image: mysql:8.0\n  tool:\n    image: ghcr.io/acme/tool:1\n",
    );
    const calls: string[] = [];
    const report = await loadGuideImages(
      {
        now,
        fetch: async (url) => {
          calls.push(url);
          return new Response(null, { status: 404 });
        },
      },
      root,
    );
    expect(report.error).toBeUndefined();
    expect(report.rows.map((row) => row.image)).toEqual(["ghcr.io/acme/tool:1"]);
    expect(calls.some((url) => url.includes("mysql"))).toBe(false);

    await Bun.write(join(brokenRoot, "docs/guides/demo/fixtures/bad/.lando.yml"), "services: [\n");
    const broken = await loadGuideImages({}, brokenRoot);
    expect(broken.rows).toEqual([]);
    expect(broken.error).toBeString();
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(brokenRoot, { recursive: true, force: true }),
    ]);
  }
});

test("an absent config blob leaves manifest presence intact", async () => {
  const [row] = await checkGuideImages([fixture("ghcr.io/perftools/xhgui:0.25")], {
    now,
    fetch: async (url) => {
      if (url.includes("/tags/list")) return Response.json({ name: "perftools/xhgui", tags: ["0.25"] });
      if (url.includes("/blobs/")) return new Response(null, { status: 404 });
      return Response.json({ config: { digest: `sha256:${"a".repeat(64)}` } });
    },
  });
  expect(row).toMatchObject({
    status: "present",
    targetStatus: "found",
    age: { verdict: "unknown", detail: "registry config HTTP 404" },
  });
});
