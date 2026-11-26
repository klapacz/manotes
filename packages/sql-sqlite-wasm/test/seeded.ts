// Mulberry32. Keep seeds and failing traces stable across Node and browser versions.
export function seeded(seed: number) {
  return (limit: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let bits = Math.imul(seed ^ (seed >>> 15), seed | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);

    return ((bits ^ (bits >>> 14)) >>> 0) % limit;
  };
}
