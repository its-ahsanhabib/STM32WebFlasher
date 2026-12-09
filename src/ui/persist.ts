import { useEffect, useState } from 'react';

const PREFIX = 'stm32wf.';

/** Reads a JSON value saved by `save`; `fallback` when missing, unreadable or rejected by `parse`. */
export function load<T>(key: string, fallback: T, parse: (x: unknown) => T | null = (x) => x as T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw === null) return fallback;
    return parse(JSON.parse(raw)) ?? fallback;
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage full or disabled: settings just are not remembered */
  }
}

/** useState that is remembered in localStorage between visits. */
export function usePersistent<T>(key: string, initial: T, parse?: (x: unknown) => T | null) {
  const [v, setV] = useState<T>(() => load(key, initial, parse));
  useEffect(() => save(key, v), [key, v]);
  return [v, setV] as const;
}
