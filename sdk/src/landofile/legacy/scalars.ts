const INTEGER = /^(?:[0-9]+|0b[01]+|0o[0-7]+|0x[0-9a-fA-F]+)$/;
// Only the digit-first float form allows a sign; `.inf` is handled separately.
const FLOAT = /^(?:[-+]?[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/;
const RADIX: Readonly<Record<string, number>> = { "0b": 2, "0o": 8, "0x": 16 };

export const resolvePlainScalar = (text: string): string | number | boolean | null => {
  // Full-string matching must not accept a trailing newline via JavaScript's `$`.
  if (text.trim() !== text) return text;
  if (/^(?:|~|null|Null|NULL)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(text))
    return text.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (/^\.(?:nan|NaN|NAN)$/.test(text)) return Number.NaN;
  const negative = text.startsWith("-");
  const unsigned = negative || text.startsWith("+") ? text.slice(1) : text;
  if (INTEGER.test(unsigned)) {
    // js-yaml treats bare `-0` as 0, but applies the sign to `-00` and `-0x0`.
    if (unsigned === "0") return 0;
    const radix = RADIX[unsigned.slice(0, 2)] ?? 10;
    const magnitude = Number.parseInt(radix === 10 ? unsigned : unsigned.slice(2), radix);
    if (Number.isFinite(magnitude)) return negative ? -magnitude : magnitude;
  }
  if (FLOAT.test(text)) {
    const value = Number.parseFloat(text);
    if (Number.isFinite(value)) return value;
  }
  return text;
};
