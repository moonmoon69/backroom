import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG_MAX_AGE_MS, CatalogStore } from "../web/src/catalogStore.ts";
import type { CatalogEntry } from "../web/src/types.ts";

const entry = (model: string): CatalogEntry => ({ instanceId: "codex", model, label: model.toUpperCase() }) as CatalogEntry;

/** A store over reads the test answers one by one, with a clock the test moves. */
function fixture() {
  const reads: Array<{ resolve: (entries: CatalogEntry[]) => void; reject: (error: Error) => void }> = [];
  let now = 1_000;
  const store = new CatalogStore(
    () => new Promise<CatalogEntry[]>((resolve, reject) => reads.push({ resolve, reject })),
    () => now,
  );
  return { store, reads, pass: (ms: number) => (now += ms) };
}

test("a later read reaches what subscribed before it: a model T3 added since shows everywhere", async () => {
  const { store, reads, pass } = fixture();
  const seen: Array<string[] | null> = [];
  store.subscribe(() => seen.push(store.current()?.map((e) => e.model) ?? null));
  assert.equal(store.current(), null);

  const first = store.load();
  reads[0]!.resolve([entry("gpt-old")]);
  await first;
  assert.deepEqual(seen, [["gpt-old"]]);

  // Something else on the page asks after the catalog has aged: the first subscriber gets the new model too.
  pass(CATALOG_MAX_AGE_MS + 1);
  const second = store.load();
  reads[1]!.resolve([entry("gpt-old"), entry("gpt-new")]);
  await second;
  assert.deepEqual(seen, [["gpt-old"], ["gpt-old", "gpt-new"]]);
  assert.deepEqual(store.current()?.map((e) => e.label), ["GPT-OLD", "GPT-NEW"]);
});

test("reads are shared for a minute, and `fresh` reads now", async () => {
  const { store, reads, pass } = fixture();
  const first = store.load();
  assert.equal(store.load(), first);
  reads[0]!.resolve([entry("a")]);
  await first;
  pass(CATALOG_MAX_AGE_MS);
  assert.equal(store.load(), first);
  assert.equal(reads.length, 1);

  const fresh = store.load(true);
  assert.notEqual(fresh, first);
  assert.equal(reads.length, 2);
  reads[1]!.resolve([entry("b")]);
  assert.deepEqual((await fresh).map((e) => e.model), ["b"]);
});

test("an older read that ends after a newer one is not kept", async () => {
  const { store, reads } = fixture();
  const older = store.load();
  const newer = store.load(true);
  reads[1]!.resolve([entry("new")]);
  await newer;
  reads[0]!.resolve([entry("old")]);
  await older;
  assert.deepEqual(store.current()?.map((e) => e.model), ["new"]);
});

test("a failed read leaves an empty catalog when none is held, keeps the one held, and is tried again", async () => {
  const { store, reads } = fixture();
  let told = 0;
  store.subscribe(() => told++);
  const failed = store.load();
  reads[0]!.reject(new Error("T3 is away"));
  await assert.rejects(failed, /T3 is away/);
  assert.deepEqual(store.current(), []);
  assert.equal(told, 1);

  const again = store.load();
  assert.equal(reads.length, 2);
  reads[1]!.resolve([entry("a")]);
  await again;

  const failedLater = store.load(true);
  reads[2]!.reject(new Error("T3 is away"));
  await assert.rejects(failedLater, /T3 is away/);
  assert.deepEqual(store.current()?.map((e) => e.model), ["a"]);
});

test("the store says whether anything shows the catalog", () => {
  const { store } = fixture();
  assert.equal(store.watched, false);
  const stop = store.subscribe(() => {});
  assert.equal(store.watched, true);
  stop();
  assert.equal(store.watched, false);
});
