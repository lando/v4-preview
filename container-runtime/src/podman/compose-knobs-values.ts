import { numberText } from "@lando/sdk/yaml";
import { Result } from "effect";

/** A Compose knob value the create request cannot represent. */
export interface InvalidKnob {
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export type KnobResult<A> = Result.Result<A, InvalidKnob>;

const invalid = (message: string, details: Readonly<Record<string, unknown>>): KnobResult<never> =>
  Result.fail({ message, details });

interface DeviceKnob {
  readonly source: string;
  readonly target?: string | undefined;
  readonly permissions?: string | undefined;
}

interface UlimitKnob {
  readonly soft: number | string;
  readonly hard: number | string;
}

interface LoggingKnob {
  readonly driver?: string | undefined;
  readonly options?: Readonly<Record<string, string | number | null>> | undefined;
}

// YAML 1.1 truthiness, which is how Compose spells booleans that survive as
// strings through a Landofile round trip.
const TRUTHY_SPELLINGS = new Set(["true", "1", "yes", "on"]);
const FALSY_SPELLINGS = new Set(["false", "0", "no", "off"]);
const INTEGER_TEXT = /^[+-]?\d+$/u;

const safeInteger = (value: number): number | undefined => (Number.isSafeInteger(value) ? value : undefined);

export const knobBoolean = (
  knob: string,
  value: boolean | string | undefined,
): KnobResult<boolean | undefined> => {
  if (value === undefined || typeof value === "boolean") return Result.succeed(value);

  const spelling = value.toLowerCase();
  if (TRUTHY_SPELLINGS.has(spelling)) return Result.succeed(true);
  if (FALSY_SPELLINGS.has(spelling)) return Result.succeed(false);

  return invalid(`Compose runtime knob \`${knob}\` is not a boolean.`, { knob, value });
};

const scalarText = (value: string | number | boolean | null): string =>
  value === null ? "" : typeof value === "number" ? numberText(value) : String(value);

export const scalarTextMap = (
  values: Readonly<Record<string, string | number | boolean | null>> | undefined,
): Record<string, string> | undefined =>
  values === undefined
    ? undefined
    : Object.fromEntries(Object.entries(values).map(([key, value]) => [key, scalarText(value)]));

export const groupEntries = (groups: ReadonlyArray<string | number> | undefined) =>
  groups?.map((group) => scalarText(group));

export const deviceMappings = (devices: ReadonlyArray<DeviceKnob> | undefined) =>
  devices?.map((device) => ({
    PathOnHost: device.source,
    PathInContainer: device.target ?? device.source,
    CgroupPermissions: device.permissions ?? "rwm",
  }));

const ulimitEntry = (name: string, limit: UlimitKnob) => {
  const bound = (label: "soft" | "hard", value: number | string): KnobResult<number> => {
    const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
    if ((typeof value === "string" && !INTEGER_TEXT.test(value)) || !Number.isSafeInteger(parsed)) {
      return invalid(`Compose runtime knob \`ulimits.${name}\` requires an integer ${label} limit.`, {
        knob: "ulimits",
        limit: name,
        bound: label,
        value,
      });
    }
    return Result.succeed(parsed);
  };

  return Result.all({ soft: bound("soft", limit.soft), hard: bound("hard", limit.hard) }).pipe(
    Result.map(({ soft, hard }) => ({ Name: name, Soft: soft, Hard: hard })),
  );
};

export const ulimitEntries = (ulimits: Readonly<Record<string, UlimitKnob>> | undefined) =>
  ulimits === undefined
    ? Result.succeed(undefined)
    : Result.all(Object.entries(ulimits).map(([name, limit]) => ulimitEntry(name, limit)));

export const positiveInteger = (knob: string, value: number | undefined): KnobResult<number | undefined> => {
  if (value === undefined) return Result.succeed(undefined);
  return safeInteger(value) !== undefined && value > 0
    ? Result.succeed(value)
    : invalid(`Compose runtime knob \`${knob}\` requires a positive integer.`, { knob, value });
};

/**
 * Whole seconds the way docker/compose `ToSeconds` truncates a duration. The value is checked
 * before truncation so a negative fraction cannot become -0, and zero is an explicit timeout.
 */
export const wholeSeconds = (knob: string, value: number | undefined): KnobResult<number | undefined> => {
  if (value === undefined) return Result.succeed(undefined);
  const seconds = safeInteger(Number.isFinite(value) && value >= 0 ? Math.trunc(value) + 0 : Number.NaN);
  return seconds === undefined
    ? invalid(`Compose runtime knob \`${knob}\` requires a non-negative duration.`, { knob, value })
    : Result.succeed(seconds);
};

// Podman refuses these drivers over a remote connection, which is the only way
// the bundled providers ever talk to it. Every other driver name is an operand
// Podman validates itself, so this is a rejection list, not an allowlist.
const REMOTE_INVALID_LOG_DRIVERS = new Set(["passthrough", "passthrough-tty"]);

export const logConfig = (logging: LoggingKnob | undefined) => {
  if (logging === undefined) return Result.succeed(undefined);

  if (logging.driver !== undefined && REMOTE_INVALID_LOG_DRIVERS.has(logging.driver)) {
    return invalid(
      `Compose logging driver \`${logging.driver}\` cannot be used through Lando's remote Podman API. Choose a remote-compatible driver such as \`k8s-file\`, \`json-file\`, \`journald\`, or \`none\`, or remove \`logging.driver\`.`,
      { knob: "logging", driver: logging.driver },
    );
  }

  const options = scalarTextMap(logging.options);
  return Result.succeed({
    ...(logging.driver === undefined ? {} : { Type: logging.driver }),
    ...(options === undefined ? {} : { Config: options }),
  });
};

interface ResourcesKnob {
  readonly limits?:
    | {
        readonly cpus?: number | string | undefined;
        readonly memory?: number | undefined;
        readonly pids?: number | string | undefined;
      }
    | undefined;
  readonly reservations?: { readonly memory?: number | undefined } | undefined;
}

const DECIMAL_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;
const RESOURCES_KNOB = "deploy.resources";

// Compose applies a memory value only when it is set to more than zero; zero means no limit.
const memoryBytes = (field: string, value: number | undefined): KnobResult<number | undefined> => {
  if (value === undefined || value === 0) return Result.succeed(undefined);
  return safeInteger(value) !== undefined && value > 0
    ? Result.succeed(value)
    : invalid(`Compose runtime knob \`${RESOURCES_KNOB}.${field}\` requires a non-negative byte size.`, {
        knob: RESOURCES_KNOB,
        field,
        value,
      });
};

const nanoCpus = (value: number | string | undefined): KnobResult<number | undefined> => {
  if (value === undefined) return Result.succeed(undefined);
  const cpus = typeof value === "number" ? value : DECIMAL_TEXT.test(value) ? Number(value) : Number.NaN;
  const details = { knob: RESOURCES_KNOB, field: "limits.cpus", value };
  if (!Number.isFinite(cpus) || cpus < 0) {
    return invalid(
      `Compose runtime knob \`${RESOURCES_KNOB}.limits.cpus\` requires a non-negative number.`,
      details,
    );
  }
  // The engine takes whole nanoCPUs; a value past the safe-integer range serializes as null.
  const nano = Math.round(cpus * 1e9);
  if (safeInteger(nano) === undefined) {
    return invalid(
      `Compose runtime knob \`${RESOURCES_KNOB}.limits.cpus\` exceeds the largest CPU limit a container engine accepts (${Math.floor(Number.MAX_SAFE_INTEGER / 1e9)}).`,
      details,
    );
  }
  return Result.succeed(nano === 0 ? undefined : nano);
};

// Compose sets a process limit only when it is above zero; 0 and -1 both mean no limit.
const pidsLimit = (value: number | string | undefined): KnobResult<number | undefined> => {
  if (value === undefined) return Result.succeed(undefined);
  const pids = safeInteger(
    typeof value === "number" ? value : INTEGER_TEXT.test(value) ? Number.parseInt(value, 10) : Number.NaN,
  );
  if (pids === undefined) {
    return invalid(`Compose runtime knob \`${RESOURCES_KNOB}.limits.pids\` requires an integer.`, {
      knob: RESOURCES_KNOB,
      field: "limits.pids",
      value,
    });
  }
  return Result.succeed(pids > 0 ? pids : undefined);
};

export const resourceControls = (
  resources: ResourcesKnob | undefined,
): KnobResult<Record<string, number> | undefined> => {
  if (resources === undefined) return Result.succeed(undefined);
  return Result.all({
    Memory: memoryBytes("limits.memory", resources.limits?.memory),
    NanoCpus: nanoCpus(resources.limits?.cpus),
    PidsLimit: pidsLimit(resources.limits?.pids),
    MemoryReservation: memoryBytes("reservations.memory", resources.reservations?.memory),
  }).pipe(
    Result.map((values) => {
      const controls = Object.entries(values).filter(
        (entry): entry is [string, number] => entry[1] !== undefined,
      );
      return controls.length === 0 ? undefined : Object.fromEntries(controls);
    }),
  );
};

interface DeviceRequestKnob {
  readonly capabilities?: ReadonlyArray<string> | undefined;
  readonly count?: number | string | undefined;
  readonly device_ids?: ReadonlyArray<string> | undefined;
  readonly driver?: string | undefined;
  readonly options?: Readonly<Record<string, string | number | boolean | null>> | undefined;
}

// Compose reads a request with neither count nor device_ids as every device, and "all" as -1.
const deviceCount = (knob: string, request: DeviceRequestKnob): KnobResult<number> => {
  const { count } = request;
  if (count === undefined) return Result.succeed(request.device_ids === undefined ? -1 : 0);
  if (typeof count === "number") return Result.succeed(count);
  if (count.toLowerCase() === "all") return Result.succeed(-1);
  const parsed = safeInteger(INTEGER_TEXT.test(count) ? Number.parseInt(count, 10) : Number.NaN);
  return parsed === undefined
    ? invalid(`Compose runtime knob \`${knob}\` requires a count of "all" or an integer.`, {
        knob,
        value: count,
      })
    : Result.succeed(parsed);
};

const deviceRequest = (knob: string, request: DeviceRequestKnob) => {
  const options = scalarTextMap(request.options);
  return deviceCount(knob, request).pipe(
    Result.map((count) => ({
      ...(request.driver === undefined ? {} : { Driver: request.driver }),
      Count: count,
      ...(request.device_ids === undefined ? {} : { DeviceIDs: request.device_ids }),
      Capabilities: [request.capabilities ?? []],
      ...(options === undefined ? {} : { Options: options }),
    })),
  );
};

export type DeviceRequest = Result.Result.Success<ReturnType<typeof deviceRequest>>;

const deviceRequests = (
  knob: string,
  requests: ReadonlyArray<DeviceRequestKnob> | undefined,
): KnobResult<ReadonlyArray<DeviceRequest> | undefined> =>
  requests === undefined
    ? Result.succeed(undefined)
    : Result.all(requests.map((request) => deviceRequest(knob, request)));

/** Compose adds the `gpu` capability to every `gpus` request; `all` is one request for every GPU. */
export const gpuDeviceRequests = (gpus: "all" | ReadonlyArray<DeviceRequestKnob> | undefined) =>
  deviceRequests(
    "gpus",
    (gpus === "all" ? [{ count: "all" }] : gpus)?.map((request) => ({
      ...request,
      capabilities: [...(request.capabilities ?? []), "gpu"],
    })),
  );

export const reservedDeviceRequests = (devices: ReadonlyArray<DeviceRequestKnob> | undefined) =>
  deviceRequests(`${RESOURCES_KNOB}.reservations.devices`, devices);
