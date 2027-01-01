import { describe, expect, test } from "bun:test";
import { archivePython, verifyMutagenArchive } from "../../../scripts/mutagen-archive.ts";
import { GUEST_AGENTS, HOST_TARGETS } from "../../../scripts/mutagen-pin.ts";
import { makeTarGz, makeZip } from "./support/archive-fixtures.ts";

const payload = Uint8Array.of(0x61);
const agents = GUEST_AGENTS.map(({ member }) => ({ name: member, bytes: payload }));
const bundle = { name: "mutagen-agents.tar.gz", bytes: makeTarGz(agents) };
const linux = HOST_TARGETS[2];
const windows = HOST_TARGETS[4];
const linuxCli = { name: linux.cli, bytes: payload };
const tarMembers = [linuxCli, bundle];
const windowsCli = { name: windows.cli, bytes: payload };
const zipMembers = [windowsCli, bundle];
const amd64Agent = { name: GUEST_AGENTS[0].member, bytes: payload };
const otherAgents = agents.slice(1);

describe.skipIf(archivePython === null)("Mutagen archive inspection", () => {
  test("verifies flat host archives and the required nested guest members", async () => {
    for (const host of HOST_TARGETS) {
      const members = [{ name: host.cli, bytes: payload }, bundle];
      const archive = host.ext === "zip" ? makeZip(members) : makeTarGz(members);
      await verifyMutagenArchive(archive, host);
    }
    const withOtherAgent = {
      ...bundle,
      bytes: makeTarGz([...agents, { name: "freebsd_amd64", bytes: payload }]),
    };
    await verifyMutagenArchive(makeTarGz([linuxCli, withOtherAgent]), linux);
  });

  test("rejects missing, duplicate, empty, and relocated guest binaries", async () => {
    for (const entries of [
      otherAgents,
      [...agents, amd64Agent],
      [{ ...amd64Agent, bytes: new Uint8Array() }, ...otherAgents],
      [{ ...amd64Agent, name: "agents/linux_amd64" }, ...otherAgents],
    ]) {
      const nested = { ...bundle, bytes: makeTarGz(entries) };
      await expect(verifyMutagenArchive(makeTarGz([linuxCli, nested]), linux)).rejects.toThrow(
        "Invalid Mutagen archive",
      );
    }
  });

  test("rejects a duplicate host CLI and a corrupt ZIP member", async () => {
    await expect(verifyMutagenArchive(makeZip([...zipMembers, windowsCli]), windows)).rejects.toThrow(
      "Unexpected ZIP member count",
    );
    const zip = makeZip(zipMembers);
    zip[30 + windows.cli.length] = 0x62;
    await expect(verifyMutagenArchive(zip, windows)).rejects.toThrow("CRC");
  });

  test("rejects ZIP entries marked as symbolic links", async () => {
    const zip = makeZip(zipMembers);
    const view = new DataView(zip.buffer);
    const centralOffset = view.getUint32(zip.length - 6, true);
    view.setUint32(centralOffset + 38, 0xa1ff0000, true);
    await expect(verifyMutagenArchive(zip, windows)).rejects.toThrow("nonempty regular member");
  });

  test("rejects truncated and malformed TAR framing", async () => {
    const archive = makeTarGz(tarMembers);
    await expect(verifyMutagenArchive(archive.subarray(0, -1), linux)).rejects.toThrow(
      "Invalid Mutagen archive",
    );
    const tar = Bun.gunzipSync(new Uint8Array(archive));
    await expect(verifyMutagenArchive(Bun.gzipSync(tar.subarray(0, -512)), linux)).rejects.toThrow(
      "Missing TAR end-of-archive",
    );
    tar[0] = 0;
    await expect(verifyMutagenArchive(Bun.gzipSync(tar), linux)).rejects.toThrow("Invalid Mutagen archive");
  });

  const updateTarChecksum = (tar: Uint8Array): void => {
    tar.fill(0x20, 148, 156);
    const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
    tar.set(new TextEncoder().encode(`${checksum.toString(8).padStart(6, "0")}\0 `), 148);
  };

  test("rejects TAR entries marked as links", async () => {
    const tar = Bun.gunzipSync(new Uint8Array(makeTarGz(tarMembers)));
    tar[156] = 0x32;
    updateTarChecksum(tar);
    await expect(verifyMutagenArchive(Bun.gzipSync(tar), linux)).rejects.toThrow("nonempty regular member");
  });

  test("rejects base-256 TAR sizes unsupported by the runtime selector", async () => {
    const tar = Bun.gunzipSync(new Uint8Array(makeTarGz(tarMembers)));
    tar.fill(0, 124, 136);
    tar[124] = 0x80;
    tar[135] = 1;
    updateTarChecksum(tar);
    await expect(verifyMutagenArchive(Bun.gzipSync(tar), linux)).rejects.toThrow("Unsupported TAR");
  });

  test("rejects an oversized declared TAR entry before expanding it", async () => {
    const tar = Bun.gunzipSync(new Uint8Array(makeTarGz(tarMembers)));
    tar.set(new TextEncoder().encode("04000000000 "), 124);
    updateTarChecksum(tar);
    await expect(verifyMutagenArchive(Bun.gzipSync(tar), linux)).rejects.toThrow(
      "TAR expanded size exceeds the limit",
    );
  });
});
