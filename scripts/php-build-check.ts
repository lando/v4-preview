import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quoteShellPath } from "@lando/paths/shell-quote";
import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import {
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
} from "../plugins/service-lando/src/services/default-images.ts";
import { makeTarballDownloader, releaseFetch, verifyPin } from "./pecl-release.ts";

const MOUNT = "/lando-build-check";
/** Fits a release that moves every PHP version into one job without starving a four-core runner. */
const CONCURRENCY = 3;

export interface PhpBuildCheck {
  /** What the check proves, for its result line. */
  readonly subject: string;
  readonly image: string;
  /** Shell run before the step, for the layers it normally follows. */
  readonly before?: string;
  readonly step: ServiceBuildStepIntent;
  /** Extra `docker run` arguments, such as `--network` or `--platform`. */
  readonly dockerArgs?: ReadonlyArray<string>;
  /** Environment variables passed to `docker run -e`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Verification exits non-zero, saying why, unless the build is right. */
  readonly verify: string | { readonly shell: string };
}

const stepShell = ({ command }: ServiceBuildStepIntent): string => {
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.map(quoteShellPath).join(" ");
  throw new TypeError("The build check runs shell and argv steps only.");
};

const download = makeTarballDownloader(releaseFetch);

/** Runs the step's own command on the image, with its acquired files at the paths it declares. */
const runCheck = async (check: PhpBuildCheck): Promise<boolean> => {
  const directory = await mkdtemp(join(tmpdir(), "lando-php-build-check-"));
  try {
    await mkdir(join(directory, "files"));
    const verify = check.verify;
    if (typeof verify === "string") await Bun.write(join(directory, "verify.php"), `<?php\n${verify}\n`);
    const copies: string[] = [];
    for (const [index, acquisition] of (check.step.acquisitions ?? []).entries()) {
      if (acquisition.kind !== "file") throw new TypeError(`Unsupported acquisition ${acquisition.kind}.`);
      await verifyPin(download, check.subject, acquisition);
      await Bun.write(join(directory, "files", String(index)), (await download(acquisition.url)).bytes);
      copies.push(`cp ${MOUNT}/files/${index} ${quoteShellPath(acquisition.path)}`);
      if (acquisition.executable) copies.push(`chmod 0755 ${quoteShellPath(acquisition.path)}`);
    }
    await Bun.write(
      join(directory, "run.sh"),
      [
        "set -e",
        ...copies,
        ...(check.before === undefined ? [] : [`( ${check.before} )`]),
        // The step runs in its own shell, as an image build runs it.
        `sh -c ${quoteShellPath(stepShell(check.step))}`,
        typeof verify === "string" ? `php ${MOUNT}/verify.php` : verify.shell,
        "",
      ].join("\n"),
    );
    const started = Date.now();
    const envArgs = Object.entries(check.env ?? {}).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
    const child = Bun.spawn(
      [
        "docker",
        "run",
        "--rm",
        ...envArgs,
        ...(check.dockerArgs ?? []),
        "-v",
        `${directory}:${MOUNT}:ro`,
        check.image,
        "sh",
        `${MOUNT}/run.sh`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const seconds = Math.round((Date.now() - started) / 1000);
    if (exitCode === 0) {
      process.stdout.write(`${check.image}: ${check.subject} build check passed in ${seconds}s.\n`);
      if (typeof verify !== "string") {
        process.stdout.write(stdout);
        process.stderr.write(stderr);
      }
      return true;
    }
    process.stderr.write(
      `${check.image}: ${check.subject} build check failed (exit ${exitCode}).\n${stdout.slice(-4000)}\n${stderr.slice(-4000)}\n`,
    );
    return false;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

/** Runs every check, a few at a time, and fails the process when any of them fails. */
export const runPhpBuildChecks = async (checks: ReadonlyArray<PhpBuildCheck>): Promise<void> => {
  const queue = [...checks];
  const worker = async (): Promise<void> => {
    for (let check = queue.shift(); check !== undefined; check = queue.shift()) {
      if (!(await runCheck(check))) process.exitCode = 1;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
};

export const parseSupportedPhpVersion = (value: string): SupportedPhpVersion => {
  const version = SUPPORTED_PHP_VERSIONS.find((supported) => supported === value);
  if (version === undefined) throw new TypeError(`Unsupported PHP version: ${value}`);
  return version;
};
