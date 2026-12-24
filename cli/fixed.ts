/**
 * Rounds half-up at `digits` decimals over the value's shortest decimal text.
 *
 * Deliberately not `toFixed`: JS rounds the binary value, so 2.15 prints as 2.1 while
 * 2.25 prints as 2.3, and no second language reproduces that cheaply. The Blood renderers
 * (`native/blood/tui_frame.blood`, `native/blood/scan_diag_frame.blood`) implement this
 * same rule, so an output frame is a function of the value rather than of a runtime's
 * float formatting.
 */
export function fixed(value: number, digits: number): string {
  const negative = value < 0;
  const text = Math.abs(value).toString();
  if (text.includes("e"))
    return negative ? `-${Math.abs(value).toFixed(digits)}` : value.toFixed(digits);
  const [wholePart = "0", fracPart = ""] = text.split(".");
  const paddedFrac = `${fracPart}${"0".repeat(digits + 1)}`;
  const keep = paddedFrac.slice(0, digits);
  const nextDigit = paddedFrac.charAt(digits);
  const scaled = Number(`${wholePart}${keep}`) + (nextDigit >= "5" ? 1 : 0);
  const digitsText = String(scaled).padStart(digits + 1, "0");
  const whole = digits === 0 ? digitsText : digitsText.slice(0, digitsText.length - digits);
  const frac = digits === 0 ? "" : digitsText.slice(digitsText.length - digits);
  return `${negative ? "-" : ""}${whole}${digits === 0 ? "" : `.${frac}`}`;
}
