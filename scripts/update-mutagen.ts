#!/usr/bin/env bun
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Schema } from "effect";
import {
  type MaintenanceFetch,
  fetchWithRetry,
  isRedirectStatus,
  sha256Hex,
  validateSafeHttpsUrl,
} from "./_maintenance-http.ts";
import { verifyMutagenArchive } from "./mutagen-archive.ts";
import {
  GUEST_AGENTS,
  HOST_TARGETS,
  archiveUrl,
  manifestPath,
  maxArchiveBytes,
  parsePin,
  pinPath,
  renderManifest,
  stableVersion,
} from "./mutagen-pin.ts";

const repository = "mutagen-io/mutagen";
const latest = `https://api.github.com/repos/${repository}/releases/latest`;
const decodeRelease = Schema.decodeUnknownSync(
  Schema.Struct({
    tag_name: stableVersion,
    draft: Schema.Literal(false),
    prerelease: Schema.Literal(false),
    assets: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        browser_download_url: Schema.String,
        size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
        digest: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
);

const parseChecksums = (text: string) => {
  const sums = new Map<string, string>();
  for (const line of text.trimEnd().split(/\r?\n/u)) {
    const [, digest, name] = /^([0-9a-f]{64}) [ *](\S+)$/u.exec(line) ?? [];
    if (!digest || !name || sums.has(name)) throw new Error("Invalid or duplicate Mutagen SHA256SUMS entry.");
    sums.set(name, digest);
  }
  return sums;
};

export const updateMutagen = async (options: {
  pinPath: string;
  manifestPath: string;
  baselinePath?: string;
  request: MaintenanceFetch;
  verifyCurrent?: boolean;
}) => {
  const current = parsePin(await Bun.file(options.pinPath).json());
  const baseline = options.baselinePath ? parsePin(await Bun.file(options.baselinePath).json()) : current;
  const previous = await Bun.file(options.manifestPath).text();
  if (previous !== renderManifest(current)) throw new Error("Mutagen pin and generated manifest disagree.");

  const http = {
    fetch: options.request,
    sleep: Bun.sleep,
    now: Date.now,
    deadlineMs: Date.now() + 8 * 60_000,
  };
  const metadata = await fetchWithRetry(latest, { ...http, redirect: "error" });
  if (!metadata.ok || metadata.status !== 200 || !metadata.text)
    throw new Error("Mutagen latest stable release unavailable.");
  const release = decodeRelease(JSON.parse(metadata.text));
  const version = release.tag_name;
  for (const pin of [current, baseline]) {
    if (Bun.semver.order(version, pin.version) < 0)
      throw new Error(`Refusing Mutagen downgrade from ${pin.version} to ${version}.`);
  }
  if (options.verifyCurrent && current.version !== version)
    throw new Error(`Latest stable Mutagen ${version} differs from ${current.version}.`);

  const asset = (url: string, limit: number) => {
    const name = url.slice(url.lastIndexOf("/") + 1);
    const [entry, duplicate] = release.assets.filter((a) => a.name === name);
    if (!entry || duplicate || entry.browser_download_url !== url || entry.size > limit)
      throw new Error(`Missing or invalid Mutagen asset: ${name}`);
    return entry;
  };
  // Release assets redirect to short-lived, signed GitHub storage URLs. Keep those out of reports.
  const download = async (entry: (typeof release.assets)[number]) => {
    const request = { ...http, readBody: "bytes" as const, timeoutMs: 90_000, maxBytes: entry.size };
    let result = await fetchWithRetry(entry.browser_download_url, { ...request, redirect: "manual" });
    if (!result.ok && result.status && isRedirectStatus(result.status)) {
      const target = validateSafeHttpsUrl(result.headers?.get("location") ?? null);
      if (target?.hostname !== "release-assets.githubusercontent.com")
        throw new Error(`Unexpected redirect for ${entry.name}.`);
      result = await fetchWithRetry(target.href, { ...request, redirect: "error" });
    }
    if (!result.ok || result.status !== 200 || result.bytes?.length !== entry.size)
      throw new Error(`Download failed or size mismatch for ${entry.name}.`);
    if (entry.digest != null && entry.digest !== `sha256:${sha256Hex(result.bytes)}`)
      throw new Error(`GitHub digest mismatch for ${entry.name}.`);
    return result.bytes;
  };

  const checksumsUrl = `https://github.com/${repository}/releases/download/${version}/SHA256SUMS`;
  const sums = parseChecksums(new TextDecoder().decode(await download(asset(checksumsUrl, 1024 * 1024))));
  const targets = HOST_TARGETS.map((host) => {
    const entry = asset(archiveUrl(version, host.slug, host.ext), maxArchiveBytes);
    const sha256 = sums.get(entry.name);
    if (!sha256) throw new Error(`Missing checksum for ${entry.name}.`);
    if (entry.digest != null && entry.digest !== `sha256:${sha256}`)
      throw new Error(`GitHub digest disagrees with SHA256SUMS for ${entry.name}.`);
    return { host, entry, sha256 };
  });
  const next = parsePin({
    version,
    archives: Object.fromEntries(
      targets.map(({ host, entry, sha256 }) => [host.slug, { sha256, sizeBytes: entry.size }]),
    ),
  });
  for (const pin of [current, baseline]) {
    if (pin.version === version && !isDeepStrictEqual(pin, next))
      throw new Error(`Mutagen ${version} checksums or sizes changed.`);
  }
  const verify = options.verifyCurrent || version !== current.version || version !== baseline.version;
  if (verify) {
    for (const { host, entry, sha256 } of targets) {
      const bytes = await download(entry);
      if (sha256Hex(bytes) !== sha256) throw new Error(`SHA-256 mismatch for ${entry.name}.`);
      await verifyMutagenArchive(bytes, host);
    }
  }
  if (current.version !== version) {
    const pinText = `${JSON.stringify(next, null, 2)}\n`;
    // A directory sync can fail after rename. Restore the old mirror unless the pin was installed.
    try {
      await writeFileAtomic(options.manifestPath, renderManifest(next));
      await writeFileAtomic(options.pinPath, pinText);
    } catch (error) {
      if (
        (await Bun.file(options.pinPath)
          .text()
          .catch(() => undefined)) !== pinText
      )
        await writeFileAtomic(options.manifestPath, previous);
      throw error;
    }
  }
  return [
    version === baseline.version
      ? `Mutagen ${version} is current.`
      : `Mutagen ${baseline.version} → ${version}.`,
    verify
      ? `Verified archive sizes, checksums, CLI and agent bundle members, and nested agent members (${GUEST_AGENTS.map((a) => a.member).join(", ")}).`
      : "Release metadata matches the pin. No host archives downloaded.",
    `[Upstream SHA256SUMS](${checksumsUrl})`,
    ...targets.map(
      ({ entry, sha256 }) =>
        `- [${entry.name}](${entry.browser_download_url}) · ${entry.size} bytes · \`${sha256}\``,
    ),
  ].join("\n");
};

if (import.meta.main) {
  const [arg, ...extra] = Bun.argv.slice(2);
  if (extra.length || (arg?.startsWith("-") && arg !== "--verify-current"))
    throw new Error("Usage: bun run update:mutagen [--verify-current | baseline.json]");
  console.log(
    await updateMutagen({
      pinPath,
      manifestPath,
      request: fetch,
      ...(arg === "--verify-current" ? { verifyCurrent: true } : arg ? { baselinePath: arg } : {}),
    }),
  );
}
