/**
 * Regression checks on repeat prevention for rolling playlists.
 *
 * The history has to survive a server handing out new song ids, hold across
 * every playlist, and still return something once a narrow filter is used up.
 * Run with `npm run check:repeats`.
 */
import { search, type SearchParams } from "../src/query.js";
import { Store } from "../src/store.js";

const failures: string[] = [];
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? "  ok  " : "FAIL  "}${msg}`);
  if (!ok) failures.push(msg);
};

const DAY = 86_400_000;
/** A store holding `n` one-song artists, their ids prefixed with `ids`. */
function library(n: number, ids: string, runs: unknown[] = []): Store {
  const store = new Store({ dataDir: "/nonexistent" } as never);
  const songs = Array.from({ length: n }, (_, i) => ({ id: `${ids}${i}`, title: `Song ${i}`, artist: `Artist ${i}` }));
  (store as unknown as { build(s: unknown[]): void }).build(songs);
  store.playlistRuns = runs as Store["playlistRuns"];
  return store;
}
const titles = (store: Store, p: SearchParams = {}) =>
  search(store, { sort: "random", limit: 500, exclude_recent_runs: { playlist: "a", runs: 6 }, ...p }).tracks.map(
    (t) => t.title,
  );
const played = (daysAgo: number, playlist: string, ids: number[]) => {
  const store = library(100, "old");
  store.recordPlaylistRun({ at: Date.now() - daysAgo * DAY, playlist, trackIds: ids.map((i) => `old${i}`) });
  return store.playlistRuns;
};

const first20 = Array.from({ length: 20 }, (_, i) => i);
const used = first20.map((i) => `Song ${i}`);
const none = (got: string[]) => !got.some((t) => used.includes(t));

check(none(titles(library(100, "old", played(1, "a", first20)))), "a playlist's own songs from yesterday are left out");
check(none(titles(library(100, "old", played(1, "b", first20)))), "songs another playlist used are left out too");
check(none(titles(library(100, "new", played(1, "a", first20)))), "history holds after every song id changes");
{
  const got = titles(library(100, "old", played(30, "a", first20)));
  check(got.length === 100 && got.slice(80).every((t) => used.includes(t)), "past the window they return, after never-used songs");
}
check(titles(library(20, "old", played(1, "a", first20))).length === 20, "a used-up pool with no filter to drop is still filled");
check(titles(library(20, "old", played(1, "a", first20)), { query: "song" }).length === 0, "a used-up narrowed search comes back short");
process.env.REPEAT_WINDOW_DAYS = "0";
check(titles(library(100, "old", played(1, "b", first20))).length === 100, "with no window, other playlists do not count");

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nall checks passed.");
