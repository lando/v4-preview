import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { serviceCursor } from "./claims.ts";
import { numericPort } from "./lower-listen-port.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { droppedServiceKey, rewrittenServiceKey, unsupportedServiceKey } from "./service-diagnostics.ts";
import { hasAuthoredEnvironment } from "./service-option-environment.ts";

const generatedMemcachedPort = (command: unknown): number | undefined => {
  if (!Array.isArray(command) || command.length !== 5) return undefined;
  const [program, portFlag, portText, memoryFlag, size] = command;
  if (
    program !== "memcached" ||
    portFlag !== "-p" ||
    memoryFlag !== "-m" ||
    typeof portText !== "string" ||
    typeof size !== "string"
  )
    return undefined;
  const port = numericPort(portText);
  const numericSize = Number(size);
  return port !== undefined &&
    String(port) === portText &&
    (/^\d+$/.test(size) || (Number.isFinite(numericSize) && String(numericSize) === size))
    ? port
    : undefined;
};

export const lowerServiceMemory = (
  service: Record<string, unknown>,
  lowered: { readonly id: string; readonly patch: Readonly<Record<string, unknown>> },
  ctx: ServiceLoweringContext,
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const { id } = lowered;
  const patch: Record<string, unknown> = {};
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  let blocked = false;
  const search = id === "elasticsearch" || id === "opensearch";
  for (const key of ["mem", "plugins"] as const) {
    if (!Object.hasOwn(service, key)) continue;
    cursor.mapTo([key]);
    const relative = [key];
    if (key === "plugins" && search) {
      blocked = true;
      diagnostics.push(
        unsupportedServiceKey({
          ctx,
          relative,
          message: `Lando 4 cannot install ${id} plugins.`,
          remediation:
            "Lando 4 has no catalog plugin installation; build a custom image that installs them and set image:, or keep the app on Lando 3.",
        }),
      );
    } else if (key === "mem" && id === "memcached") {
      const mem = service.mem;
      const valid =
        (typeof mem === "number" && Number.isFinite(mem)) || (typeof mem === "string" && /^\d+$/u.test(mem));
      const inheritedCommand = ctx.inherited?.command;
      const commandPort = generatedMemcachedPort(inheritedCommand);
      const commandSource =
        // Lando 3 read no other command here.
        mapping(service.overrides).command !== undefined
          ? "authored"
          : inheritedCommand !== undefined && commandPort === undefined
            ? "established"
            : undefined;
      const port =
        numericPort(lowered.patch.port) ??
        commandPort ??
        (ctx.inherited?.port === undefined ? 11211 : numericPort(ctx.inherited.port));
      if (valid && commandSource === undefined && port !== undefined) {
        patch.command = ["memcached", "-p", String(port), "-m", String(mem)];
        diagnostics.push(
          rewrittenServiceKey({
            ctx,
            relative,
            message: "mem moved to the memcached command's -m option.",
            remediation: "Review the generated command.",
          }),
        );
      } else {
        diagnostics.push(
          droppedServiceKey({
            ctx,
            relative,
            message: !valid
              ? "mem requires a number or digit-string."
              : commandSource === "established"
                ? "The command from the established Landofile takes precedence over mem."
                : commandSource === "authored"
                  ? "The authored command takes precedence over mem."
                  : "Conversion cannot determine the inherited Memcached port.",
            remediation:
              valid && commandSource !== undefined
                ? `Keep the ${commandSource} command and add -m ${mem} to command.`
                : "Set a numeric memory size in MiB with -m in command.",
          }),
        );
      }
    } else if (key === "mem" && search) {
      const variable = id === "elasticsearch" ? "ES_JAVA_OPTS" : "OPENSEARCH_JAVA_OPTS";
      const environment = hasPlainObjectPrototype(lowered.patch.environment) ? lowered.patch.environment : {};
      const mem = service.mem;
      const valid = typeof mem === "string" && /^\d+[kmg]$/iu.test(mem);
      if (valid && !hasAuthoredEnvironment(service.environment, variable)) {
        patch.environment = { ...environment, [variable]: `-Xms${mem} -Xmx${mem}` };
        diagnostics.push(
          rewrittenServiceKey({
            ctx,
            relative,
            message: `mem moved to environment.${variable}.`,
            remediation: `Review the heap sizes in ${variable}.`,
          }),
        );
      } else {
        diagnostics.push(
          droppedServiceKey({
            ctx,
            relative,
            message: valid
              ? `The authored ${variable} takes precedence over mem.`
              : "Search heap memory requires an explicit unit.",
            remediation: valid
              ? `Set -Xms and -Xmx in the authored ${variable}.`
              : `Give a unit like 1024m and set -Xms1024m -Xmx1024m in environment.${variable}.`,
          }),
        );
      }
    } else {
      diagnostics.push(
        droppedServiceKey({
          ctx,
          relative,
          message: `${key} is not an option of ${id} in Lando 3 or Lando 4.`,
          remediation: `Remove ${key}.`,
        }),
      );
    }
  }
  return { patch, claims: cursor.claims, diagnostics, ...(blocked ? { blocked: true as const } : {}) };
};
