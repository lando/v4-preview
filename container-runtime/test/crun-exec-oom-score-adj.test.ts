import { describe, expect, test } from "bun:test";
import { crunExecAdvisory, isCrunExecOomScoreAdjDenial } from "../src/podman/crun-exec-oom-score-adj.ts";

// Shape of libpod `/info` as rootless Podman 6.0.1 reports it with crun 1.31.
const libpodInfo = (input: {
  readonly podman: string;
  readonly runtime?: string;
  readonly banner: string;
  readonly rootless?: boolean;
}) => ({
  version: { Version: input.podman, APIVersion: input.podman },
  host: {
    arch: "amd64",
    security: { rootless: input.rootless ?? true },
    ociRuntime: {
      name: input.runtime ?? "crun",
      package: "Unknown",
      path: "/usr/bin/crun",
      version: `${input.banner}\ncommit: a84965e1278d08d6c75d5b8a41a3e72a7a11fa5b\nrundir: /run/user/1000/crun\nspec: 1.0.0\n+SYSTEMD +SELINUX +CAP +SECCOMP`,
    },
  },
});

describe("crunExecAdvisory", () => {
  test("reports rootless Podman before 6.2.1 with crun 1.31 or later", () => {
    expect(crunExecAdvisory(libpodInfo({ podman: "6.1.3", banner: "crun version 1.31" }))).toMatchObject({
      code: "LANDO_CRUN_EXEC_DENIED",
      remediation: expect.stringContaining("lando setup --provider=lando"),
      context: { podmanVersion: "6.1.3", crunVersion: "1.31" },
    });
    expect(crunExecAdvisory(libpodInfo({ podman: "6.2.0", banner: "crun version 1.31.1" }))).toMatchObject({
      context: { podmanVersion: "6.2.0", crunVersion: "1.31.1" },
    });
    expect(crunExecAdvisory(libpodInfo({ podman: "6.0.1", banner: "crun version 2.0" }))).toMatchObject({
      context: { crunVersion: "2.0" },
    });
  });

  test("clears once Podman clamps the exec oom_score_adj", () => {
    expect(crunExecAdvisory(libpodInfo({ podman: "6.2.1", banner: "crun version 1.31" }))).toBeUndefined();
    expect(crunExecAdvisory(libpodInfo({ podman: "6.3.0", banner: "crun version 1.31" }))).toBeUndefined();
  });

  test("ignores crun releases before 1.31", () => {
    expect(crunExecAdvisory(libpodInfo({ podman: "6.1.3", banner: "crun version 1.30.1" }))).toBeUndefined();
    expect(crunExecAdvisory(libpodInfo({ podman: "6.0.1", banner: "crun version 1.28" }))).toBeUndefined();
  });

  test("ignores rootful Podman and other runtimes", () => {
    expect(
      crunExecAdvisory(libpodInfo({ podman: "6.1.3", banner: "crun version 1.31", rootless: false })),
    ).toBeUndefined();
    expect(
      crunExecAdvisory(libpodInfo({ podman: "6.1.3", runtime: "runc", banner: "runc version 1.31.0" })),
    ).toBeUndefined();
  });

  test("ignores info it cannot read", () => {
    expect(crunExecAdvisory(undefined)).toBeUndefined();
    expect(crunExecAdvisory({ version: { Version: "6.1.3" } })).toBeUndefined();
    expect(crunExecAdvisory(libpodInfo({ podman: "6.1.3", banner: "1.31" }))).toBeUndefined();
  });
});

describe("isCrunExecOomScoreAdjDenial", () => {
  test("does not match other permission or oom_score_adj output", () => {
    expect(isCrunExecOomScoreAdjDenial("cat /proc/self/oom_score_adj\n0\n")).toBe(false);
    expect(isCrunExecOomScoreAdjDenial("sh: /app/run.sh: Permission denied\n")).toBe(false);
  });
});
