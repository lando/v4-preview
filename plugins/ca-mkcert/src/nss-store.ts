import type { Database } from "bun:sqlite";
import { X509Certificate, createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { causeMessage } from "@lando/sdk/errors";

import {
  BrowserDatabaseError,
  plainTableColumns,
  readBrowserSqlite,
  scopedDatabaseFile,
} from "./browser-sqlite.ts";
import type { NssDatabase } from "./nss-databases.ts";

type TrustRecord = "trusted" | "distrusted" | "none" | "missing" | "unsigned-trust";
export type DatabaseFiles = { readonly cert9: string; readonly key4: string };

type NssContents =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly label: string;
      readonly uniqueLabel: boolean;
      readonly legacy: TrustRecord;
      readonly modern: TrustRecord;
    };

type NssFileIdentity = {
  readonly cert9Identity: string;
  readonly key4Identity: string;
};

export type ReadableNssStore = NssContents & {
  readonly files: DatabaseFiles;
  readonly identity: NssFileIdentity & { readonly saltSha256?: string };
};

export type NssStore = ReadableNssStore | { readonly kind: "unreadable"; readonly reason: string };

const CERTIFICATE = Buffer.from("00000001", "hex");
const LEGACY_TRUST = Buffer.from("ce534353", "hex");
const MODERN_TRUST = Buffer.from("0000000b", "hex");

/** Extract the original DER fields so the SQLite lookup can use NSS's indexes. */
export const certificateFields = (pem: string) => {
  const der = new X509Certificate(pem).raw;
  const tlv = (start: number) => {
    const first = der.readUInt8(start + 1);
    const count = first & 0x7f;
    const long = first >= 0x80;
    const body = start + 2 + (long ? count : 0);
    const end = body + (long ? der.readUIntBE(start + 2, count) : first);
    return { body, end, bytes: der.subarray(start, end) };
  };
  // Certificate → TBSCertificate: optional version, serial, algorithm, issuer, validity, subject.
  const tbs = tlv(tlv(0).body);
  const serial = tlv(der.readUInt8(tbs.body) === 0xa0 ? tlv(tbs.body).end : tbs.body);
  const issuer = tlv(tlv(serial.end).end);
  const subject = tlv(tlv(issuer.end).end);
  return { der, serial: serial.bytes, issuer: issuer.bytes, subject: subject.bytes };
};

type CertificateFields = ReturnType<typeof certificateFields>;
type TrustRow = {
  readonly id: unknown;
  readonly objectClass: unknown;
  readonly legacyValue: unknown;
  readonly legacyHash: unknown;
  readonly modernValue: unknown;
  readonly modernHash: unknown;
  readonly mechanism: unknown;
};

const hex = (value: unknown): string => {
  if (!(value instanceof Uint8Array)) throw new BrowserDatabaseError("Invalid NSS attribute");
  return Buffer.from(value).toString("hex");
};

const trustValue = (row: TrustRow, modern: boolean): Exclude<TrustRecord, "missing" | "unsigned-trust"> => {
  const value = hex(modern ? row.modernValue : row.legacyValue);
  if (value === (modern ? "00000002" : "ce534352")) return "trusted";
  if (value === (modern ? "00000003" : "ce53435a")) return "distrusted";
  return "none";
};

const sameBytes = (value: unknown, expected: Buffer): boolean =>
  value instanceof Uint8Array && expected.equals(value);

const passwordSalt = (keys: Database): string | undefined => {
  // item1 is NSS's global salt; item2 is the password check and is never read here.
  const rows = keys
    .query<{ salt: unknown }, []>(
      `SELECT CASE WHEN typeof(item1) = 'blob' AND length(item1) BETWEEN 1 AND 4096 THEN item1 END AS salt
       FROM metaData WHERE id = 'password' LIMIT 2`,
    )
    .all();
  const [entry] = rows;
  if (rows.length !== 1 || !(entry?.salt instanceof Uint8Array)) return undefined;
  return createHash("sha256").update(entry.salt).digest("hex");
};

