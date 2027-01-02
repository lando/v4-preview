#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Schema } from "effect";
import { type MaintenanceFetch, fetchWithRetry, sha256Hex } from "./_maintenance-http.ts";
import {
  archiveUrl,
  digest,
  manifestPath,
  maxBytes,
  member,
  parsePin,
  pinPath,
  renderManifest,
  stableVersion,
} from "./docker-cli-pin.ts";

// Docker Official Images publishes the archive digest independently of download.docker.com.
const catalog = "https://raw.githubusercontent.com/docker-library/docker/master/versions.json";
const decodeRelease = Schema.decodeUnknownSync(
  Schema.Struct({
    "29": Schema.Struct({
      version: stableVersion,
      arches: Schema.Struct({
        "windows-amd64": Schema.Struct({ dockerUrl: Schema.String, dockerSha256: digest }),
      }),
    }),
  }),
);

const inspectMember = async (archive: Uint8Array) => {
  const dir = await mkdtemp(join(tmpdir(), "lando-docker-cli-"));
  try {
    const path = join(dir, "docker.zip");
    await Bun.write(path, archive);
    // Read only the named file to stdout. Never unpack paths or run downloaded code.
    const options = { timeout: 30_000, stdio: "pipe" as const, env: { PATH: process.env.PATH } };
    const names = execFileSync("unzip", ["-Z1", path], { ...options, maxBuffer: 1024 * 1024 })
      .toString()
      .split(/\r?\n/u);
    if (names.filter((name) => name === member).length !== 1) throw new Error(`Expected one ${member}.`);
    const bytes = execFileSync("unzip", ["-p", path, member], { ...options, maxBuffer: maxBytes });
    const offset = bytes.length >= 64 ? bytes.readUInt32LE(0x3c) : 0;
    if (
      offset < 64 ||
      bytes.readUInt16LE(0) !== 0x5a4d ||
      offset + 26 > bytes.length ||
      bytes.readUInt32LE(offset) !== 0x4550 ||
      bytes.readUInt16LE(offset + 4) !== 0x8664 ||
      (bytes.readUInt16LE(offset + 22) & 0x2002) !== 2 ||
      bytes.readUInt16LE(offset + 24) !== 0x20b
    )
      throw new Error(`${member} is not a Windows x64 executable.`);
    return { executableSha256: sha256Hex(bytes), executableSizeBytes: bytes.length };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const updateDockerCli = async (options: {
  pinPath: string;
  manifestPath: string;
  baselinePath?: string;
  request: MaintenanceFetch;
}) => {
  const current = parsePin(await Bun.file(options.pinPath).json());
  const baseline = options.baselinePath ? parsePin(await Bun.file(options.baselinePath).json()) : current;
  const http = {
    fetch: options.request,
    sleep: Bun.sleep,
    now: Date.now,
    deadlineMs: Date.now() + 150_000,
    redirect: "error" as const,
  };
  const response = await fetchWithRetry(catalog, http);
  if (!response.ok || response.status !== 200 || !response.text)
    throw new Error(`Docker release catalog unavailable: ${response.ok ? response.status : response.error}`);
  const { version, arches } = decodeRelease(JSON.parse(response.text))["29"];
  const { dockerUrl: url, dockerSha256: sha256 } = arches["windows-amd64"];
  if (url !== archiveUrl(version)) throw new Error("Unexpected Docker archive identity.");
  for (const pin of [current, baseline]) {
    if (Bun.semver.order(version, pin.version) < 0)
      throw new Error(`Refusing Docker CLI downgrade from ${pin.version} to ${version}.`);
    if (version === pin.version && sha256 !== pin.sha256)
      throw new Error(`Docker CLI ${version} digest changed.`);
  }
  let next = baseline;
  if (version !== baseline.version) {
    const download = await fetchWithRetry(url, { ...http, readBody: "bytes", timeoutMs: 60_000, maxBytes });
    if (!download.ok || download.status !== 200 || !download.bytes)
      throw new Error(`Docker ZIP unavailable: ${download.ok ? download.status : download.error}`);
    const sizeBytes = download.bytes.length;
    const length = download.headers.get("content-length");
    if ((length !== null && length !== String(sizeBytes)) || sha256Hex(download.bytes) !== sha256)
      throw new Error("Docker ZIP length or SHA-256 mismatch.");
    next = parsePin({ version, url, sha256, sizeBytes, member, ...(await inspectMember(download.bytes)) });
  }
  const manifest = renderManifest(next);
  if (current.version === version) {
    if (!isDeepStrictEqual(next, current) || (await Bun.file(options.manifestPath).text()) !== manifest)
      throw new Error("Docker CLI pin and generated manifest disagree with the verified release.");
  } else {
    // Publish the authoritative input last. A failed pin replacement must leave
    // ordinary offline generation and the checked-in manifest in agreement.
    const pinText = `${JSON.stringify(next, null, 2)}\n`;
    const previousManifest = await Bun.file(options.manifestPath).bytes();
    await writeFileAtomic(options.manifestPath, manifest);
    try {
      await writeFileAtomic(options.pinPath, pinText);
    } catch (error) {
      // A directory sync error can follow a successful rename.
      const installed = await Bun.file(options.pinPath)
        .text()
        .catch(() => undefined);
      if (installed !== pinText) await writeFileAtomic(options.manifestPath, previousManifest);
      throw error;
    }
  }
  return [
    version === baseline.version
      ? `The stable Windows x64 catalog matches the Docker CLI ${version} pin. No archive downloaded.`
      : `Windows x64 private Mutagen transport: Docker CLI ${baseline.version} → ${version}.`,
    `[Docker Official Images catalog](${catalog}) · [Stable ZIP](${url})`,
    `- ZIP: ${next.sizeBytes} bytes, SHA-256 \`${sha256}\``,
    `- \`${member}\`: ${next.executableSizeBytes} bytes, SHA-256 \`${next.executableSha256}\``,
    "Review the Windows x64 native app lifecycle check before merging.",
  ].join("\n");
};

if (import.meta.main) {
  const [baselinePath, ...extra] = Bun.argv.slice(2);
  if (extra.length) throw new Error("Usage: bun run update:docker-cli [baseline.json]");
  console.log(
    await updateDockerCli({
      pinPath,
      manifestPath,
      request: fetch,
      ...(baselinePath ? { baselinePath } : {}),
    }),
  );
}
