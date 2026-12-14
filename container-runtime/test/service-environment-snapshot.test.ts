import { expect, test } from "bun:test";
import { encodeServiceEnvironmentSnapshot } from "../src/service-environment-snapshot.ts";

test("encodes one v1 record per valid environment entry, preserving empty values and equals signs", () => {
  expect(
    encodeServiceEnvironmentSnapshot([
      "INVALID",
      "1NUMERIC=no",
      "BÀD=no",
      "TRICK\nNAME=no",
      "_OK=A./:@%+,=-=Z",
      "EMPTY=",
      "ENC=é \\$\n",
    ]),
  ).toBe(
    "# lando service environment v1\n_OK=A./:@%+,=-=Z\nEMPTY=\nENC=\\0303\\0251\\0040\\0134\\0044\\0012\n",
  );
});
