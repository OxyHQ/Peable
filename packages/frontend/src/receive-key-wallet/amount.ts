/** A typed FAIR amount (`"2.5"`, `"0,25"`) as base units, built from the digits and never from a float; `null` if invalid. */
export function parseFairBaseUnits(input: string, decimals = 8): bigint | null {
  const match = /^(\d{1,12})(?:[.,](\d*))?$/.exec(input.trim());
  if (!match) return null;
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) return null;
  return (
    BigInt(match[1] as string) * 10n ** BigInt(decimals) +
    BigInt(fraction.padEnd(decimals, '0') || '0')
  );
}
