import { describe, expect, test } from "bun:test";

import { newerStateRemediation } from "../../src/errors/state-version-remediation.ts";

const base = { path: "/tmp/state.json", storedVersion: 2, supportedVersion: 1 };

describe("newerStateRemediation", () => {
  test("names both versions and points at lando update for distinct releases", () => {
    const remediation = newerStateRemediation({ ...base, writtenBy: "4.15.0", reader: "4.14.0" });

    expect(remediation).toContain("Lando 4.15.0 wrote");
    expect(remediation).toContain("this Lando 4.14.0 supports");
    expect(remediation).toContain("`lando update`");
  });

  test("does not name a source-build writer as an installable version", () => {
    for (const writtenBy of ["4.0.0-dev", "4.1.0-dev"]) {
      const remediation = newerStateRemediation({ ...base, writtenBy, reader: "4.14.0" });

      expect(remediation).toContain("A newer Lando wrote");
      expect(remediation).not.toContain(`Lando ${writtenBy} wrote`);
      expect(remediation).toContain("`lando update`");
    }
  });

  test("does not suggest lando update to a source-build reader", () => {
    for (const reader of ["4.0.0-dev", "4.1.0-dev"]) {
      const remediation = newerStateRemediation({ ...base, writtenBy: "4.15.0", reader });

      expect(remediation).toContain("A newer Lando wrote");
      expect(remediation).not.toContain("`lando update`");
    }
  });

  test("does not treat numbered or metadata-tagged dev builds as source builds", () => {
    for (const [writtenBy, reader] of [
      ["4.0.0-dev.1992", "4.0.0-dev.1991"],
      ["4.0.0-dev+abc1234", "4.0.0-dev.1992"],
    ] as const) {
      const remediation = newerStateRemediation({ ...base, writtenBy, reader });

      expect(remediation).toContain(`Lando ${writtenBy} wrote`);
      expect(remediation).toContain("`lando update`");
    }
  });
});
