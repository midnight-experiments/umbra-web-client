/**
 * The tokens the wallet's pages name, and an amount of base units as a figure. Shared by the standalone page
 * (`./main.ts`) and the connector page's own view of the wallet (`../connector/home.ts`).
 */

/** The shielded test tokens of Preprod the page names; any other token type is shown by its first bytes, in base units. */
const TOKENS: Record<string, { symbol: string; decimals: number }> = {
  "087d1d5d35316e7e25a1b069ac302742547d784f46410deb4d20266fd3ea9f1f": { symbol: "twETH", decimals: 18 },
  a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5: { symbol: "twUSDC", decimals: 6 },
  ccfdc19774aea0e419bc53a6e65e0d13792e858dde64c7383ca4586aebb96975: { symbol: "pssUSD", decimals: 6 },
};

/** The unshielded tokens the page names: Night, the ledger's native token, whose type is 32 zero bytes. */
const UNSHIELDED_TOKENS: Record<string, { symbol: string; decimals: number }> = {
  [`${"0".repeat(64)}`]: { symbol: "NIGHT", decimals: 6 },
};

/** Dust's decimals: a speck is 10^-15 DUST. */
export const DUST_DECIMALS = 15;

export const tokenOf = (type: string): { symbol: string; decimals: number } => TOKENS[type] ?? { symbol: `${type.slice(0, 8)}…`, decimals: 0 };
export const unshieldedTokenOf = (type: string): { symbol: string; decimals: number } => UNSHIELDED_TOKENS[type] ?? { symbol: `${type.slice(0, 8)}…`, decimals: 0 };

/** An amount of base units as a figure: the whole part grouped, at most eight decimals, cut and not rounded. */
export function units(value: string, decimals: number): string {
  if (decimals === 0) return BigInt(value).toLocaleString("en-US");
  const digits = value.padStart(decimals + 1, "0");
  const whole = BigInt(digits.slice(0, -decimals)).toLocaleString("en-US");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction.slice(0, 8)}`;
}
