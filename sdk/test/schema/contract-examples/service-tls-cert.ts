import { ServiceTlsCert } from "@lando/sdk/schema";

import type { NamedContractTable } from "./types.ts";

export const table = {
  name: "ServiceTlsCert",
  schema: ServiceTlsCert,
  accepted: [
    { name: "generated leaf", input: true, expected: true },
    { name: "disabled leaf", input: false, expected: false },
    {
      name: "file and key pair",
      input: { file: "./certs/web.crt", key: "./certs/web.key" },
      expected: { file: "./certs/web.crt", key: "./certs/web.key" },
    },
  ],
  rejected: [
    { name: "number", input: 42, expectedErrorFragment: "boolean" },
    { name: "certificate list", input: ["./certs/web.crt"], expectedErrorFragment: "boolean" },
    { name: "bare path", input: "./certs/web.crt", expectedErrorFragment: "boolean" },
    { name: "key without file", input: { key: "./certs/web.key" }, expectedErrorFragment: "file" },
    { name: "file without key", input: { file: "./certs/web.crt" }, expectedErrorFragment: "key" },
  ],
} as const satisfies NamedContractTable;
