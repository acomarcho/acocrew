// Keeps what `load` gave for a key for `ms`, so asking again soon does not start another process. A load that
// fails is not kept, so the next ask tries again.
export function remember<T>(ms: number, load: (key: string) => Promise<T>) {
  const kept = new Map<string, { at: number; value: Promise<T> }>();
  return (key: string) => {
    const known = kept.get(key);
    if (known && Date.now() - known.at < ms) return known.value;
    const value = load(key);
    kept.set(key, { at: Date.now(), value });
    value.catch(() => kept.delete(key));
    return value;
  };
}
