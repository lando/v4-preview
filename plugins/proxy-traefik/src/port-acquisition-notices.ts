export const PORT_HELPER_OPT_OUT_HINT =
  "To stop future offers, run `lando config set router.portHelper false`.";

export type HelperNotice = {
  readonly kind: "helper";
  readonly reason: string;
  readonly message: string;
  readonly remediation?: string;
};

export type AcquisitionNotice =
  | HelperNotice
  | { readonly kind: "occupied"; readonly message: string; readonly remediation: string }
  | { readonly kind: "info"; readonly message: string };

export const noticeText = (notice: AcquisitionNotice): string =>
  "remediation" in notice ? `${notice.message} ${notice.remediation}` : notice.message;
