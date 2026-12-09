import { quotePostgresIdentifier } from "@lando/sdk/database-creds";
import { Effect } from "effect";
import type { AdapterContext, AdminCredential, ClientRequest, ClientResult } from "./types.ts";

const SOCKET = "/var/run/postgresql";
export const MAINTENANCE_DB = "postgres";
const NAME_MAX = 63;
const CONNECT_TIMEOUT = "3";

export const isSafeName = (value: string): boolean =>
  value.length > 0 &&
  value.length <= NAME_MAX &&
  !/[\p{Cc}\p{Cs}=]/u.test(value) &&
  !value.includes("\x00") &&
  new TextEncoder().encode(value).length <= NAME_MAX;

export const isLoopback = (host: string): boolean =>
  host === "127.0.0.1" ||
  host === "::1" ||
  host === "localhost" ||
  host.startsWith("127.") ||
  host === "0.0.0.0";

const envFor = (password: string | undefined): Record<string, string> => ({
  PGCONNECT_TIMEOUT: CONNECT_TIMEOUT,
  ...(password === undefined || password.length === 0 ? {} : { PGPASSWORD: password }),
});

type Transport = {
  readonly host: string;
  readonly password: string | undefined;
};

/**
 * Socket trust is the stock admin path. An explicit stdin password must prove itself over TCP
 * (and keep that path for later admin/DDL), because the local socket and loopback host lines trust.
 */
const transportFor = (context: AdapterContext, admin: AdminCredential): Transport =>
  admin.explicit === true
    ? { host: context.host, password: admin.password }
    : { host: SOCKET, password: admin.password.length === 0 ? undefined : admin.password };

const baseArgv = (context: AdapterContext, user: string, host: string): string[] => [
  "psql",
  "-X",
  "-w",
  "-v",
  "ON_ERROR_STOP=1",
  "-At",
  "-F",
  "\t",
  "-h",
  host,
  "-p",
  String(context.port),
  "-U",
  user,
  "-d",
  MAINTENANCE_DB,
];

export const sqlRequest = (
  context: AdapterContext,
  admin: AdminCredential,
  options: {
    readonly sql: string;
    readonly vars?: ReadonlyArray<readonly [string, string]>;
  },
): ClientRequest => {
  const transport = transportFor(context, admin);
  return {
    argv: [
      ...baseArgv(context, admin.user, transport.host),
      ...(options.vars ?? []).flatMap(([name, value]) => ["-v", `${name}=${value}`]),
      ...(options.vars === undefined ? ["-c", options.sql] : []),
    ],
    env: envFor(transport.password),
    ...(options.vars === undefined ? {} : { stdin: `${options.sql};\n` }),
  };
};

export const passwordRequest = (
  context: AdapterContext,
  admin: AdminCredential,
  role: string,
  password: string,
): ClientRequest => {
  const transport = transportFor(context, admin);
  return {
    argv: [
      ...baseArgv(context, admin.user, transport.host),
      "-c",
      `\\password ${quotePostgresIdentifier(role)}`,
    ],
    env: envFor(transport.password),
    stdin: `${password}\n${password}\n`,
  };
};

const loginRequest = (
  context: AdapterContext,
  options: {
    readonly user: string;
    readonly password: string;
    readonly host: string;
  },
): ClientRequest => ({
  argv: [...baseArgv(context, options.user, options.host), "-c", "SELECT 1"],
  env: envFor(options.password),
});

export const privilegeDenied = (result: ClientResult): boolean =>
  /permission denied/iu.test(result.stderr) ||
  /must be (?:superuser|owner)/iu.test(result.stderr) ||
  /insufficient.?privilege/iu.test(result.stderr);

/**
 * When a TCP login is the only proof that a password is current, reject a synthetic wrong
 * password too. Acceptance of the control means trust (or equivalent) is masking auth.
 */
export const provePasswordNotTrust = Effect.fnUntraced(function* (
  context: AdapterContext,
  options: { readonly user: string; readonly password: string; readonly host: string },
): Effect.fn.Return<"matched" | "mismatch", ReturnType<AdapterContext["failure"]>> {
  if (isLoopback(options.host)) {
    return yield* Effect.fail(
      context.failure(
        "PostgreSQL password proof requires a non-loopback container address; local trust would mask authentication.",
      ),
    );
  }
  const good = yield* context.run(
    loginRequest(context, {
      user: options.user,
      password: options.password,
      host: options.host,
    }),
  );
  if (good.state === "rejected") return "mismatch";
  if (good.state !== "accepted" || good.exitCode !== 0) {
    return yield* Effect.fail(
      context.failure("Could not prove the desired password over TCP.", good.exitCode),
    );
  }
  // Distinct from the desired secret; never equal under normal lengths. Clock-free for pure tests.
  const safeControl = `lando-trust-control-${options.password.length + 17}-${options.user.length + 3}-x`;
  const control = yield* context.run(
    loginRequest(context, {
      user: options.user,
      password: safeControl,
      host: options.host,
    }),
  );
  if (control.state === "rejected") return "matched";
  if (control.state === "accepted" && control.exitCode === 0) {
    return yield* Effect.fail(
      context.failure(
        "PostgreSQL accepted a non-matching password over TCP; host-based trust is masking authentication. Adjust pg_hba or supply a real TCP auth path before retrying.",
      ),
    );
  }
  return yield* Effect.fail(
    context.failure(
      "Could not complete the PostgreSQL wrong-password control over TCP; a timeout is not proof.",
      control.exitCode,
    ),
  );
});
