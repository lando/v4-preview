import {
  DATA_VERSION_REFUSAL_MARKER,
  type ServiceDataVersion,
  type ServiceDataVersionFinding,
} from "./service-data-version.ts";

const dottedVersion = /^\d+(?:\.\d+)*$/u;
const validVersion = (value: string | undefined) =>
  value !== undefined && dottedVersion.test(value) ? value : undefined;

export const compareDataSeries = (a: string, b: string, depth: 1 | 2): -1 | 0 | 1 | undefined => {
  if (validVersion(a) === undefined || validVersion(b) === undefined) return undefined;
  const left = a.split(".").slice(0, depth).map(BigInt);
  const right = b.split(".").slice(0, depth).map(BigInt);
  if (left.length !== depth || right.length !== depth) return undefined;
  for (const [index, component] of left.entries()) {
    const other = right[index] ?? 0n;
    if (component !== other) return component < other ? -1 : 1;
  }
  return 0;
};

const compilePattern = (source: string, flags: "gu" | "u") => {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/**
 * Records which server version an acquired image holds, read only from the variable the service type
 * names. An image that does not state a usable version keeps its id and gets no version.
 */
export const stampDataVersionImage = (
  contract: ServiceDataVersion,
  image: { readonly imageId?: string; readonly env?: Readonly<Record<string, string>> },
): ServiceDataVersion => {
  if (contract.series === undefined) return contract;
  const { image: _image, imageId: _imageId, ...series } = contract.series;
  const rule = series.imageVersion;
  const stated = rule === undefined ? undefined : image.env?.[rule.env];
  const version =
    rule === undefined || stated === undefined
      ? undefined
      : validVersion(compilePattern(rule.pattern, "u")?.exec(stated)?.[1]);
  const components = version?.split(".") ?? [];
  return {
    ...contract,
    series: {
      ...series,
      ...(components.length < series.depth ? {} : { image: components.slice(0, series.depth).join(".") }),
      ...(image.imageId === undefined ? {} : { imageId: image.imageId }),
    },
  };
};

const INNODB_DICTIONARY_HEADER_BYTES = 38;
const INNODB_VERSION_MIN = 80000;
const INNODB_VERSION_MAX = 999999;

const parseInnoDbDictionaryVersion = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const tokens = trimmed.split(/\s+/u);
  if (tokens.length !== INNODB_DICTIONARY_HEADER_BYTES) return undefined;
  const bytes: number[] = [];
  for (const token of tokens) {
    if (!/^\d+$/u.test(token)) return undefined;
    const value = Number(token);
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
    bytes.push(value);
  }
  const b8 = bytes[8];
  const b9 = bytes[9];
  const b10 = bytes[10];
  const b11 = bytes[11];
  if (
    b8 === undefined ||
    b9 === undefined ||
    b10 === undefined ||
    b11 === undefined ||
    bytes[24] !== 0 ||
    bytes[25] !== 8 ||
    bytes[34] !== 255 ||
    bytes[35] !== 255 ||
    bytes[36] !== 255 ||
    bytes[37] !== 254
  )
    return undefined;
  const versionInt = b8 * 0x1000000 + (b9 << 16) + (b10 << 8) + b11;
  if (versionInt < INNODB_VERSION_MIN || versionInt > INNODB_VERSION_MAX) return undefined;
  const major = Math.floor(versionInt / 10000);
  const minor = Math.floor((versionInt % 10000) / 100);
  const patch = versionInt % 100;
  return `${major}.${minor}.${patch}`;
};

export type ParsedDataVersionRecords =
  | { readonly kind: "verified"; readonly version: string }
  | { readonly kind: "floor"; readonly version: string };

