import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MaintenanceFetch } from "../../../scripts/_maintenance-http.ts";
import { archivePython } from "../../../scripts/mutagen-archive.ts";
import {
  GUEST_AGENTS,
  HOST_TARGETS,
  archiveUrl,
  parsePin,
  renderManifest,
} from "../../../scripts/mutagen-pin.ts";
import { updateMutagen } from "../../../scripts/update-mutagen.ts";
import { makeTarGz, makeZip } from "./support/archive-fixtures.ts";

const index = "https://api.github.com/repos/mutagen-io/mutagen/releases/latest";
const stable = "v0.18.1";
const newer = "v0.19.0";
const agentBundle = "mutagen-agents.tar.gz";
const encode = (value: string) => new TextEncoder().encode(value);

const release = (version: string, missingGuest = false) => {
  const guests = missingGuest ? GUEST_AGENTS.slice(0, -1) : GUEST_AGENTS;
  const nested = makeTarGz(guests.map(({ member }) => ({ name: member, bytes: encode(member) })));
  const archives = new Map(
    HOST_TARGETS.map(({ slug, ext, cli }) => {
      const url = archiveUrl(version, slug, ext);
      const members = [
        { name: cli, bytes: encode(`${version} ${slug}`) },
        { name: agentBundle, bytes: nested },
      ];
      const archive = ext === "zip" ? makeZip : makeTarGz;
      const bytes = new Uint8Array(archive(members));
      return [
        url,
        {
          slug,
          bytes,
          sha256: Bun.CryptoHasher.hash("sha256", bytes, "hex"),
          sizeBytes: bytes.byteLength,
        },
      ] as const;
    }),
  );
  const name = (url: string) => url.slice(url.lastIndexOf("/") + 1);
  const checksumUrl = `https://github.com/mutagen-io/mutagen/releases/download/${version}/SHA256SUMS`;
  const sums = Array.from(archives, ([url, { sha256 }]) => `${sha256}  ${name(url)}\n`).join("");
  const metadata = {
    tag_name: version,
    draft: false,
    prerelease: false,
    assets: [
      { name: "SHA256SUMS", size: sums.length, browser_download_url: checksumUrl },
      ...Array.from(archives, ([url, { sizeBytes }]) => ({
        name: name(url),
        size: sizeBytes,
        browser_download_url: url,
      })),
    ],
  };
  const pin = parsePin({
    version,
    archives: Object.fromEntries(
      Array.from(archives.values(), ({ slug, sha256, sizeBytes }) => [slug, { sha256, sizeBytes }]),
    ),
  });
  const request: MaintenanceFetch = async (url) => {
    if (url === index) return Response.json(metadata);
    if (url === checksumUrl) return new Response(sums);
    const entry = archives.get(url);
    if (entry === undefined) throw new Error(`Unexpected fixture request ${url}`);
    return new Response(entry.bytes);
  };
  return { request, checksumUrl, sums, archives, metadata, pin };
};

type Mutation = (candidate: ReturnType<typeof release>, url: string) => Response | undefined;

const paths = ({ pinPath, manifestPath }: { pinPath: string; manifestPath: string }) =>
  Promise.all([Bun.file(pinPath).text(), Bun.file(manifestPath).text()]);

