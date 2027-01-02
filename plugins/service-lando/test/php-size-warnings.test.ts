import { describe, expect, test } from "bun:test";
import { php83ServiceType } from "../src/services/php.ts";
import { phpServiceFeature } from "../src/services/php-feature.ts";
import { serviceWarnings } from "./support/service-warnings.ts";

const warnings = (input: Readonly<Record<string, unknown>>) =>
  serviceWarnings(php83ServiceType, phpServiceFeature, { type: "php:8.3", ...input });

const findings = async (input: Readonly<Record<string, unknown>>) =>
  (await warnings(input)).map(({ path, reason }) => [path.join("."), reason]);

const UPLOAD = "settings.upload-exceeds-post";
const POST = "settings.post-exceeds-memory";

describe("PHP ini size warnings", () => {
  test.each([
    {
      name: "both authored",
      ini: { upload_max_filesize: "300M", post_max_size: "256M" },
      at: "post_max_size",
    },
    {
      name: "only the upload limit authored",
      ini: { upload_max_filesize: "256M" },
      at: "upload_max_filesize",
    },
    { name: "only the post limit authored", ini: { post_max_size: "64M" }, at: "post_max_size" },
    {
      name: "lowercase shorthand",
      ini: { upload_max_filesize: "1m", post_max_size: "1023k" },
      at: "post_max_size",
    },
    { name: "bytes", ini: { upload_max_filesize: "1K", post_max_size: 1023 }, at: "post_max_size" },
  ])(
    "point at the authored key when a full-size upload exceeds the post limit: $name",
    async ({ ini, at }) => {
      expect(await findings({ ini })).toEqual([[`ini.${at}`, UPLOAD]]);
    },
  );

  test.each([
    { name: "both authored", ini: { memory_limit: "200M", post_max_size: "201M" }, at: ["memory_limit"] },
    { name: "mixed units", ini: { memory_limit: "1G", post_max_size: "1025M" }, at: ["memory_limit"] },
    { name: "only the memory limit authored", ini: { memory_limit: "64M" }, at: ["memory_limit"] },
    {
      name: "a zero memory limit, which PHP does not treat as unlimited",
      ini: { memory_limit: 0 },
      at: ["memory_limit"],
    },
    { name: "only the post limit authored", ini: { post_max_size: "2G" }, at: ["post_max_size"] },
  ])("point at the authored key when a full-size request exceeds memory: $name", async ({ ini, at }) => {
    expect(await findings({ ini })).toEqual(at.map((key) => [`ini.${key}`, POST]));
  });

  test.each([
    { name: "no ini", ini: undefined },
    { name: "an unrelated directive", ini: { display_errors: true } },
    {
      name: "equal limits",
      ini: { upload_max_filesize: "1G", post_max_size: "1024M", memory_limit: 1073741824 },
    },
    { name: "a lower upload limit alone", ini: { upload_max_filesize: "8M" } },
    { name: "an unlimited post size", ini: { post_max_size: 0, upload_max_filesize: "2G" } },
    { name: "an unlimited post size in text", ini: { post_max_size: "0M", memory_limit: "64M" } },
    { name: "an unlimited memory limit", ini: { memory_limit: -1, post_max_size: "2G" } },
    { name: "text that is not a size", ini: { memory_limit: "lots", upload_max_filesize: "big" } },
  ])("stay silent for $name", async ({ ini }) => {
    expect(await findings(ini === undefined ? {} : { ini })).toEqual([]);
  });

  test("report both findings when both limits are too low", async () => {
    expect(
      await findings({ ini: { upload_max_filesize: "3G", post_max_size: "2G", memory_limit: "1G" } }),
    ).toEqual([
      ["ini.post_max_size", UPLOAD],
      ["ini.memory_limit", POST],
    ]);
  });

  test.each(["php:8.4-fpm-bookworm", "docker.io/library/php:8.4-fpm-alpine"])(
    "compare with PHP's own defaults on the official image %s, which has no Lando baseline",
    async (image) => {
      expect(await findings({ via: "fpm", image, ini: { memory_limit: "64M" } })).toEqual([]);
      expect(await findings({ via: "fpm", image, ini: { upload_max_filesize: "64M" } })).toEqual([
        ["ini.upload_max_filesize", UPLOAD],
      ]);
    },
  );

  test.each([{ image: "ghcr.io/acme/php:8.4" }, { build: { context: "." } }])(
    "compare only limits ini sets on %j, whose own limits Lando does not know",
    async (runtime) => {
      expect(await findings({ ...runtime, ini: { upload_max_filesize: "64M" } })).toEqual([]);
      expect(
        await findings({ ...runtime, ini: { upload_max_filesize: "300M", post_max_size: "256M" } }),
      ).toEqual([["ini.post_max_size", UPLOAD]]);
    },
  );

  test.each([
    { name: "the upload limit", ini: { upload_max_filesize: "256M" } },
    { name: "the post limit", ini: { post_max_size: "1G" } },
    { name: "the memory limit", ini: { memory_limit: "64M" } },
  ])(
    "stay silent when ini sets only $name, because configFiles.php can set the other one",
    async ({ ini }) => {
      const configFiles = { php: "./config/php.ini" };
      expect(await findings({ configFiles, ini })).toEqual([]);
      expect(await findings({ via: "fpm", image: "php:8.4-fpm-bookworm", configFiles, ini })).toEqual([]);
    },
  );

  test("still compare two limits ini sets beside a configFiles.php", async () => {
    const ini = { upload_max_filesize: "300M", post_max_size: "256M" };
    expect(await findings({ configFiles: { php: "./config/php.ini" }, ini })).toEqual([
      ["ini.post_max_size", UPLOAD],
    ]);
  });

  test("stay silent for a CLI service, which receives no uploads", async () => {
    expect(await findings({ via: "cli", ini: { memory_limit: "64M" } })).toEqual([]);
  });

  test("name both values and a repair", async () => {
    const [warning] = await warnings({ ini: { upload_max_filesize: "256M" } });
    expect(warning?.message).toContain("128M");
    expect(warning?.message).toContain("256M");
    expect(warning?.suggestion).toContain("post_max_size");
  });
});
