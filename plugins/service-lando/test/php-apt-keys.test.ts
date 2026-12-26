import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { MARIADB_APT_KEY, MYSQL_APT_KEY, PGDG_APT_KEY } from "../src/services/php-apt-keys.ts";

const PRIMARY_KEY_TAG = 6;

/** The OpenPGP v4 fingerprint of a keyring's first packet, which must be its primary key (RFC 9580 5.5.4). */
const primaryFingerprint = (keyring: Buffer): string => {
  const header = keyring[0] ?? 0;
  // `gpg --export` writes old-format headers: tag in bits 2 to 5, length size in bits 0 and 1.
  expect((header >> 2) & 0b1111).toBe(PRIMARY_KEY_TAG);
  expect(header & 0b11).toBe(1);
  const length = keyring.readUInt16BE(1);
  const body = keyring.subarray(3, 3 + length);
  expect(body[0]).toBe(4);
  return createHash("sha1")
    .update(Buffer.from([0x99, length >> 8, length & 0xff]))
    .update(body)
    .digest("hex")
    .toUpperCase();
};

// The fingerprints each project publishes for its apt repository.
test.each([
  ["MySQL", MYSQL_APT_KEY, "BCA43417C3B485DD128EC6D4B7B3B788A8D3785C"],
  ["MariaDB", MARIADB_APT_KEY, "177F4010FE56CA3336300305F1656F24C74CD1D8"],
  ["PostgreSQL", PGDG_APT_KEY, "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8"],
])("the shipped %s keyring holds the published signing key", (_name, key, published) => {
  expect(key.fingerprint).toBe(published);
  expect(primaryFingerprint(Buffer.from(key.keyring, "base64"))).toBe(published);
});
