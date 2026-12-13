import { Context } from "effect";

/**
 * Absolute directory the current invocation runs from: the CLI's working
 * directory, the MCP call's effective directory (its `appPath` when given), an
 * event step's resolved directory, or the library runtime's captured `cwd`.
 * Every invoker provides it. Resolve relative command inputs against it, never
 * against `process.cwd()`, which belongs to the host process. Consumers that
 * need a physical host directory resolve it on demand, not at bootstrap.
 */
export class RuntimeCwd extends Context.Service<RuntimeCwd, string>()("@lando/core/RuntimeCwd") {}
