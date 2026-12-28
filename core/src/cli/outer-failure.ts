const UNREDACTABLE = "Lando failed. Failure details could not be safely redacted.";

const describe = (error: unknown): string => {
  try {
    return String(error);
  } catch {
    return UNREDACTABLE;
  }
};

export const safeOuterFailure = async (
  error: unknown,
  loadRedaction = () => import("@lando/redaction/service"),
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> => {
  const environment = { ...hostEnv };
  let redaction: Awaited<ReturnType<typeof loadRedaction>>;
  try {
    redaction = await loadRedaction();
  } catch {
    return UNREDACTABLE;
  }
  try {
    return redaction
      .createStandaloneRedactor("secrets", { hostEnv: environment })
      .redactString(describe(error));
  } catch {
    return UNREDACTABLE;
  }
};
