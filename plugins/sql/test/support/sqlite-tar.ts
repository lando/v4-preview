import { encodeUstarHeader } from "@lando/container-runtime/tar";

/** The single-file tar layout SQLite snapshots use, built without the production packer. */
export const sqliteTarFixture = (
  payload: Uint8Array,
  header: Partial<Parameters<typeof encodeUstarHeader>[0]> = {},
): Uint8Array<ArrayBuffer> => {
  const archive = new Uint8Array(512 + Math.ceil(payload.byteLength / 512) * 512 + 1024);
  archive.set(
    encodeUstarHeader({
      name: "database.sqlite",
      size: payload.byteLength,
      mode: 0o644,
      typeflag: "0",
      ...header,
    }),
  );
  archive.set(payload, 512);
  return archive;
};
