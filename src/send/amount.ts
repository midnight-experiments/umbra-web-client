/**
 * An amount as a person types it in Send. A phone's decimal pad shows the decimal separator of the device's region: a
 * comma in many regions, and no dot. One dot or one comma is read as the decimal separator, with digits on both
 * sides; no separator of thousands is read, so "1,000" is one and "1,000.5" is no amount.
 */

/** The text of the amount field as it is shown: a comma written as a dot. */
export function amountTyped(text: string): string {
  return text.replace(/,/g, ".");
}

/** A decimal amount as a token's base units; undefined for text that is no amount of at most that many decimals. */
export function parseUnits(text: string, decimals: number): bigint | undefined {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(text.trim());
  if (match === null) return undefined;
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return undefined;
  return BigInt(match[1]! + fraction.padEnd(decimals, "0"));
}
