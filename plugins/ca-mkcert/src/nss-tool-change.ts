import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { HostChangeFailedError } from "@lando/sdk/errors";
import { type HostChange, HostChangeId, type HostChangeStep } from "@lando/sdk/schema";
import type { HostChangeProposal } from "@lando/sdk/services";
import { Effect } from "effect";

import { failureDetail } from "./mkcert-command.ts";

export const INSTALL_NSS_CERTUTIL = HostChangeId.make("ca-mkcert:install-nss-certutil");

const PACKAGES = [
  {
    binary: "/usr/bin/apt-get",
    manual: "sudo apt install libnss3-tools",
    name: "libnss3-tools",
    installArgs: ["install", "--yes", "--no-install-recommends"],
  },
  {
    binary: "/usr/bin/dnf",
    manual: "sudo dnf install nss-tools",
    name: "nss-tools",
    installArgs: ["install", "-y"],
  },
  {
    binary: "/usr/bin/yum",
    manual: "sudo yum install nss-tools",
    name: "nss-tools",
    installArgs: ["install", "-y"],
  },
  {
    binary: "/usr/bin/zypper",
    manual: "sudo zypper install mozilla-nss-tools",
    name: "mozilla-nss-tools",
    installArgs: ["--non-interactive", "install"],
  },
  {
    binary: "/usr/bin/pacman",
    manual: "sudo pacman -S nss",
    name: "nss",
    installArgs: ["-S", "--noconfirm"],
  },
] as const;
type NssPackage = (typeof PACKAGES)[number];

export const nssPackage = (exists: (path: string) => boolean): NssPackage | undefined =>
  PACKAGES.find(({ binary }) => exists(binary));

export const nssInstallLimit = Effect.fnUntraced(function* (exists: (path: string) => boolean) {
  if (exists("/run/ostree-booted")) return "ostree systems";
  if (exists("/etc/NIXOS")) return "NixOS";
  if (!exists("/etc/os-release")) return undefined;
  const release = yield* Effect.tryPromise(() => readFile("/etc/os-release", "utf8")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  return /^ID=(?:nixos|"nixos"|'nixos')\s*$/mu.test(release) ? "NixOS" : undefined;
});

export const toolMissingRemediation = (path: string, limit: string | undefined): string => {
  if (limit !== undefined) {
    return `Lando cannot install NSS's certutil automatically on ${limit}. Install it using your distribution's package instructions, then run \`lando setup\`.`;
  }
  const known = PACKAGES.find(
    ({ binary }) =>
      Bun.which(binary === "/usr/bin/apt-get" ? "apt" : posix.basename(binary), { PATH: path }) !== null,
  );
  return `${known === undefined ? "Install NSS's certutil" : `Run \`${known.manual}\``}, then run \`lando setup\`.`;
};

const step = (id: string, summary: string, argv: readonly [string, ...string[]]): HostChangeStep => ({
  id,
  summary,
  argv,
  privileged: true,
  when: "always",
});

export const installNssCertutil = (
  { binary, name, installArgs }: NssPackage,
  findCertutil: () => string | null,
): HostChangeProposal => {
  const install = step("install", `Install ${name}`, [binary, ...installArgs, name]);
  const change: HostChange = {
    id: INSTALL_NSS_CERTUTIL,
    owner: "@lando/ca-mkcert",
    stage: "ca",
    summary: `Install ${name} for browser certificate trust`,
    reason: "A browser certificate database needs a trust update, but NSS's certutil is not on PATH.",
    consent: "standard",
    persistent: true,
    requirement: "recommended",
    steps:
      binary === "/usr/bin/apt-get"
        ? [step("update", "Refresh apt package metadata", [binary, "update"]), install]
        : [install],
    undo: { _tag: "none", detail: `Lando does not remove ${name}, a shared distribution package.` },
  };
  return {
    change,
    apply: Effect.fn("Nss.applyToolInstall")(function* (steps) {
      if (findCertutil() !== null) return { changed: false };
      for (const { id, summary } of change.steps) {
        const result = yield* steps.run(id);
        if (result.exitCode !== 0) {
          return yield* new HostChangeFailedError({
            changeId: change.id,
            stepId: id,
            message: `${summary} failed: ${failureDetail(result)}.`,
            remediation: `Fix the package manager error and rerun \`lando setup\`, or install ${name} yourself and rerun setup.`,
            exitCode: result.exitCode,
            stderr: result.stderr,
          });
        }
      }
      return { changed: true };
    }),
  };
};