export const evaluateDataVersionRecords = (
  contents: ReadonlyMap<string, string>,
  contract: ServiceDataVersion,
): ParsedDataVersionRecords | undefined => {
  const series = contract.series;
  if (series === undefined) return undefined;
  let textHighest: string | undefined;
  let headerHighest: string | undefined;
  for (const record of series.records) {
    const raw = contents.get(record.path);
    if (raw === undefined) continue;
    if (record.format === "innodb-dictionary-header") {
      const version = parseInnoDbDictionaryVersion(raw);
      if (version === undefined) return undefined;
      if (headerHighest === undefined || compareDataSeries(version, headerHighest, series.depth) === 1)
        headerHighest = version;
      continue;
    }
    const pattern = compilePattern(record.pattern, "gu");
    if (pattern === undefined) continue;
    for (const match of raw.matchAll(pattern)) {
      const version = validVersion(match[1]);
      if (version === undefined || version.split(".").length < series.depth) continue;
      if (textHighest === undefined || compareDataSeries(version, textHighest, series.depth) === 1)
        textHighest = version;
    }
  }
  const toSeries = (value: string | undefined) => value?.split(".").slice(0, series.depth).join(".");
  const textSeries = toSeries(textHighest);
  const headerSeries = toSeries(headerHighest);
  if (headerSeries !== undefined && textSeries !== undefined) {
    const cmp = compareDataSeries(headerSeries, textSeries, series.depth);
    if (cmp === -1) return { kind: "floor", version: textSeries };
    return { kind: "verified", version: cmp === 1 ? headerSeries : textSeries };
  }
  if (headerSeries !== undefined) return { kind: "verified", version: headerSeries };
  if (textSeries !== undefined) return { kind: "verified", version: textSeries };
  return undefined;
};

const markerPattern = new RegExp(
  `^${DATA_VERSION_REFUSAL_MARKER} data=(?<data>[\\d.]+) image=(?<image>[\\d.]+):`,
  "u",
);
const capturedVersion = (match: RegExpExecArray, side: "data" | "image") => {
  const major = match.groups?.[`${side}Major`];
  const minor = match.groups?.[`${side}Minor`];
  return validVersion(
    match.groups?.[side] ??
      (major === undefined || minor === undefined ? undefined : `${major}.${Number(minor)}`),
  );
};

export const classifyDataVersionRefusal = (
  contract: ServiceDataVersion,
  input: { readonly exitCode: number | undefined; readonly lines: readonly string[] },
): { readonly finding: ServiceDataVersionFinding; readonly hint?: string } | undefined => {
  if (input.exitCode === 0) return undefined;
  const newestFirst = [...input.lines].reverse();
  for (const line of newestFirst) {
    const marker = markerPattern.exec(line);
    if (marker === null) continue;
    const dataVersion = capturedVersion(marker, "data");
    const imageVersion = capturedVersion(marker, "image");
    if (dataVersion !== undefined && imageVersion !== undefined) {
      return { finding: { direction: "downgrade", evidence: "guard", dataVersion, imageVersion } };
    }
  }
  const nativePatterns = contract.refusals.flatMap((refusal) => {
    if (
      refusal.exitCodes !== undefined &&
      (input.exitCode === undefined || !refusal.exitCodes.includes(input.exitCode))
    )
      return [];
    const pattern = compilePattern(refusal.pattern, "u");
    return pattern === undefined ? [] : [{ refusal, pattern }];
  });
  for (const line of newestFirst) {
    for (const { refusal, pattern } of nativePatterns) {
      const match = pattern.exec(line);
      if (match === null) continue;
      const dataVersion = capturedVersion(match, "data");
      const imageVersion = capturedVersion(match, "image");
      const comparison =
        refusal.direction === "compare" && dataVersion !== undefined && imageVersion !== undefined
          ? compareDataSeries(dataVersion, imageVersion, contract.series?.depth ?? 1)
          : undefined;
      const direction =
        refusal.direction === "compare"
          ? comparison === 1
            ? "downgrade"
            : comparison === -1
              ? "upgrade"
              : "incompatible"
          : refusal.direction;
      return {
        finding: {
          direction,
          evidence: "server",
          ...(dataVersion === undefined ? {} : { dataVersion }),
          ...(imageVersion === undefined ? {} : { imageVersion }),
        },
        ...(refusal.hint === undefined ? {} : { hint: refusal.hint }),
      };
    }
  }
};
