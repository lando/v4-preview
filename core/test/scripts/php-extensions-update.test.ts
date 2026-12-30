import { describe, expect, test } from "bun:test";
import type { ReleaseFetch } from "../../../scripts/pecl-release.ts";
import {
  type PhpExtensionPins,
  changedPhpExtensionPins,
  peclTarballUrl,
} from "../../../scripts/php-extension-pins.ts";
import { renderPhpExtensionsReport } from "../../../scripts/report-php-extensions-update.ts";
import { refreshPhpExtensionPins } from "../../../scripts/update-php-extensions.ts";

const empty: PhpExtensionPins = { schemaVersion: 1, extensions: {}, broken: {} };

interface Release {
  readonly version: string;
  readonly stability?: string;
  readonly min?: string;
  readonly max?: string;
  /** Served instead of a tarball. */
  readonly body?: string;
}

const tarball = ({ min = "7.0.0", max }: Release) =>
  new Bun.Archive(
    {
      "package.xml": `<package><dependencies><required><php><min>${min}</min>${max === undefined ? "" : `<max>${max}</max>`}</php></required></dependencies></package>`,
    },
    { compress: "gzip" },
  ).blob();

/** PECL with the given releases of some extensions and none of any other. */
const pecl = async (packages: Readonly<Record<string, ReadonlyArray<Release>>>): Promise<ReleaseFetch> => {
  const responses = new Map<string, Blob | string>();
  for (const [name, releases] of Object.entries(packages)) {
    responses.set(
      `https://pecl.php.net/rest/r/${name}/allreleases.xml`,
      `<a xmlns="http://pear.php.net/dtd/rest.allreleases"><p>${name}</p>${releases
        .map(({ version, stability = "stable" }) => `<r><v>${version}</v><s>${stability}</s></r>`)
        .join("")}</a>`,
    );
    for (const release of releases) {
      responses.set(peclTarballUrl(name, release.version), release.body ?? (await tarball(release)));
    }
  }
  return async (url) => {
    const body = responses.get(url);
    if (body !== undefined) return new Response(body);
    return url.endsWith("/allreleases.xml") ? new Response("<a></a>") : new Response(null, { status: 404 });
  };
};

const versions = (pins: PhpExtensionPins, name: string) =>
  Object.fromEntries(
    (pins.extensions[name] ?? []).flatMap(({ version, php }) => php.map((line) => [line, version])),
  );

