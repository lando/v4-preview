import { COMMAND_WARNING_CODES, type DataTransferResult, type LandoCommandWarning } from "@lando/sdk/schema";

const code = "LANDO_SCRATCH_FORK_LARGE_COPY";

export const scratchForkCopyWarnings = ({ sizeBytes }: DataTransferResult): readonly LandoCommandWarning[] =>
  sizeBytes === undefined || sizeBytes < 1024 ** 3
    ? []
    : [
        {
          code,
          message: `The scratch fork copied ${sizeBytes} bytes of file content.`,
          remediation: COMMAND_WARNING_CODES[code].remediation,
          context: { bytes: String(sizeBytes) },
        },
      ];
