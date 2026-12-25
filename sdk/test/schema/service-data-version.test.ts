import { expect, test } from "bun:test";
import {
  PortablePath,
  type ServiceDataVersion,
  ServiceDataVersionRecord,
  classifyDataVersionRefusal,
  compareDataSeries,
  evaluateDataVersionRecords,
} from "@lando/sdk/schema";
import { Schema } from "effect";

const target = PortablePath.make("/var/lib/mysql");
const contract = {
  target,
  label: "MariaDB",
  series: {
    depth: 2,
    upgrade: "in-place",
    records: ["mariadb_upgrade_info", "mysql_upgrade_info"].map((file) => ({
      path: PortablePath.make(`${target}/${file}`),
      pattern: String.raw`^(\d+\.\d+\.\d+)`,
    })),
  },
  refusals: [],
} satisfies ServiceDataVersion;

test("reads the highest series across stale and current records", () => {
  const contents = new Map([
    [`${target}/mariadb_upgrade_info`, "11.4.13-MariaDB\n"],
    [`${target}/mysql_upgrade_info`, "10.11.19-MariaDB\n"],
  ]);
  expect(evaluateDataVersionRecords(contents, contract)).toEqual({ kind: "verified", version: "11.4" });
});

test.each([
  ["10.9.21", "10.11", -1],
  ["11.4.13", "11.4", 0],
  ["11.10", "11.4", 1],
  ["11", "11.4", undefined],
  ["latest", "11.4", undefined],
] as const)("compares the series of %s to %s numerically", (data, image, comparison) => {
  expect(compareDataSeries(data, image, 2)).toBe(comparison);
});

test("recognizes a guarded server downgrade without a vendor pattern", () => {
  const lines = ["lando-data-version-refused data=11.4 image=10.11: MariaDB cannot open the data."];
  expect(classifyDataVersionRefusal(contract, { exitCode: 1, lines })).toEqual({
    finding: { direction: "downgrade", evidence: "guard", dataVersion: "11.4", imageVersion: "10.11" },
  });
  expect(classifyDataVersionRefusal(contract, { exitCode: 0, lines })).toBeUndefined();
});

test("prefers the newest refusal within each evidence class, with guard evidence first", () => {
  const patterns = {
    ...contract,
    refusals: [
      { pattern: "downgrade (?<data>[\\d.]+)", direction: "downgrade" },
      { pattern: "upgrade (?<data>[\\d.]+)", direction: "upgrade" },
    ],
  } satisfies ServiceDataVersion;
  const lines = ["downgrade 11.4", "upgrade 10.6"];
  expect(classifyDataVersionRefusal(patterns, { exitCode: 1, lines })?.finding).toEqual({
    direction: "upgrade",
    evidence: "server",
    dataVersion: "10.6",
  });
  expect(
    classifyDataVersionRefusal(patterns, {
      exitCode: 1,
      lines: [
        "lando-data-version-refused data=11.4 image=10.11: old",
        "lando-data-version-refused data=11.8 image=10.11: current",
        ...lines,
      ],
    })?.finding,
  ).toEqual({ direction: "downgrade", evidence: "guard", dataVersion: "11.8", imageVersion: "10.11" });
});

const mysqlHeaders = {
  "8.0":
    "40 232 170 240 0 0 0 0 0 1 56 174 0 0 0 1 0 0 0 0 1 194 187 209 0 8 0 0 0 0 0 0 0 0 255 255 255 254",
  "8.4": "183 144 8 88 0 0 0 0 0 1 58 29 0 0 0 1 0 0 0 0 2 235 127 233 0 8 0 0 0 0 0 0 0 0 255 255 255 254",
  "9.7": "54 10 203 189 0 0 0 0 0 1 98 80 0 0 0 1 0 0 0 0 4 11 84 150 0 8 0 0 0 0 0 0 0 0 255 255 255 254",
} as const;

const mysqlContract = {
  target,
  label: "MySQL",
  series: {
    depth: 2,
    upgrade: "in-place",
    records: [
      {
        path: PortablePath.make(`${target}/mysql_upgrade_history`),
        pattern: String.raw`"version"\s*:\s*"(\d+\.\d+\.\d+)"`,
      },
      {
        path: PortablePath.make(`${target}/mysql.ibd`),
        format: "innodb-dictionary-header",
      },
    ],
  },
  refusals: [],
} satisfies ServiceDataVersion;