const withFixture = async (
  candidate: ReturnType<typeof release>,
  check: (options: Parameters<typeof updateMutagen>[0], calls: string[]) => Promise<void>,
  { rolling = false, mutate }: { rolling?: boolean; mutate?: Mutation } = {},
) => {
  const directory = await mkdtemp(join(tmpdir(), "mutagen-update-"));
  try {
    const pinPath = join(directory, "pin.json");
    const manifestPath = join(directory, "manifest.json");
    const baselinePath = join(directory, "baseline.json");
    const baseline = release(stable).pin;
    const local = rolling ? candidate.pin : baseline;
    await Bun.write(baselinePath, JSON.stringify(baseline));
    await Bun.write(pinPath, `\n${JSON.stringify(local)}\n`);
    await Bun.write(manifestPath, renderManifest(local));
    const calls: string[] = [];
    const request: MaintenanceFetch = async (url, init) => {
      calls.push(url);
      return mutate?.(candidate, url) ?? candidate.request(url, init);
    };
    await check({ pinPath, manifestPath, baselinePath, request }, calls);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("current stable pins stay byte-for-byte unchanged without downloading host archives", async () => {
  const candidate = release(stable);
  await withFixture(candidate, async (options, calls) => {
    const before = await paths(options);
    await updateMutagen(options);
    expect(calls).toEqual([index, candidate.checksumUrl]);
    expect(await paths(options)).toEqual(before);
  });
});

test.skipIf(archivePython === null)(
  "explicit current verification downloads all five archives without changing the pin",
  async () => {
    const candidate = release(stable);
    await withFixture(candidate, async (options, calls) => {
      const before = await paths(options);
      await updateMutagen({ ...options, verifyCurrent: true });
      expect(calls.toSorted()).toEqual(
        [index, candidate.checksumUrl, ...candidate.archives.keys()].toSorted(),
      );
      expect(await paths(options)).toEqual(before);
    });
  },
);

test.skipIf(archivePython === null)(
  "a verified stable update writes all five host archives and fifteen nested guest selectors",
  async () => {
    const candidate = release(newer);
    await withFixture(candidate, async (options, calls) => {
      const report = await updateMutagen(options);
      expect(report).toContain(newer);
      expect(calls.toSorted()).toEqual(
        [index, candidate.checksumUrl, ...candidate.archives.keys()].toSorted(),
      );
      expect(await Bun.file(options.pinPath).json()).toEqual(candidate.pin);
      const manifest = await Bun.file(options.manifestPath).json();
      expect(manifest.toolVersion).toBe(newer);
      expect(Object.keys(manifest.artifacts)).toHaveLength(25);
      for (const { hostKey, slug, ext, cli } of HOST_TARGETS) {
        const url = archiveUrl(newer, slug, ext);
        const fingerprint = { url, ...candidate.pin.archives[slug], archive: ext };
        expect(manifest.artifacts[`${hostKey}/cli`]).toMatchObject({ ...fingerprint, member: cli });
        expect(manifest.artifacts[`${hostKey}/agent-bundle`]).toMatchObject({
          ...fingerprint,
          member: agentBundle,
        });
        for (const { guest, member } of GUEST_AGENTS) {
          expect(manifest.artifacts[`${hostKey}/agent/${guest}`]).toMatchObject({
            ...fingerprint,
            member: `${agentBundle}/${member}`,
          });
        }
      }
    });
  },
);

test.skipIf(archivePython === null)(
  "a rolling proposal newer than main is reverified even when its files already match",
  async () => {
    const candidate = release(newer);
    await withFixture(
      candidate,
      async (options, calls) => {
        await updateMutagen(options);
        expect(calls.toSorted()).toEqual(
          [index, candidate.checksumUrl, ...candidate.archives.keys()].toSorted(),
        );
        expect(await Bun.file(options.pinPath).json()).toEqual(candidate.pin);
      },
      { rolling: true },
    );
  },
);

const failures: ReadonlyArray<readonly [string, Mutation]> = [
  [
    "prerelease",
    ({ metadata }, url) => (url === index ? Response.json({ ...metadata, prerelease: true }) : undefined),
  ],
  [
    "absent supported asset",
    ({ metadata }, url) =>
      url === index ? Response.json({ ...metadata, assets: metadata.assets.slice(0, -1) }) : undefined,
  ],
  [
    "wrong-origin asset metadata",
    ({ metadata }, url) =>
      url === index
        ? Response.json({
            ...metadata,
            assets: metadata.assets.map((asset) => ({
              ...asset,
              browser_download_url: asset.browser_download_url.replace("github.com", "example.test"),
            })),
          })
        : undefined,
  ],
  [
    "absent supported checksum",
    ({ checksumUrl, sums }, url) =>
      url === checksumUrl ? new Response(sums.slice(sums.indexOf("\n") + 1)) : undefined,
  ],
  [
    "download failure",
    ({ archives }, url) => (archives.has(url) ? new Response(null, { status: 404 }) : undefined),
  ],
  [
    "same-size download with a mismatched checksum",
    ({ archives }, url) => {
      const entry = archives.get(url);
      return entry === undefined ? undefined : new Response(new Uint8Array(entry.sizeBytes));
    },
  ],
  [
    "truncated download",
    ({ archives }, url) => {
      const entry = archives.get(url);
      return entry === undefined ? undefined : new Response(entry.bytes.subarray(1));
    },
  ],
];

test.each(failures)("keeps both reviewed files unchanged after %s", async (_name, mutate) => {
  await withFixture(
    release(newer),
    async (options, calls) => {
      const before = await paths(options);
      await expect(updateMutagen(options)).rejects.toThrow();
      expect(await paths(options)).toEqual(before);
      expect(calls.every((url) => ["api.github.com", "github.com"].includes(new URL(url).hostname))).toBe(
        true,
      );
    },
    { mutate },
  );
});

test.skipIf(archivePython === null)(
  "matching checksum and size cannot admit an archive missing a required nested guest",
  async () => {
    await withFixture(release(newer, true), async (options) => {
      const before = await paths(options);
      await expect(updateMutagen(options)).rejects.toThrow();
      expect(await paths(options)).toEqual(before);
    });
  },
);

test("an older upstream stable release cannot roll back the reviewed pin", async () => {
  await withFixture(release("v0.18.0"), async (options) => {
    const before = await paths(options);
    await expect(updateMutagen(options)).rejects.toThrow();
    expect(await paths(options)).toEqual(before);
  });
});

test("a replaced same-tag checksum cannot change the reviewed pin", async () => {
  const candidate = release(stable);
  await withFixture(
    candidate,
    async (options, calls) => {
      const before = await paths(options);
      await expect(updateMutagen(options)).rejects.toThrow();
      expect(calls).toEqual([index, candidate.checksumUrl]);
      expect(await paths(options)).toEqual(before);
    },
    {
      mutate: ({ checksumUrl, sums }, url) =>
        url === checksumUrl ? new Response(sums.replace(/^[0-9a-f]{64}/u, "0".repeat(64))) : undefined,
    },
  );
});

test("retries a transient release lookup failure before verifying the unchanged pin", async () => {
  const candidate = release(stable);
  let firstRequest = true;
  await withFixture(
    candidate,
    async (options, calls) => {
      const before = await paths(options);
      await updateMutagen(options);
      expect(calls).toEqual([index, index, candidate.checksumUrl]);
      expect(await paths(options)).toEqual(before);
    },
    {
      mutate: (_candidate, url) => {
        if (url !== index || !firstRequest) return undefined;
        firstRequest = false;
        return new Response(null, { status: 429, headers: { "retry-after": "0" } });
      },
    },
  );
});

test("follows one official release storage redirect for the checksum file", async () => {
  const candidate = release(stable);
  const storage = "https://release-assets.githubusercontent.com/synthetic-checksums";
  await withFixture(
    candidate,
    async (options, calls) => {
      const before = await paths(options);
      await updateMutagen(options);
      expect(calls).toEqual([index, candidate.checksumUrl, storage]);
      expect(await paths(options)).toEqual(before);
    },
    {
      mutate: ({ checksumUrl, sums }, url) => {
        if (url === checksumUrl) return new Response(null, { status: 302, headers: { location: storage } });
        if (url === storage) return new Response(sums);
        return undefined;
      },
    },
  );
});

test.each([
  "https://example.test/synthetic-checksums",
  "http://release-assets.githubusercontent.com/synthetic-checksums",
  "https://user@release-assets.githubusercontent.com/synthetic-checksums",
])("stops a checksum redirect before contacting %s", async (destination) => {
  const candidate = release(stable);
  await withFixture(
    candidate,
    async (options, calls) => {
      const before = await paths(options);
      await expect(updateMutagen(options)).rejects.toThrow("Unexpected redirect");
      expect(calls).toEqual([index, candidate.checksumUrl]);
      expect(await paths(options)).toEqual(before);
    },
    {
      mutate: ({ checksumUrl }, url) =>
        url === checksumUrl
          ? new Response(null, { status: 302, headers: { location: destination } })
          : undefined,
    },
  );
});

test("a same-tag GitHub digest that contradicts SHA256SUMS prevents a no-op", async () => {
  const candidate = release(stable);
  await withFixture(
    candidate,
    async (options, calls) => {
      const before = await paths(options);
      await expect(updateMutagen(options)).rejects.toThrow("GitHub digest disagrees");
      expect(calls).toEqual([index, candidate.checksumUrl]);
      expect(await paths(options)).toEqual(before);
    },
    {
      mutate: ({ metadata }, url) =>
        url === index
          ? Response.json({
              ...metadata,
              assets: metadata.assets.map((asset) =>
                asset.name === "SHA256SUMS" ? asset : { ...asset, digest: `sha256:${"0".repeat(64)}` },
              ),
            })
          : undefined,
    },
  );
});

test.skipIf(archivePython === null)("a failed pin replacement restores the original manifest", async () => {
  await withFixture(release(newer), async (options) => {
    const before = await paths(options);
    const request: MaintenanceFetch = async (url, init) => {
      if (url === index) {
        await rename(options.pinPath, `${options.pinPath}.saved`);
        await mkdir(options.pinPath);
      }
      return options.request(url, init);
    };
    await expect(updateMutagen({ ...options, request })).rejects.toThrow();
    expect(await Bun.file(options.manifestPath).text()).toBe(before[1]);
  });
});
