/** KVStore.list 按 UTF-16 字典序排列。上界跳过整个前缀区间，包括含 U+FFFF 的键。 */
function lowerBound(keys: readonly string[], prefix: string, upper = false): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (keys[mid] < prefix || (upper && keys[mid].startsWith(prefix))) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function containsKey(keys: readonly string[], key: string): boolean {
  return keys[lowerBound(keys, key)] === key;
}

export function keysWithPrefix(keys: readonly string[], prefix: string): string[] {
  const start = lowerBound(keys, prefix);
  if (!keys[start]?.startsWith(prefix)) return [];
  return keys.slice(start, lowerBound(keys, prefix, true));
}
