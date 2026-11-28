/** Round to `digits` decimals; null/undefined stay null (mirrors SQL round() on NULL). */
export function round(value: number | null | undefined, digits = 0): number | null {
  if (value == null) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
