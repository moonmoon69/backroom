/** T3's model catalog as the pickers use it: one shared read per page, and the selection a catalog entry stands for. */
import { useEffect, useSyncExternalStore } from "react";
import { api } from "../api.ts";
import { CatalogStore } from "../catalogStore.ts";
import type { CatalogEntry, ModelOptionDescriptor, ModelSelection } from "../types.ts";

/** Default value for one descriptor: the isDefault option (else the first) for selects, defaultValue === true for booleans. */
export function defaultOptionValue(descriptor: ModelOptionDescriptor): unknown {
  if (descriptor.type === "boolean") return descriptor.defaultValue === true;
  const choices = descriptor.options ?? [];
  const preset = choices.find((o) => o.isDefault) ?? choices[0];
  if (preset) return preset.id;
  return descriptor.defaultValue;
}

/** Selection for a catalog entry with every option set explicitly (as T3's own client does); no `options` key without descriptors. */
export function selectionFor(entry: Pick<CatalogEntry, "instanceId" | "model" | "optionDescriptors">): ModelSelection {
  const descriptors = entry.optionDescriptors ?? [];
  if (descriptors.length === 0) return { instanceId: entry.instanceId, model: entry.model };
  return {
    instanceId: entry.instanceId,
    model: entry.model,
    options: descriptors.map((d) => ({ id: d.id, value: defaultOptionValue(d) })),
  };
}

export const entryKey = (entry: Pick<CatalogEntry, "instanceId" | "model">): string => `${entry.instanceId}\u0000${entry.model}`;

const store = new CatalogStore(() => api.catalog());

/** T3's catalog from the page's one shared read (see CatalogStore); `fresh` reads it now. */
export const loadCatalog = (fresh = false): Promise<CatalogEntry[]> => store.load(fresh);

// A page that was put away reads again when it is back in view: nothing else asks while no picker opens.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && store.watched) void store.load().catch(() => {});
});

/** The catalog as last read, null until the first read ends; it follows every later read on the page. */
export function useCatalog(): CatalogEntry[] | null {
  const catalog = useSyncExternalStore(store.subscribe, store.current);
  useEffect(() => {
    void store.load().catch(() => {});
  }, []);
  return catalog;
}
