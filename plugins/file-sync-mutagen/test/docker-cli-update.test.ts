import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { MaintenanceFetch } from "../../../scripts/_maintenance-http.ts";
import { updateDockerCli } from "../../../scripts/update-docker-cli.ts";
import current from "../src/docker-cli-pin.json" with { type: "json" };
import { makeZip } from "./support/archive-fixtures.ts";

const index = "https://raw.githubusercontent.com/docker-library/docker/master/versions.json";
const version = `29.${Number(current.version.split(".")[1]) + 1}.0`;
const url = `https://download.docker.com/win/static/stable/x86_64/docker-${version}.zip`;
const member = "docker/docker.exe";
const sha = (bytes: Uint8Array) => Bun.CryptoHasher.hash("sha256", bytes, "hex");
const executable = (machine = 0x8664) => {
  const bytes = Buffer.alloc(512);
  bytes.write("MZ");
  bytes.writeUInt32LE(128, 0x3c);
  bytes.write("PE\0\0", 128);
  bytes.writeUInt16LE(machine, 132);
  bytes.writeUInt16LE(2, 150);
  bytes.writeUInt16LE(0x20b, 152);
  return bytes;
};
const cli = { name: member, bytes: executable() };
const archive = new Uint8Array(makeZip([cli]));
const release = (dockerUrl = url, dockerSha256 = sha(archive), tag = version) => ({
  "29": { version: tag, arches: { "windows-amd64": { dockerUrl, dockerSha256 } } },
});

