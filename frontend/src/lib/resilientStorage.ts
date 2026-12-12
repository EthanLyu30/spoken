// Keep unsaved writes (including removals) authoritative until the next
// successful write, even if localStorage becomes readable again.
export function createResilientStorage(onFallback?: () => void) {
  const memory = new Map<string, string>();
  const overrides = new Set<string>();
  function getItem(key: string) {
    if (overrides.has(key)) {
      onFallback?.();
      return memory.get(key) ?? null;
    }
    try {
      const value = localStorage.getItem(key);
      if (value === null) memory.delete(key);
      else memory.set(key, value);
      return value;
    } catch {
      onFallback?.();
      return memory.get(key) ?? null;
    }
  }
  function entries(prefix: string) {
    const keys = new Set([...memory.keys()].filter(key => key.startsWith(prefix)));
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix)) keys.add(key);
      }
    } catch { onFallback?.(); }
    const result = new Map<string, string>();
    for (const key of keys) {
      const value = getItem(key);
      if (value !== null) result.set(key, value);
    }
    return result;
  }
  function setItem(key: string, value: string) {
    memory.set(key, value);
    try { localStorage.setItem(key, value); overrides.delete(key); }
    catch { overrides.add(key); onFallback?.(); }
  }
  function removeItem(key: string) {
    memory.delete(key);
    try { localStorage.removeItem(key); overrides.delete(key); }
    catch { overrides.add(key); onFallback?.(); }
  }
  return { getItem, entries, setItem, removeItem };
}

export const resilientStorage = createResilientStorage();
