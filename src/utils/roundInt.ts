/** `round(x, -places)` for an int: the nearest multiple of `10 ** places`, ties to even. */
export function roundToPowerOfTen(x: bigint, places: bigint): bigint {
  // Keeps a huge `places` from building a huge power of ten.
  if (places > BigInt((x < 0n ? -x : x).toString().length)) return 0n;
  const scale = 10n ** places;
  const remainder = x % scale;
  const truncated = x - remainder;
  const twice = 2n * (remainder < 0n ? -remainder : remainder);
  const awayFromZero = twice > scale || (twice === scale && (truncated / scale) % 2n !== 0n);
  return awayFromZero ? truncated + (x < 0n ? -scale : scale) : truncated;
}
