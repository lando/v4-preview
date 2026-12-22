import { describe, expect, test } from "bun:test";
import { nginxServiceFeature, nginxServiceType } from "../src/services/nginx.ts";
import { php83ServiceType } from "../src/services/php.ts";
import { phpServiceFeature } from "../src/services/php-feature.ts";
import { serviceWarnings } from "./support/service-warnings.ts";

const servers = [
  {
    server: "PHP Apache",
    warnings: (input: Readonly<Record<string, unknown>>) =>
      serviceWarnings(php83ServiceType, phpServiceFeature, { type: "php:8.3", ...input }),
  },
  {
    server: "nginx",
    warnings: (input: Readonly<Record<string, unknown>>) =>
      serviceWarnings(nginxServiceType, nginxServiceFeature, { type: "nginx", backend: "app", ...input }),
  },
];

describe.each(servers)("$server uploadDirs that repeat the webroot", ({ warnings }) => {
  test.each([
    { webroot: "web" },
    { webroot: "./web" },
    { webroot: "web/" },
    { webroot: "/app/web" },
    { webroot: "web", appMount: "/site", resolved: "/site/web/web/app/uploads" },
    { webroot: "/site/web", appMount: "/site", resolved: "/site/web/web/app/uploads" },
  ])("warn for %j", async ({ resolved = "/app/web/web/app/uploads", ...config }) => {
    const found = await warnings({ ...config, uploadDirs: ["files", "web/app/uploads"] });
    expect(found.map(({ path, reason }) => ({ path, reason }))).toEqual([
      { path: ["uploadDirs", 1], reason: "upload-dirs.repeats-webroot" },
    ]);
    expect(found[0]?.message).toContain(resolved);
    expect(found[0]?.suggestion).toContain("Write app/uploads instead");
  });

  test("matches every segment of a nested webroot", async () => {
    const found = await warnings({
      webroot: "apps/site/public",
      uploadDirs: ["public/uploads", "apps/site/public/uploads", "apps/site/uploads"],
    });
    expect(found.map(({ path }) => path)).toEqual([["uploadDirs", 1]]);
  });

  test.each(["web", "web/*"])(
    "warns for %s without suggesting an entry uploadDirs refuses",
    async (entry) => {
      const [warning] = await warnings({ webroot: "web", uploadDirs: [entry] });
      expect(warning?.path).toEqual(["uploadDirs", 0]);
      expect(warning?.message).toContain(`/app/web/${entry}`);
      expect(warning?.suggestion).not.toContain("Write ");
    },
  );

  test.each([
    { webroot: "web", uploadDirs: ["web2/x", "webs", "app/web/uploads", "app/uploads"] },
    { webroot: ".", uploadDirs: ["app/uploads", "web/uploads"] },
    { webroot: "/app", uploadDirs: ["app/uploads"] },
    { uploadDirs: ["app/uploads"] },
    { webroot: "/srv/web", uploadDirs: ["web/uploads", "srv/web/uploads"] },
    { webroot: "/app/web", appMount: false, uploadDirs: ["web/uploads"] },
    { webroot: "web", uploadDirs: [] },
    { webroot: "web" },
  ])("stay silent for %j", async (config) => {
    expect(await warnings(config)).toEqual([]);
  });
});
