import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { type ClientReply, coldShellProbe, readStdin, replyStream } from "./database-fake-support.ts";

type User = { readonly password: string; readonly managed: boolean };

/** A MongoDB server after its image entrypoint created the root app user. */
export const coldMongoServer = () => ({
  users: new Map<string, User>([["app_user", { password: "FixturePassword1!", managed: false }]]),
  writes: [] as string[],
  sessions: [] as string[],
});
type MongoServer = ReturnType<typeof coldMongoServer>;

const credentials = (uri: string) => {
  const match = uri.match(/^mongodb:\/\/([^:]*):([^@]*)@/u);
  return { user: decodeURIComponent(match?.[1] ?? ""), password: decodeURIComponent(match?.[2] ?? "") };
};

const evaluate = (
  server: MongoServer,
  user: string,
  script: string,
  env: Readonly<Record<string, string>>,
) => {
  const reserved = env.MONGO_RESERVED_USER;
  if (script.includes("adminVerified"))
    return server.users.get("lando_admin")?.managed === true ? "1\n" : "0\n";
  if (script.includes("connectionStatus")) return "1\n";
  if (script.includes("process.env.MONGO_TARGET_USER") && script.includes("usersInfo")) {
    const presence = `user:${server.users.has(env.MONGO_TARGET_USER ?? "") ? 1 : 0}\n`;
    return reserved === undefined ? presence : `${presence}reserved:${server.users.has(reserved) ? 1 : 0}\n`;
  }
  if (script.includes("ping:1")) return "{ ok: 1 }\n";
  if (script.includes('createUser({user:"lando_admin"') && env.LANDO_MANAGED_PASSWORD !== undefined) {
    server.users.set("lando_admin", { password: env.LANDO_MANAGED_PASSWORD, managed: true });
    server.writes.push(`createUser lando_admin as ${user}`);
    return "";
  }
  throw new TypeError(`Unhandled mongosh script: ${script}`);
};

const serve = (
  server: MongoServer,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): ClientReply => {
  const script = env.LANDO_MONGO_EVAL;
  if (script === undefined) return coldShellProbe(server.sessions, argv, {});
  const { user, password } = credentials(env.MONGO_URI ?? "");
  server.sessions.push(user);
  if (server.users.get(user)?.password !== password)
    return { stderr: "MongoServerError: Authentication failed.\n", exitCode: 1 };
  return { stdout: evaluate(server, user, script, env) };
};

export const mongoExec =
  (server: MongoServer): RuntimeProviderShape["execStream"] =>
  (_target, options) =>
    Stream.unwrap(
      Effect.promise(async () => {
        await readStdin(options);
        return replyStream(serve(server, options.command, options.env ?? {}));
      }),
    );