const fixture = async (
  metadata: unknown,
  download: Response,
  check: (
    options: {
      pinPath: string;
      manifestPath: string;
      request: MaintenanceFetch;
    },
    calls: string[],
  ) => Promise<void>,
) => {
  const dir = await mkdtemp(join(tmpdir(), "docker-cli-update-"));
  try {
    const pinPath = join(dir, "pin.json");
    const manifestPath = join(dir, "manifest.json");
    const calls: string[] = [];
    const request: MaintenanceFetch = async (path, init) => {
      calls.push(path);
      expect(init.redirect).toBe("error");
      return path === index ? Response.json(metadata) : download.clone();
    };
    await Bun.write(pinPath, `\n${JSON.stringify(current)}\n`);
    await Bun.write(manifestPath, Bun.file(join(import.meta.dir, "../docker-cli-versions.json")));
    await check({ pinPath, manifestPath, request }, calls);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const contents = ({ pinPath, manifestPath }: { pinPath: string; manifestPath: string }) =>
  Promise.all([Bun.file(pinPath).text(), Bun.file(manifestPath).text()]);

test("updates both fingerprints and the private Windows x64 manifest from the verified ZIP", async () => {
  await fixture(release(), new Response(archive), async (options, calls) => {
    const report = await updateDockerCli(options);
    expect(report).toContain(sha(archive));
    expect(report).toContain(sha(cli.bytes));
    expect(calls).toEqual([index, url]);
    const artifact = { url, sha256: sha(archive), sizeBytes: archive.length, member };
    expect(await Bun.file(options.pinPath).json()).toMatchObject({
      version,
      ...artifact,
      executableSha256: sha(cli.bytes),
      executableSizeBytes: cli.bytes.length,
    });
    expect(await Bun.file(options.manifestPath).json()).toEqual({
      schemaVersion: 1,
      toolVersion: version,
      artifacts: { "win32-x64": { ...artifact, archive: "zip", installName: "mutagen-docker/docker.exe" } },
    });
  });
});

test("a failed pin replacement restores the previous manifest", async () => {
  await fixture(release(), new Response(archive), async (options) => {
    const before = await Bun.file(options.manifestPath).text();
    const request: MaintenanceFetch = async (path, init) => {
      if (path === url) {
        await rename(options.pinPath, `${options.pinPath}.saved`);
        await mkdir(options.pinPath);
      }
      return options.request(path, init);
    };
    await expect(updateDockerCli({ ...options, request })).rejects.toThrow();
    expect(await Bun.file(options.manifestPath).text()).toBe(before);
  });
});

test("current metadata skips the archive request and preserves both files byte for byte", async () => {
  await fixture(
    release(current.url, current.sha256, current.version),
    new Response(null),
    async (options, calls) => {
      const before = await contents(options);
      await updateDockerCli(options);
      expect(calls).toEqual([index]);
      expect(await contents(options)).toEqual(before);
    },
  );
});

test("an older proposal cannot replace a main release whose archive digest changed", async () => {
  await fixture(release(), new Response(archive), async (options, calls) => {
    const baselinePath = join(dirname(options.pinPath), "baseline.json");
    await Bun.write(baselinePath, JSON.stringify({ ...current, url, version, sha256: "0".repeat(64) }));
    const before = await contents(options);
    await expect(updateDockerCli({ ...options, baselinePath })).rejects.toThrow(/digest changed/);
    expect(calls).toEqual([index]);
    expect(await contents(options)).toEqual(before);
  });
});

test("a pending proposal must match the downloaded executable before publication", async () => {
  await fixture(release(), new Response(archive), async (options, calls) => {
    const baselinePath = join(dirname(options.pinPath), "baseline.json");
    await Bun.write(baselinePath, JSON.stringify(current));
    await updateDockerCli(options);
    const pending = await Bun.file(options.pinPath).text();
    await Bun.write(options.pinPath, pending.replace(sha(cli.bytes), "0".repeat(64)));
    const before = await contents(options);
    await expect(updateDockerCli({ ...options, baselinePath })).rejects.toThrow(/disagree/);
    expect(calls).toEqual([index, url, index, url]);
    expect(await contents(options)).toEqual(before);
  });
});

test.each([
  ["same version with a changed digest", release(current.url, sha(archive), current.version)],
  ["older stable release", release(current.url.replace(current.version, "29.0.0"), sha(archive), "29.0.0")],
  ["prerelease", release(url.replace(version, `${version}-rc.1`), sha(archive), `${version}-rc.1`)],
  ["missing Windows artifact", { "29": { version, arches: {} } }],
  ["wrong host", release(url.replace("download.docker.com", "example.invalid"))],
  ["another version's URL", release(current.url)],
] as const)("rejects %s before downloading and preserves both files", async (_, metadata) => {
  await fixture(metadata, new Response(archive), async (options, calls) => {
    const before = await contents(options);
    await expect(updateDockerCli(options)).rejects.toThrow();
    expect(calls).toEqual([index]);
    expect(await contents(options)).toEqual(before);
  });
});

const download = (bytes: Uint8Array, status = 200, digest = sha(bytes), length = bytes.length) =>
  [
    release(url, digest),
    new Response(new Uint8Array(bytes), { status, headers: { "content-length": String(length) } }),
  ] as const;

test.each([
  ["missing archive", ...download(archive, 404)],
  ["partial response", ...download(archive, 206)],
  ["wrong archive checksum", ...download(archive, 200, "0".repeat(64))],
  ["wrong archive length", ...download(archive, 200, sha(archive), archive.length + 1)],
  ["invalid ZIP", ...download(Buffer.from("invalid"))],
  ["missing CLI", ...download(makeZip([{ ...cli, name: "docker/dockerd.exe" }]))],
  ["duplicate CLI", ...download(makeZip([cli, cli]))],
  ["invalid executable", ...download(makeZip([{ ...cli, bytes: Buffer.from("MZ") }]))],
  ["ARM64 executable", ...download(makeZip([{ ...cli, bytes: executable(0xaa64) }]))],
] as const)("rejects %s and preserves both files", async (_, metadata, response) => {
  await fixture(metadata, response, async (options, calls) => {
    const before = await contents(options);
    await expect(updateDockerCli(options)).rejects.toThrow();
    expect(calls).toEqual([index, url]);
    expect(await contents(options)).toEqual(before);
  });
});