describe("PHP extension pin updates", () => {
  test("pick the newest release PECL calls stable whose PHP range allows the version", async () => {
    // Given
    const request = await pecl({
      redis: [
        { version: "7.0.0RC1", stability: "beta" },
        { version: "6.3.0", min: "8.3.0" },
        { version: "6.2.10", max: "8.5.99" },
        { version: "6.2.9" },
      ],
      igbinary: [{ version: "3.2.17RC1" }, { version: "3.2.16" }],
    });
    // When
    const pins = await refreshPhpExtensionPins(empty, { request });
    // Then
    expect(versions(pins, "redis")).toEqual({
      "8.1": "6.2.10",
      "8.2": "6.2.10",
      "8.3": "6.3.0",
      "8.4": "6.3.0",
      "8.5": "6.3.0",
      "8.6": "6.3.0",
    });
    expect(versions(pins, "igbinary")["8.6"]).toBe("3.2.17RC1");
    expect(pins.extensions.redis?.[0]?.sha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  test("pin an extension only where PHP's own source lacks it", async () => {
    // Given / When
    const request = await pecl({ imap: [{ version: "1.0.3" }], soap: [{ version: "1.0.0" }] });
    const pins = await refreshPhpExtensionPins(empty, { request });
    // Then
    expect(versions(pins, "imap")).toEqual({ "8.4": "1.0.3", "8.5": "1.0.3", "8.6": "1.0.3" });
    expect(pins.extensions.soap).toBeUndefined();
  });

  test("leave a release a review ruled out alone until there is a newer one", async () => {
    // Given
    const broken = { ...empty, broken: { pcov: { "8.6": "1.0.12" } } };
    // When
    const same = await refreshPhpExtensionPins(broken, {
      request: await pecl({ pcov: [{ version: "1.0.12" }, { version: "1.0.11" }] }),
    });
    const newer = await refreshPhpExtensionPins(broken, {
      request: await pecl({ pcov: [{ version: "1.0.13" }, { version: "1.0.12" }] }),
    });
    // Then
    expect(versions(same, "pcov")).toMatchObject({ "8.5": "1.0.12" });
    expect(versions(same, "pcov")["8.6"]).toBeUndefined();
    expect(versions(newer, "pcov")["8.6"]).toBe("1.0.13");
    expect(same.broken).toEqual(broken.broken);
  });

  test("keep a pin when PECL withdraws the release from its list", async () => {
    // Given
    const withRelease = await pecl({ apcu: [{ version: "5.2.0" }, { version: "5.1.0" }] });
    const pins = await refreshPhpExtensionPins(empty, { request: withRelease });
    // When
    const next = await refreshPhpExtensionPins(pins, {
      request: async (url) =>
        url.endsWith("/apcu/allreleases.xml")
          ? new Response("<a><r><v>5.1.0</v><s>stable</s></r></a>")
          : withRelease(url),
    });
    // Then
    expect(next).toEqual(pins);
  });

  test("skip an unreadable candidate with a warning and take the next one", async () => {
    // Given
    const warnings: string[] = [];
    const request = await pecl({ yaml: [{ version: "2.4.0", body: "not a tarball" }, { version: "2.3.0" }] });
    // When
    const pins = await refreshPhpExtensionPins(empty, { request, warn: (line) => warnings.push(line) });
    // Then
    expect(versions(pins, "yaml")["8.3"]).toBe("2.3.0");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(peclTarballUrl("yaml", "2.4.0"));
  });

  test("keep an extension's pins when its release list cannot be read, and still update the others", async () => {
    // Given
    const before = await pecl({ redis: [{ version: "6.2.0" }], yaml: [{ version: "2.3.0" }] });
    const pins = await refreshPhpExtensionPins(empty, { request: before });
    const after = await pecl({
      redis: [{ version: "6.3.0" }, { version: "6.2.0" }],
      yaml: [{ version: "2.4.0" }, { version: "2.3.0" }],
    });
    const warnings: string[] = [];
    // When
    const next = await refreshPhpExtensionPins(pins, {
      request: async (url) =>
        url.endsWith("/redis/allreleases.xml") ? new Response(null, { status: 503 }) : after(url),
      warn: (line) => warnings.push(line),
    });
    // Then
    expect(versions(next, "redis")["8.3"]).toBe("6.2.0");
    expect(versions(next, "yaml")["8.3"]).toBe("2.4.0");
    expect(warnings).toEqual([expect.stringMatching(/redis.*HTTP 503/u)]);
  });

  test("keep two yaml 2.3.0 pins that differ by tarball until PECL has a newer release", async () => {
    const githubUrl =
      "https://github.com/php/pecl-file_formats-yaml/archive/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tar.gz";
    const peclUrl = peclTarballUrl("yaml", "2.3.0");
    const githubBody = await tarball({ version: "2.3.0", min: "8.6.0" });
    const peclBody = await tarball({ version: "2.3.0", min: "7.0.0" });
    const githubSha = Bun.CryptoHasher.hash("sha256", await githubBody.arrayBuffer(), "hex");
    const peclSha = Bun.CryptoHasher.hash("sha256", await peclBody.arrayBuffer(), "hex");
    const previous: PhpExtensionPins = {
      ...empty,
      extensions: {
        yaml: [
          { version: "2.3.0", sha256: peclSha, url: peclUrl, php: ["8.1", "8.2", "8.3", "8.4", "8.5"] },
          {
            version: "2.3.0",
            sha256: githubSha,
            url: githubUrl,
            stripRoot: true,
            comment: "GitHub generated archives are not checksum-stable.",
            php: ["8.6"],
          },
        ],
      },
    };
    const overlay =
      (base: ReleaseFetch): ReleaseFetch =>
      async (url, init) => {
        if (url === githubUrl) return new Response(githubBody);
        if (url === peclUrl) return new Response(peclBody);
        return base(url, init);
      };
    const same = await refreshPhpExtensionPins(previous, {
      request: overlay(await pecl({ yaml: [{ version: "2.3.0" }] })),
    });
    const upgraded = await refreshPhpExtensionPins(previous, {
      request: overlay(await pecl({ yaml: [{ version: "2.4.0" }, { version: "2.3.0" }] })),
    });
    expect(same.extensions.yaml).toEqual(previous.extensions.yaml);
    expect(versions(upgraded, "yaml")).toEqual({
      "8.1": "2.4.0",
      "8.2": "2.4.0",
      "8.3": "2.4.0",
      "8.4": "2.4.0",
      "8.5": "2.4.0",
      "8.6": "2.4.0",
    });
    expect(upgraded.extensions.yaml?.some((pin) => pin.stripRoot === true)).toBe(false);
    expect(upgraded.extensions.yaml?.some((pin) => pin.url === githubUrl)).toBe(false);
  });

  test("fail when no release list can be read", async () => {
    // Given / When
    const refreshed = refreshPhpExtensionPins(empty, {
      request: async () => new Response(null, { status: 503 }),
      warn: () => {},
    });
    // Then
    await expect(refreshed).rejects.toThrow("HTTP 503");
  });

  test.each(["previous", "baseline"] as const)(
    "fail when a %s pin no longer has the reviewed bytes",
    async (role) => {
      // Given
      const url = peclTarballUrl("yaml", "2.3.0");
      const pins: PhpExtensionPins = {
        ...empty,
        extensions: { yaml: [{ version: "2.3.0", url, sha256: "0".repeat(64), php: ["8.3"] }] },
      };
      const request = await pecl({ yaml: [{ version: "2.3.0" }] });
      // When
      const refreshed =
        role === "previous"
          ? refreshPhpExtensionPins(pins, { request })
          : refreshPhpExtensionPins(empty, { request, baseline: pins });
      // Then
      await expect(refreshed).rejects.toThrow(`yaml 2.3.0 pin ${url}: SHA-256 mismatch`);
    },
  );
});

describe("PHP extension pin report", () => {
  test("lists only the PHP versions whose release moved", async () => {
    // Given
    const before = await refreshPhpExtensionPins(empty, {
      request: await pecl({ redis: [{ version: "6.2.0" }], yaml: [{ version: "2.3.0" }] }),
    });
    const after = await refreshPhpExtensionPins(before, {
      request: await pecl({
        redis: [{ version: "6.3.0", min: "8.5.0" }, { version: "6.2.0" }],
        yaml: [{ version: "2.3.0" }],
      }),
    });
    // When
    const changes = changedPhpExtensionPins(before, after);
    // Then
    expect(changes.map(({ name, php }) => `${php}:${name}`)).toEqual(["8.5:redis", "8.6:redis"]);
    const report = renderPhpExtensionsReport(changes);
    expect(report).toContain("PHP 8.6: was 6.2.0");
    expect(report).toContain(peclTarballUrl("redis", "6.3.0"));
    expect(report).not.toContain("8.4");
    expect(report).not.toContain("yaml");
  });

  test("lists a PHP version that gets its first release", async () => {
    // Given / When
    const after = await refreshPhpExtensionPins(empty, {
      request: await pecl({ pcov: [{ version: "1.0.13", min: "8.6.0" }] }),
    });
    // Then
    expect(renderPhpExtensionsReport(changedPhpExtensionPins(empty, after))).toContain(
      "PHP 8.6: was not available",
    );
  });
});
