import { describe, expect, test } from "bun:test";

import { UpdateManifestSchema } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const hex = "a".repeat(64);

const decodeManifest = (manifest: unknown) =>
  Schema.decodeUnknownResult(UpdateManifestSchema)(manifest, { onExcessProperty: "error" });

const validManifest = {
  channel: "next",
  latest: "4.2.0",
  released: "2026-06-17T00:00:00.000Z",
  minimum: "4.0.0",
  binaries: {
    "darwin-x64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-darwin-x64",
      sha256: hex,
      size: 1,
    },
    "darwin-arm64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-darwin-arm64",
      sha256: hex,
      size: 1,
    },
    "linux-x64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-linux-x64",
      sha256: hex,
      size: 1,
    },
    "linux-arm64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-linux-arm64",
      sha256: hex,
      size: 1,
    },
    "windows-x64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-windows-x64.exe",
      sha256: hex,
      size: 1,
    },
    "windows-arm64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-windows-arm64.exe",
      sha256: "b".repeat(64),
      size: 2,
    },
  },
  notes: "https://github.com/lando/lando/releases/tag/v4.2.0",
};

describe("UpdateManifestSchema", () => {
  test("decodes a manifest with per-platform digests and sizes", () => {
    const decoded = decodeManifest(validManifest);

    expect(decoded).toMatchObject({
      _tag: "Success",
      success: {
        channel: "next",
        binaries: {
          "linux-x64": { sha256: hex, size: 1 },
          "windows-arm64": validManifest.binaries["windows-arm64"],
        },
      },
    });
  });

  test("rejects an unsupported channel", () => {
    const decoded = decodeManifest({ ...validManifest, channel: "beta" });

    expect(Result.isFailure(decoded)).toBe(true);
  });

  test("rejects insecure artifact URLs and missing platform entries", () => {
    const insecure = structuredClone(validManifest);
    insecure.binaries["linux-x64"].url = "http://example.test/lando-linux-x64";
    const withoutWindows = structuredClone(validManifest);
    Reflect.deleteProperty(withoutWindows.binaries, "windows-x64");
    const withoutWindowsArm = structuredClone(validManifest);
    Reflect.deleteProperty(withoutWindowsArm.binaries, "windows-arm64");

    expect(Result.isFailure(decodeManifest(insecure))).toBe(true);
    expect(Result.isFailure(decodeManifest(withoutWindows))).toBe(true);
    expect(Result.isFailure(decodeManifest(withoutWindowsArm))).toBe(true);
  });
});
