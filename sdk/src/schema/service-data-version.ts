import { Schema } from "effect";

import { PortablePath } from "./primitives.ts";

export const ServiceDataVersionRecord = Schema.Union([
  Schema.Struct({
    path: PortablePath.annotate({ description: "Container path to the database version record." }),
    pattern: Schema.String.annotate({ description: "Regular expression whose first capture is a version." }),
    format: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    path: PortablePath.annotate({ description: "Container path to the database version record." }),
    format: Schema.Literal("innodb-dictionary-header").annotate({
      description: "Binary format of the database version record.",
    }),
    pattern: Schema.optionalKey(Schema.Never),
  }),
]).annotate({
  identifier: "ServiceDataVersionRecord",
  description: "A database-owned file and how to read a version from it.",
});
export type ServiceDataVersionRecord = typeof ServiceDataVersionRecord.Type;

export const ServiceDataVersionRefusal = Schema.Struct({
  pattern: Schema.String.annotate({ description: "Regular expression matched against a single log line." }),
  exitCodes: Schema.optionalKey(Schema.Array(Schema.Int)).annotate({
    description: "Exit codes required for this diagnostic to count as a refusal.",
  }),
  direction: Schema.Literals(["downgrade", "upgrade", "incompatible", "compare"]).annotate({
    description: "Refusal direction, or compare to determine it from captured versions.",
  }),
  hint: Schema.optionalKey(Schema.String).annotate({ description: "Product-specific recovery advice." }),
}).annotate({
  identifier: "ServiceDataVersionRefusal",
  description: "How to recognize a database's native refusal to open data from another version.",
});
export type ServiceDataVersionRefusal = typeof ServiceDataVersionRefusal.Type;

export const ServiceDataImageVersion = Schema.Struct({
  env: Schema.String.annotate({ description: "Image environment variable that states the server version." }),
  pattern: Schema.String.annotate({
    description: "Regular expression whose first capture is the version in that variable.",
  }),
}).annotate({
  identifier: "ServiceDataImageVersion",
  description: "Where a database image states its server version.",
});
export type ServiceDataImageVersion = typeof ServiceDataImageVersion.Type;

export const ServiceDataMigrationCommand = Schema.Struct({
  command: Schema.NonEmptyArray(Schema.String).annotate({
    description:
      "Command and arguments, run as root with the image's entrypoint bypassed. Plans persist them, so they never carry a secret.",
  }),
  mounts: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Container paths the command reads from the service's own bind and inline mounts, such as a server configuration file. Lando attaches, read-only, each mount that is one of these paths or a directory above it, except one that holds the data directory. Both commands get the mounts of the service as it is about to run. A path the service does not mount is left out.",
  }),
}).annotate({
  identifier: "ServiceDataMigrationCommand",
  description: "A one-off command in a database image that reads or writes a dump.",
});
export type ServiceDataMigrationCommand = typeof ServiceDataMigrationCommand.Type;

export const ServiceDataMigration = Schema.Struct({
  dump: ServiceDataMigrationCommand.annotate({
    description:
      "Runs in the old image with the data volume at its usual target. Writes a dump to standard output and must leave the data openable by the old server.",
  }),
  load: ServiceDataMigrationCommand.annotate({
    description:
      "Runs in the new image with an empty directory at the data volume's target. Reads the dump from standard input and builds the new data directory there. Exits 0 only once the whole dump is loaded and flushed to disk, and leaves the directory with the owner and mode the new server needs.",
  }),
  image: Schema.optionalKey(Schema.String).annotate({
    description:
      "Repository whose `<repository>:<version>` image can run the old server when nothing the app used before is available.",
  }),
  reasons: Schema.Record(
    Schema.String,
    Schema.Struct({
      message: Schema.String.annotate({
        description: "What went wrong. `{detail}` stands for the text after the code.",
      }),
      remediation: Schema.String.annotate({ description: "What the user can do about it." }),
    }),
  ).annotate({ description: "What each reason code a command can report means." }),
  notes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
    description:
      "A sentence for each note code a command that succeeds can report. `{detail}` stands for the text after the code.",
  }),
}).annotate({
  identifier: "ServiceDataMigration",
  description:
    "Commands that move data to another version when the new server cannot open the old data. A command that fails exits nonzero after writing one `lando-data-migration-reason <code> [detail]` line to standard error. One that succeeds can write any number of `lando-data-migration-note <code> [detail]` lines there. Both get LANDO_DATA_DIR, LANDO_DATA_FROM, and LANDO_DATA_TO.",
});
export type ServiceDataMigration = typeof ServiceDataMigration.Type;

export const ServiceDataVersion = Schema.Struct({
  target: PortablePath.annotate({ description: "Mount target of the database's persisted data." }),
  label: Schema.String.annotate({ description: "Database product name for diagnostics." }),
  series: Schema.optionalKey(
    Schema.Struct({
      imageVersion: Schema.optionalKey(ServiceDataImageVersion).annotate({
        description: "Service-type rule for reading the server version from the image.",
      }),
      image: Schema.optionalKey(Schema.String).annotate({
        description: "Version series the engine read from the acquired image; never set by a service type.",
      }),
      imageId: Schema.optionalKey(Schema.String).annotate({
        description:
          "Local id of the image the engine read, which in an applied plan is the image the service runs; never set by a service type.",
      }),
      depth: Schema.Literals([1, 2]).annotate({ description: "Number of significant version components." }),
      records: Schema.Array(ServiceDataVersionRecord).annotate({ description: "On-disk version records." }),
      upgrade: Schema.Union([Schema.Literals(["in-place", "unsupported"]), ServiceDataMigration]).annotate({
        description:
          "How data moves to a newer version: the new server upgrades it in place, a migration rewrites it, or Lando refuses.",
      }),
    }),
  ).annotate({ description: "Evidence and policy for comparing versions before activation." }),
  refusals: Schema.Array(ServiceDataVersionRefusal).annotate({ description: "Native startup refusals." }),
}).annotate({
  identifier: "ServiceDataVersion",
  description: "Service-type rules for comparing the selected database image with existing storage.",
});
export type ServiceDataVersion = typeof ServiceDataVersion.Type;

export const ServiceDataVersionFinding = Schema.Struct({
  direction: Schema.Literals(["downgrade", "upgrade", "incompatible"]).annotate({
    description: "Kind of incompatible version change.",
  }),
  dataVersion: Schema.optionalKey(Schema.String).annotate({ description: "Version observed on storage." }),
  imageVersion: Schema.optionalKey(Schema.String).annotate({
    description: "Version of the selected server.",
  }),
  evidence: Schema.Literals(["record", "running-image", "guard", "server"]).annotate({
    description: "Source that established the refusal.",
  }),
}).annotate({
  identifier: "ServiceDataVersionFinding",
  description: "Version mismatch and its supporting evidence, reported by a startup failure.",
});
export type ServiceDataVersionFinding = typeof ServiceDataVersionFinding.Type;

export const DATA_VERSION_REFUSAL_MARKER = "lando-data-version-refused";

/** Starts the one standard-error line in which a migration command says why it failed. */
export const DATA_MIGRATION_REASON_MARKER = "lando-data-migration-reason";

/** Starts each standard-error line in which a migration command tells the user about data it moved. */
export const DATA_MIGRATION_NOTE_MARKER = "lando-data-migration-note";