const inspectContents = (cert: Database, keys: Database, root: CertificateFields): NssContents => {
  const columns = plainTableColumns(cert, "nssPublic");
  const metadata = plainTableColumns(keys, "metaData");
  if (
    !metadata.has("id") ||
    !metadata.has("item1") ||
    ["id", "a0", "a3", "a11", "a81", "a82", "a101", "ace536358", "ace5363b4"].some(
      (column) => !columns.has(column),
    )
  ) {
    throw new BrowserDatabaseError("Missing NSS database columns");
  }
  const matches = cert
    .query<{ der: unknown; label: unknown }, [Buffer, Buffer]>(
      "SELECT a11 AS der, a3 AS label FROM nssPublic WHERE a101 = ? AND a0 = ?",
    )
    .all(root.subject, CERTIFICATE)
    .filter(({ der }) => {
      if (!(der instanceof Uint8Array)) throw new BrowserDatabaseError("Invalid NSS certificate DER");
      return root.der.equals(der);
    });
  const [entry] = matches;
  if (entry === undefined) return { kind: "absent" };
  if (matches.length !== 1 || !(entry.label instanceof Uint8Array)) {
    throw new BrowserDatabaseError("The local CA does not have one readable NSS certificate entry");
  }
  const label =
    hex(entry.label) === "a5005a"
      ? ""
      : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(entry.label);
  const labelRows = cert
    .query<unknown, [Uint8Array, Buffer]>("SELECT id FROM nssPublic WHERE a3 = ? AND a0 = ? LIMIT 2")
    .all(entry.label, CERTIFICATE);
  const modernColumn = (name: "a62c" | "a635" | "a8c") => (columns.has(name) ? name : "NULL");
  const trust = cert.query<TrustRow, [Buffer, Buffer, Buffer, Buffer]>(
    `SELECT id, a0 AS objectClass, ace536358 AS legacyValue, ace5363b4 AS legacyHash,
       ${modernColumn("a62c")} AS modernValue, ${modernColumn("a635")} AS modernHash,
       ${modernColumn("a8c")} AS mechanism FROM nssPublic
     WHERE a81 = ? AND a82 = ? AND a0 IN (?, ?)`,
  );
  const signature = keys.query<{ item1: unknown }, [string]>("SELECT item1 FROM metaData WHERE id = ?");
  const records: { legacy: TrustRecord; modern: TrustRecord } = { legacy: "missing", modern: "missing" };
  for (const row of trust.iterate(root.issuer, root.serial, LEGACY_TRUST, MODERN_TRUST)) {
    const modern = sameBytes(row.objectClass, MODERN_TRUST);
    if (modern && hex(row.mechanism) !== "00000250") {
      throw new BrowserDatabaseError("Unknown NSS trust record hash mechanism");
    }
    const hash = modern ? row.modernHash : row.legacyHash;
    if (!(hash instanceof Uint8Array) || hash.byteLength !== (modern ? 32 : 20)) {
      throw new BrowserDatabaseError("Invalid NSS certificate hash");
    }
    if (
      !createHash(modern ? "sha256" : "sha1")
        .update(root.der)
        .digest()
        .equals(hash)
    )
      continue;
    const kind = modern ? "modern" : "legacy";
    if (
      records[kind] !== "missing" ||
      typeof row.id !== "number" ||
      !Number.isSafeInteger(row.id) ||
      row.id < 0 ||
      row.id > 0xffffffff
    ) {
      throw new BrowserDatabaseError("Invalid or duplicate NSS trust record");
    }
    const value = trustValue(row, modern);
    // NSS checks trust attribute signatures when logged in (automatic without a primary
    // password). With a primary password the pre-login view may trust unsigned rows; don't
    // report that as effective trust, since it can change when the browser unlocks the store.
    const attribute = modern ? "0000062c" : "ce536358";
    const signed = signature.get(`sig_cert_${row.id.toString(16).padStart(8, "0")}_${attribute}`);
    records[kind] =
      value === "trusted" && (!(signed?.item1 instanceof Uint8Array) || signed.item1.length === 0)
        ? "unsigned-trust"
        : value;
  }
  return { kind: "present", label, uniqueLabel: labelRows.length === 1, ...records };
};

export const nssDisplayText = (text: string): string => text.replace(/[`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");

export const usableNssLabel = (store: Extract<NssContents, { kind: "present" }>): boolean =>
  store.uniqueLabel && store.label.length > 0 && nssDisplayText(store.label) === store.label;

const fileIdentity = (path: string): string => {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile()) throw new BrowserDatabaseError("NSS database file is no longer regular");
  return `${file.dev}:${file.ino}`;
};

export const sameNssStoreIdentity = (a: ReadableNssStore, b: ReadableNssStore): boolean =>
  a.files.cert9 === b.files.cert9 &&
  a.files.key4 === b.files.key4 &&
  a.identity.cert9Identity === b.identity.cert9Identity &&
  a.identity.key4Identity === b.identity.key4Identity;

export const inspectNssStore = (database: NssDatabase, pem: string): NssStore => {
  try {
    const directory = realpathSync(database.dir);
    if (!database.allowed(directory)) throw new BrowserDatabaseError("Unsafe NSS database directory");
    const files = {
      cert9: scopedDatabaseFile(join(database.dir, "cert9.db"), database.allowed),
      key4: scopedDatabaseFile(join(database.dir, "key4.db"), database.allowed),
    };
    const cert9Identity = fileIdentity(files.cert9);
    const key4Identity = fileIdentity(files.key4);
    const root = certificateFields(pem);
    const { contents, saltSha256 } = readBrowserSqlite(files.cert9, (cert) =>
      readBrowserSqlite(files.key4, (keys) => ({
        contents: inspectContents(cert, keys, root),
        saltSha256: passwordSalt(keys),
      })),
    );
    if (
      realpathSync(database.dir) !== directory ||
      realpathSync(join(database.dir, "cert9.db")) !== files.cert9 ||
      realpathSync(join(database.dir, "key4.db")) !== files.key4 ||
      fileIdentity(files.cert9) !== cert9Identity ||
      fileIdentity(files.key4) !== key4Identity
    ) {
      throw new BrowserDatabaseError("NSS database moved during inspection");
    }
    return {
      ...contents,
      files,
      identity: { cert9Identity, key4Identity, ...(saltSha256 === undefined ? {} : { saltSha256 }) },
    };
  } catch (cause) {
    return { kind: "unreadable", reason: causeMessage(cause) };
  }
};
