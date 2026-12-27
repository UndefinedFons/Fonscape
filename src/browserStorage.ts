type StorageArea = "localStorage" | "sessionStorage";

// Accessing the storage property itself can throw in restricted browsing contexts.
export function readStorage(area: StorageArea, key: string): string | null {
  try {
    return globalThis[area].getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(area: StorageArea, key: string, value: string | null): void {
  try {
    if (value === null) globalThis[area].removeItem(key);
    else globalThis[area].setItem(key, value);
  } catch {
    // Preferences and view deduplication still work in memory.
  }
}
