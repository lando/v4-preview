import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTAINER_HELPER_PROFILE_HOOK,
  CONTAINER_HELPER_PROFILE_HOOK_TARGET,
  CONTAINER_HELPER_PROFILE_STUB,
  containerHelperProfileHook,
} from "../../src/container-helper.ts";
import { encodeServiceEnvironmentSnapshot } from "../../src/service-environment-snapshot.ts";

// The hook reads the shell's initial environment from /proc/$$/environ, so it only
// runs where Linux procfs exists. Its file path is fixed, so the unreadable-environ
// no-op has no seam here and is not exercised.
const procfs = process.platform === "linux" && existsSync("/proc/self/environ");

const dir = mkdtempSync(join(tmpdir(), "lando-profile-hook-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const hook = join(dir, "hook.sh");
const reset = join(dir, "reset.sh");
const prepend = join(dir, "prepend.sh");
const stub = join(dir, "stub.sh");
writeFileSync(hook, CONTAINER_HELPER_PROFILE_HOOK);
// The real stub, pointed at this temp copy of the body instead of the helper mount.
writeFileSync(stub, CONTAINER_HELPER_PROFILE_STUB.replaceAll(CONTAINER_HELPER_PROFILE_HOOK_TARGET, hook));
// What Debian's /etc/profile does to PATH before it sources /etc/profile.d.
writeFileSync(reset, "PATH=/usr/local/sbin:/usr/bin:/bin\n");
writeFileSync(prepend, "PATH=/pre:$PATH\n");
const RESET = "/usr/local/sbin:/usr/bin:/bin";

const servicePath = "/opt/php/bin:/usr/bin";
const tricky = "hello world '\"$\\\t\n café 🐚\n\n";
const sshEnvironment = {
  HOME: "/var/www",
  USER: "www-data",
  PATH: "/usr/local/bin:/usr/bin:/bin:/usr/games:/usr/local/games",
};
const serviceEnv = {
  PATH: servicePath,
  LANDO_SERVICE_NAME: "sshd",
  GUIDE_CANARY: tricky,
  HOME: "/service-home",
  SSH_AUTH_SOCK: "/service-agent",
  CDPATH: "/service-path",
  BASH_ENV: "/should-not-source",
  BASH_LANDO_TEST: "excluded",
  POSIXLY_CORRECT: "1",
  GLOBIGNORE: "*.tmp",
  LOCKED: "readonly",
  EMPTY: "",
};
const snapshotBody = encodeServiceEnvironmentSnapshot(
  Object.entries(serviceEnv).map(([name, value]) => `${name}=${value}`),
);
const makeHook = (name: string, data?: string, mode = 0o400) => {
  const snapshot = join(dir, `${name}'snapshot`);
  if (data !== undefined) writeFileSync(snapshot, data, { mode });
  const body = join(dir, `${name}.sh`);
  writeFileSync(body, containerHelperProfileHook(snapshot));
  return body;
};
const savedHook = makeHook(
  "service",
  `${snapshotBody}BAD=$(printf escaped)\nBAD_NAME$(printf escaped)=bad\nBAD_OCTAL=\\0777\n`,
);
const noSnapshotHook = makeHook("missing");
const wrongVersionHook = makeHook("wrong-version", `# wrong format\n${snapshotBody}`);
const unreadableHook = makeHook("unreadable", snapshotBody, 0);
const noTempHook = join(dir, "no-temp.sh");
writeFileSync(noTempHook, `ulimit -f 0\n. "${savedHook}"\n`);
const failedEnvironmentHook = join(dir, "failed-environment.sh");
writeFileSync(
  failedEnvironmentHook,
  `tr() { printf 'PATH=/partial\\n'; printf 'environment read failed\\n' >&2; return 1; }\n. "${savedHook}"\n`,
);

const loginWithSnapshot = (
  argv: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>>,
  profile: string,
) => {
  const script = `set -eu
. "$1"
export SSH_AUTH_SOCK=/ssh-agent
unset LANDO_SERVICE_NAME
readonly LOCKED
IFS=Ao
options=$(set -o; if command -v shopt >/dev/null; then shopt -p || :; fi)
. "$2"
[ "$IFS" = Ao ]
[ "$options" = "$(set -o; if command -v shopt >/dev/null; then shopt -p || :; fi)" ]
if set | /usr/bin/grep '^__lando_' >/dev/null; then exit 25; fi
/bin/sh -c 'printf "%s\\000" "$PATH" "\${LANDO_SERVICE_NAME-<unset>}" "\${GUIDE_CANARY-<unset>}" "$HOME" "$SSH_AUTH_SOCK" "\${CDPATH-<unset>}" "\${BASH_ENV-<unset>}" "\${BASH_LANDO_TEST-<unset>}" "\${LOCKED-<unset>}" "\${EMPTY-<unset>}" "\${BAD-<unset>}" "\${BAD_OCTAL-<unset>}"'
`;
  const child = Bun.spawnSync([...argv, "-c", script, "sh", reset, profile], { env: { ...environment } });
  return {
    exitCode: child.exitCode,
    stderr: child.stderr.toString(),
    fields: child.stdout.toString().split("\0").slice(0, -1),
  };
};

const shells: ReadonlyArray<{ readonly name: string; readonly argv: ReadonlyArray<string> | undefined }> = [
  { name: "dash", argv: whichArgv("dash") },
  { name: "bash", argv: whichArgv("bash") },
  { name: "busybox ash", argv: whichArgv("busybox", "sh") },
];

function whichArgv(binary: string, ...rest: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  const path = Bun.which(binary);
  return path === null ? undefined : [path, ...rest];
}

/** Runs `set -u`, the reset profile, the hook, then `body`, under a child whose initial environment is exactly `env`. */
const login = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  body = "",
  profile = hook,
) => {
  const script = `set -u; . "$1"; . "$2"; ${body} printf '%s|%s' "$PATH" "\${__lando_soh+x}\${__lando_path+x}\${__lando_record+x}\${__lando_merged+x}\${__lando_rest+x}\${__lando_entry+x}"`;
  const child = Bun.spawnSync([...argv, "-c", script, "sh", reset, profile], { env: { ...env } });
  const [path, leaked] = child.stdout.toString().split("|");
  return { exitCode: child.exitCode, path, leaked };
};

const cases: ReadonlyArray<{
  readonly name: string;
  readonly env: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly path: string;
}> = [
  {
    name: "restores the initial PATH, empty components included, then appends profile entries in order",
    env: { PATH: "/opt/go/bin::/usr/bin" },
    path: "/opt/go/bin::/usr/bin:/usr/local/sbin:/bin",
  },
  {
    name: "keeps glob characters literal",
    env: { PATH: "/a/*?[b:/bin" },
    path: "/a/*?[b:/bin:/usr/local/sbin:/usr/bin",
  },
  {
    name: "never reads PATH out of another variable's value",
    env: { X: "a\nPATH=/evil" },
    path: RESET,
  },
  {
    name: "does nothing when the initial PATH holds a newline",
    env: { PATH: "/a\n/b" },
    path: RESET,
  },
  {
    name: "does nothing when the initial PATH is empty",
    env: { PATH: "" },
    path: RESET,
  },
  {
    name: "leaves PATH alone without aborting when it is readonly",
    env: { PATH: "/opt/x" },
    body: `PATH=/usr/bin:/bin; readonly PATH; . "$2";`,
    path: "/usr/bin:/bin",
  },
  {
    name: "lets a later profile prepend",
    env: { PATH: "/opt/x" },
    body: `. "${prepend}";`,
    path: `/pre:/opt/x:${RESET}`,
  },
];

for (const shell of shells)
  describe(`login-profile hook under ${shell.name}`, () => {
    for (const { name, env, body, path } of cases)
      test.skipIf(!procfs || shell.argv === undefined)(name, () => {
        // Given a child shell whose initial environment is `env`, under `set -u`
        if (shell.argv === undefined) throw new TypeError(`${shell.name} is unavailable`);
        // When the distro profile resets PATH and the hook runs
        const result = login(shell.argv, env, body);
        // Then
        expect(result).toEqual({ exitCode: 0, path, leaked: "" });
      });

    test.skipIf(!procfs || shell.argv === undefined)("restores the service environment for a login", () => {
      if (shell.argv === undefined) throw new TypeError(`${shell.name} is unavailable`);
      const result = loginWithSnapshot(shell.argv, sshEnvironment, savedHook);
      expect(result).toEqual({
        exitCode: 0,
        stderr: "",
        fields: [
          "/opt/php/bin:/usr/bin:/usr/local/sbin:/bin",
          "sshd",
          tricky,
          "/var/www",
          "/ssh-agent",
          "<unset>",
          "<unset>",
          "<unset>",
          "<unset>",
          "",
          "<unset>",
          "<unset>",
        ],
      });
    });

    for (const [name, profile] of [
      ["missing snapshot", noSnapshotHook],
      ["invalid snapshot", wrongVersionHook],
      ["unreadable snapshot", unreadableHook],
    ] as const)
      test.skipIf(
        !procfs || shell.argv === undefined || (name === "unreadable snapshot" && process.getuid?.() === 0),
      )(`keeps the initial PATH and environment with a ${name}`, () => {
        if (shell.argv === undefined) throw new TypeError(`${shell.name} is unavailable`);
        const { exitCode, stderr, fields } = loginWithSnapshot(shell.argv, sshEnvironment, profile);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(fields.slice(0, 3)).toEqual([`${sshEnvironment.PATH}:/usr/local/sbin`, "<unset>", "<unset>"]);
      });

    test.skipIf(!procfs || shell.argv === undefined)(
      "keeps the exec PATH and honors variables unset by the login profile",
      () => {
        if (shell.argv === undefined) throw new TypeError(`${shell.name} is unavailable`);
        const env = { ...serviceEnv, PATH: "/exec/bin:/bin", LOCKED: "", BASH_ENV: "" };
        const { exitCode, stderr, fields } = loginWithSnapshot(shell.argv, env, savedHook);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(fields.slice(0, 3)).toEqual(["/exec/bin:/bin:/usr/local/sbin:/usr/bin", "<unset>", tricky]);
      },
    );

    test.skipIf(!procfs || shell.argv === undefined)(
      "silently ignores a failed startup environment read",
      () => {
        if (shell.argv === undefined) throw new TypeError(`${shell.name} is unavailable`);
        const { exitCode, stderr, fields } = loginWithSnapshot(
          shell.argv,
          sshEnvironment,
          failedEnvironmentHook,
        );
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(fields.slice(0, 3)).toEqual([RESET, "<unset>", "<unset>"]);
      },
    );
  });

for (const shell of shells)
  test.skipIf(!procfs || shell.argv === undefined)(
    `the profile stub sources the hook body under ${shell.name}`,
    () => {
      // Given the stub that is bound at /etc/profile.d, with the body it names present
      if (shell.argv === undefined) throw new TypeError(`${shell.name} is unavailable`);
      // When the distro profile resets PATH and the stub runs
      const result = login(shell.argv, { PATH: "/opt/go/bin:/usr/bin" }, "", stub);
      // Then
      expect(result).toEqual({ exitCode: 0, path: "/opt/go/bin:/usr/bin:/usr/local/sbin:/bin", leaked: "" });
    },
  );

const bash = shells.find((shell) => shell.name === "bash")?.argv;
test.skipIf(!procfs || bash === undefined)("restores Bash service env without temporary files", () => {
  if (bash === undefined) throw new TypeError("bash is unavailable");
  // Make the startup-name list large enough that Bash can't fit a here-document in a pipe.
  const startingNames = Object.fromEntries(
    Array.from({ length: 3500 }, (_, index) => [`LONG_START_ENVIRONMENT_NAME_${index}`, "1"]),
  );
  const env = { ...startingNames, ...sshEnvironment, TMPDIR: reset, SHELLOPTS: "pipefail" };
  const { exitCode, stderr, fields } = loginWithSnapshot(bash, env, noTempHook);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(fields.slice(0, 3)).toEqual(["/opt/php/bin:/usr/bin:/usr/local/sbin:/bin", "sshd", tricky]);
});
