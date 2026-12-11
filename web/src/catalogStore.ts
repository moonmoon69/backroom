/**
 * T3's model catalog as the page holds it: one read shared by everything that shows a model, and each read that lands
 * reaches all of them, so a model T3 has added since the page loaded gets its name and options wherever it is shown.
 */
import type { CatalogEntry } from "./types.ts";

export const CATALOG_MAX_AGE_MS = 60_000;

export class CatalogStore {
  private reading: { at: number; value: Promise<CatalogEntry[]> } | null = null;
  private held: CatalogEntry[] | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly read: () => Promise<CatalogEntry[]>;
  private readonly now: () => number;

  constructor(read: () => Promise<CatalogEntry[]>, now: () => number = Date.now) {
    this.read = read;
    this.now = now;
  }

  /** The catalog last read; null until a first read has ended. */
  current = (): CatalogEntry[] | null => this.held;

  /** Whether anything on the page is showing the catalog. */
  get watched(): boolean {
    return this.listeners.size > 0;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * The catalog, read again once the last read is a minute old, or now with `fresh` (after a model refresh). Only the
   * newest read is kept. A read that fails is tried again on the next call; with nothing held yet it leaves an empty
   * catalog, so what waits on one can go on without it.
   */
  load(fresh = false): Promise<CatalogEntry[]> {
    if (fresh || !this.reading || this.now() - this.reading.at > CATALOG_MAX_AGE_MS) {
      const value: Promise<CatalogEntry[]> = this.read().then(
        (entries) => {
          if (this.reading?.value === value) this.hold(entries);
          return entries;
        },
        (error: unknown) => {
          if (this.reading?.value === value) {
            this.reading = null;
            if (this.held === null) this.hold([]);
          }
          throw error;
        },
      );
      this.reading = { at: this.now(), value };
    }
    return this.reading.value;
  }

  private hold(entries: CatalogEntry[]): void {
    this.held = entries;
    for (const listener of [...this.listeners]) listener();
  }
}