test("ServiceDataVersionRecord accepts text and InnoDB header records and rejects mixed fields", () => {
  const decode = Schema.decodeUnknownOption(ServiceDataVersionRecord);
  expect(decode({ path: "/var/lib/mysql/mysql_upgrade_history", pattern: "^(\\d+)" })._tag).toBe("Some");
  expect(decode({ path: "/var/lib/mysql/mysql.ibd", format: "innodb-dictionary-header" })._tag).toBe("Some");
  expect(
    decode({
      path: "/var/lib/mysql/mysql.ibd",
      pattern: "^(\\d+)",
      format: "innodb-dictionary-header",
    })._tag,
  ).toBe("None");
});

test.each([
  ["8.0", mysqlHeaders["8.0"]],
  ["8.4", mysqlHeaders["8.4"]],
  ["9.7", mysqlHeaders["9.7"]],
] as const)("decodes measured MySQL %s InnoDB dictionary header", (expected, header) => {
  const contents = new Map([[`${target}/mysql.ibd`, header]]);
  expect(evaluateDataVersionRecords(contents, mysqlContract)).toEqual({
    kind: "verified",
    version: expected,
  });
});

test("returns floor when InnoDB dictionary header is older than text upgrade history", () => {
  const contents = new Map([
    [`${target}/mysql.ibd`, mysqlHeaders["8.0"]],
    [`${target}/mysql_upgrade_history`, '{"version":"8.4.13"}'],
  ]);
  expect(evaluateDataVersionRecords(contents, mysqlContract)).toEqual({
    kind: "floor",
    version: "8.4",
  });
});

test("returns verified when InnoDB dictionary header matches or leads text upgrade history", () => {
  expect(
    evaluateDataVersionRecords(
      new Map([
        [`${target}/mysql.ibd`, mysqlHeaders["8.4"]],
        [`${target}/mysql_upgrade_history`, '{"version":"8.0.46"}'],
      ]),
      mysqlContract,
    ),
  ).toEqual({ kind: "verified", version: "8.4" });
  expect(
    evaluateDataVersionRecords(
      new Map([
        [`${target}/mysql.ibd`, mysqlHeaders["8.4"]],
        [`${target}/mysql_upgrade_history`, '{"version":"8.4.13"}'],
      ]),
      mysqlContract,
    ),
  ).toEqual({ kind: "verified", version: "8.4" });
});

test("a missing file of one kind does not fail the other", () => {
  expect(
    evaluateDataVersionRecords(
      new Map([[`${target}/mysql_upgrade_history`, '{"version":"8.4.13"}']]),
      mysqlContract,
    ),
  ).toEqual({ kind: "verified", version: "8.4" });
});

test.each([
  ["short header", "40 232 170 240"],
  [
    "wrong page type",
    "40 232 170 240 0 0 0 0 0 1 56 174 0 0 0 1 0 0 0 0 1 194 187 209 0 7 0 0 0 0 0 0 0 0 255 255 255 254",
  ],
  [
    "wrong space id",
    "40 232 170 240 0 0 0 0 0 1 56 174 0 0 0 1 0 0 0 0 1 194 187 209 0 8 0 0 0 0 0 0 0 0 255 255 255 253",
  ],
  [
    "version below 80000",
    "40 232 170 240 0 0 0 0 0 1 56 127 0 0 0 1 0 0 0 0 1 194 187 209 0 8 0 0 0 0 0 0 0 0 255 255 255 254",
  ],
  [
    "version above 999999",
    "40 232 170 240 0 0 0 0 0 15 66 64 0 0 0 1 0 0 0 0 1 194 187 209 0 8 0 0 0 0 0 0 0 0 255 255 255 254",
  ],
  [
    "non-decimal token",
    "40 232 170 240 0 0 0 0 0 1 56 xx 0 0 0 1 0 0 0 0 1 194 187 209 0 8 0 0 0 0 0 0 0 0 255 255 255 254",
  ],
] as const)(
  "treats %s in InnoDB dictionary header as unreadable even with history present",
  (_label, badHeader) => {
    const contents = new Map([
      [`${target}/mysql.ibd`, badHeader],
      [`${target}/mysql_upgrade_history`, '{"version":"8.4.13"}'],
    ]);
    expect(evaluateDataVersionRecords(contents, mysqlContract)).toBeUndefined();
  },
);
