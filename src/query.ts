/**
 * The compound query engine.
 *
 * This is the part Navidrome's REST API cannot do. Every filter below composes
 * with every other, ranges are real ranges, and the result can be diversified and
 * ranked by a personal-affinity score built from play counts, listen history,
 * curated-playlist membership and time-of-day fit.
 *
 * Only the first of those is always present. Listen history, curated playlists
 * and mood labels are each optional, and every filter that depends on one either
 * degrades to a no-op or excludes cleanly rather than silently matching
 * everything -- so the same query means the same thing in a library that has
 * none of them.
 */

import type { Store, Track } from "./store.js";
import { norm, songKey } from "./listenbrainz.js";
import type { TempoFeel, VocalKind } from "./moodspace.js";
import { canonicalise } from "./vocabulary.js";

export interface SearchParams {
  query?: string;
  artists?: string[];
  exclude_artists?: string[];
  albums?: string[];
  genres?: string[];
  exclude_genres?: string[];
  tags?: string[];
  tags_mode?: "any" | "all";
  exclude_tags?: string[];
  vibes?: string[];
  exclude_vibes?: string[];
  year_min?: number;
  year_max?: number;
  decades?: string[];
  released_after?: string;
  released_before?: string;
  added_within_days?: number;
  added_before_days?: number;
  played_within_days?: number;
  not_played_within_days?: number;
  never_played?: boolean;
  play_count_min?: number;
  play_count_max?: number;
  listen_count_min?: number;
  listen_count_max?: number;
  not_listened_within_days?: number;
  listened_within_days?: number;
  hour_of_day?: number;
  day_of_week?: number;
  duration_min_sec?: number;
  duration_max_sec?: number;
  bpm_min?: number;
  bpm_max?: number;
  starred?: boolean;
  // Mood axes (0-100), read from the plugin's tags. See moodtags.ts.
  energy_min?: number;
  energy_max?: number;
  valence_min?: number;
  valence_max?: number;
  intensity_min?: number;
  intensity_max?: number;
  acousticness_min?: number;
  acousticness_max?: number;
  density_min?: number;
  density_max?: number;
  tempo_feel?: TempoFeel[];
  vocal?: VocalKind[];
  moods?: string[];
  exclude_moods?: string[];
  /** Universal vibe regions the track's mood falls inside. */
  mood_vibes?: string[];
  /** Widen `mood_vibes` to tracks that fall just outside the named region. */
  mood_vibes_near?: boolean;
  fits_time?: string;
  include_missing?: boolean;
  exclude_track_ids?: string[];
  /** Set when the search is for a rolling playlist; turns on repeat prevention. */
  exclude_recent_runs?: { playlist: string; runs: number };
  max_per_artist?: number;
  max_per_album?: number;
  sort?: SortKey;
  seed?: number;
  limit?: number;
  offset?: number;
}

export type SortKey =
  | "affinity"
  | "random"
  | "play_count"
  | "listen_count"
  | "recently_played"
  | "least_recently_played"
  | "recently_added"
  | "year_desc"
  | "year_asc"
  | "duration_asc"
  | "duration_desc"
  | "hour_fit"
  | "title";

const DAY_MS = 86_400_000;

/** Deterministic PRNG so a `seed` reproduces the same shuffle exactly. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function anyMatch(hay: string[], needles: string[]): boolean {
  if (!needles.length) return true;
  const set = new Set(needles.map((n) => n.toLowerCase()));
  return hay.some((h) => set.has(h.toLowerCase()));
}

function containsAny(hay: string, needles: string[]): boolean {
  const h = norm(hay);
  return needles.some((n) => h.includes(norm(n)));
}

/**
 * Fold requested descriptors onto the vocabulary, keeping anything unrecognised.
 *
 * A caller asking for "chill" means `mellow` and should get it. A caller asking
 * for something off-vocabulary keeps their raw term so the substring match still
 * has a chance -- dropping it would quietly widen the query instead of
 * narrowing it, which is the failure mode that matters here.
 */
function wantedMoods(raw: string[]): string[] {
  return raw.map((r) => canonicalise(r) ?? r.trim().toLowerCase());
}

export interface Scored {
  track: Track;
  score: number;
}

export function search(store: Store, p: SearchParams): { total: number; tracks: Track[] } {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);

  const excluded = new Set(p.exclude_track_ids ?? []);
  const rotation = p.exclude_recent_runs?.playlist ? p.exclude_recent_runs : undefined;
  // With a repeat window the history of every playlist counts, by age. Without
  // one, only the named playlist's own last revisions are skipped.
  const window = rotation ? repeatWindowDays() : 0;
  const ownKeys =
    rotation && !window ? store.recentRunKeys(rotation.playlist, rotation.runs) : new Set<string>();

  const qTerms = p.query ? norm(p.query).split(" ").filter(Boolean) : [];
  const decadeSet = new Set(
    (p.decades ?? []).map((d) => Number(String(d).replace(/[^0-9]/g, ""))).filter(Boolean),
  );
  const releasedAfter = p.released_after ? Date.parse(p.released_after) : NaN;
  const releasedBefore = p.released_before ? Date.parse(p.released_before) : NaN;
  const wantMoods = p.moods?.length ? wantedMoods(p.moods) : undefined;
  const banMoods = p.exclude_moods?.length ? wantedMoods(p.exclude_moods) : undefined;

  const out: Track[] = [];
  for (const t of store.tracks) {
    if (!p.include_missing && t.missing) continue;
    if (excluded.has(t.id)) continue;
    if (ownKeys.size && ownKeys.has(songKey(t.artist, t.title))) continue;

    if (qTerms.length) {
      const hay = `${norm(t.title)} ${norm(t.artist)} ${norm(t.album)} ${t.tags
        .map((x) => x.name)
        .join(" ")}`;
      if (!qTerms.every((term) => hay.includes(term))) continue;
    }

    if (p.artists?.length && !containsAny(t.artist, p.artists) && !containsAny(t.albumArtist, p.artists)) continue;
    if (p.exclude_artists?.length && (containsAny(t.artist, p.exclude_artists) || containsAny(t.albumArtist, p.exclude_artists))) continue;
    if (p.albums?.length && !containsAny(t.album, p.albums)) continue;

    if (p.genres?.length && !anyMatch(t.genres, p.genres)) continue;
    if (p.exclude_genres?.length && anyMatch(t.genres, p.exclude_genres)) continue;

    if (p.vibes?.length && !anyMatch(t.vibes, p.vibes)) continue;
    if (p.exclude_vibes?.length && anyMatch(t.vibes, p.exclude_vibes)) continue;

    if (p.tags?.length) {
      const names = t.tags.map((x) => x.name);
      const wanted = p.tags.map((x) => x.toLowerCase());
      const ok =
        p.tags_mode === "all"
          ? wanted.every((w) => names.some((n) => n.includes(w)))
          : wanted.some((w) => names.some((n) => n.includes(w)));
      if (!ok) continue;
    }
    if (p.exclude_tags?.length) {
      const names = t.tags.map((x) => x.name);
      if (p.exclude_tags.some((w) => names.some((n) => n.includes(w.toLowerCase())))) continue;
    }

    if (p.year_min !== undefined && (!t.year || t.year < p.year_min)) continue;
    if (p.year_max !== undefined && (!t.year || t.year > p.year_max)) continue;
    if (decadeSet.size && (!t.year || !decadeSet.has(Math.floor(t.year / 10) * 10))) continue;
    if (Number.isFinite(releasedAfter)) {
      const d = t.date ? Date.parse(t.date) : NaN;
      if (!Number.isFinite(d) || d < releasedAfter) continue;
    }
    if (Number.isFinite(releasedBefore)) {
      const d = t.date ? Date.parse(t.date) : NaN;
      if (!Number.isFinite(d) || d > releasedBefore) continue;
    }

    if (p.added_within_days !== undefined && !(t.addedAt && now - t.addedAt <= p.added_within_days * DAY_MS)) continue;
    if (p.added_before_days !== undefined && !(t.addedAt && now - t.addedAt >= p.added_before_days * DAY_MS)) continue;

    if (p.never_played && t.playCount > 0) continue;
    if (p.played_within_days !== undefined && !(t.playDate && now - t.playDate <= p.played_within_days * DAY_MS)) continue;
    if (p.not_played_within_days !== undefined && t.playDate && now - t.playDate < p.not_played_within_days * DAY_MS) continue;
    if (p.play_count_min !== undefined && t.playCount < p.play_count_min) continue;
    if (p.play_count_max !== undefined && t.playCount > p.play_count_max) continue;

    // Older spellings of play_count_min/max, kept because saved rules and older
    // prompts use them. They read the same field: a filter that answered a
    // different number from the one next to it would be a trap, not a feature.
    if (p.listen_count_min !== undefined && t.playCount < p.listen_count_min) continue;
    if (p.listen_count_max !== undefined && t.playCount > p.listen_count_max) continue;
    if (p.listened_within_days !== undefined && !(t.lastListen && nowSec - t.lastListen <= p.listened_within_days * 86400)) continue;
    if (p.not_listened_within_days !== undefined && t.lastListen && nowSec - t.lastListen < p.not_listened_within_days * 86400) continue;

    if (p.hour_of_day !== undefined && !(t.hourHist.length && t.hourHist[p.hour_of_day]! > 0)) continue;
    if (p.day_of_week !== undefined && !(t.dowHist.length && t.dowHist[p.day_of_week]! > 0)) continue;

    if (p.duration_min_sec !== undefined && t.duration < p.duration_min_sec) continue;
    if (p.duration_max_sec !== undefined && t.duration > p.duration_max_sec) continue;
    if (p.bpm_min !== undefined && !(t.bpm && t.bpm >= p.bpm_min)) continue;
    if (p.bpm_max !== undefined && !(t.bpm && t.bpm <= p.bpm_max)) continue;
    if (p.starred !== undefined && t.starred !== p.starred) continue;

    // Vibe membership, computed from the track's mood coordinates. Curated
    // playlists are unioned in where they happen to share a name with a region,
    // so a listener who already files under "late night" keeps that filing.
    //
    // `mood_vibes_near` unions in the tracks that fall just outside the region.
    // It is off by default because the two are different claims and a caller
    // that asked for a region should get that region; on a real library it is
    // the difference between 65% and 94% of tracks being reachable at all, so
    // it is what a request that needs volume more than precision should set.
    if (p.mood_vibes?.length) {
      const membership = [...(t.mood?.vibes ?? []), ...t.vibes];
      if (p.mood_vibes_near) membership.push(...(t.mood?.vibesNear ?? []));
      if (!anyMatch(membership, p.mood_vibes)) continue;
    }

    // Mood-axis filters. A track with no mood yet cannot satisfy one, so it
    // drops out rather than silently passing -- otherwise an unlabelled library
    // would look like every track matched every mood.
    const needsMood =
      p.energy_min !== undefined || p.energy_max !== undefined ||
      p.valence_min !== undefined || p.valence_max !== undefined ||
      p.intensity_min !== undefined || p.intensity_max !== undefined ||
      p.acousticness_min !== undefined || p.acousticness_max !== undefined ||
      p.density_min !== undefined || p.density_max !== undefined ||
      Boolean(p.tempo_feel?.length) || Boolean(p.vocal?.length) ||
      Boolean(p.moods?.length) || Boolean(p.fits_time);
    if (needsMood) {
      const m = t.mood;
      if (!m) continue;
      if (p.energy_min !== undefined && m.energy < p.energy_min) continue;
      if (p.energy_max !== undefined && m.energy > p.energy_max) continue;
      if (p.valence_min !== undefined && m.valence < p.valence_min) continue;
      if (p.valence_max !== undefined && m.valence > p.valence_max) continue;
      if (p.intensity_min !== undefined && m.intensity < p.intensity_min) continue;
      if (p.intensity_max !== undefined && m.intensity > p.intensity_max) continue;
      if (p.acousticness_min !== undefined && m.acousticness < p.acousticness_min) continue;
      if (p.acousticness_max !== undefined && m.acousticness > p.acousticness_max) continue;
      if (p.density_min !== undefined && m.density < p.density_min) continue;
      if (p.density_max !== undefined && m.density > p.density_max) continue;
      if (p.tempo_feel?.length && !p.tempo_feel.includes(m.tempoFeel)) continue;
      if (p.vocal?.length && !p.vocal.includes(m.vocal)) continue;
      if (wantMoods && !wantMoods.some((w) => m.moods.some((x) => x.includes(w)))) continue;
      if (p.fits_time && !m.times.some((x) => x.toLowerCase() === p.fits_time!.toLowerCase())) continue;
    }
    if (banMoods && t.mood && banMoods.some((w) => t.mood!.moods.some((x) => x.includes(w)))) continue;

    out.push(t);
  }

  const total = out.length;
  let sorted = sortTracks(out, p, store, nowSec);
  if (window) sorted = freshestFirst(sorted, store.lastUsed(), window, now, canWiden(p) ? 0 : MIN_POOL);
  const diversified = diversify(sorted, p.max_per_artist, p.max_per_album);
  const offset = p.offset ?? 0;
  const limit = p.limit ?? 50;
  return { total, tracks: diversified.slice(offset, offset + limit) };
}

/**
 * Listens to discount a track's hour share by before believing it.
 *
 * The share is a ratio over that track's own listen count, so on a small count
 * it is noise: a track heard exactly once, at 3pm, reads as a perfect 3pm habit
 * and beats one played there two hundred times. That is not a hypothetical.
 * Sorting by `hour_fit` returned forty tracks of which thirty-nine had four
 * plays or fewer, in a library whose most-played track has 171, and the daylist
 * built from it was made almost entirely of music barely listened to.
 *
 * Adding a constant to the denominator pulls a thin count toward zero and
 * leaves a thick one nearly untouched: one listen scores 1/6 rather than 1/1,
 * and a track needs a real body of plays before its share is taken at face
 * value. Five is enough to disqualify a single accident without demanding a
 * history most tracks do not have.
 */
const HOUR_SHRINKAGE = 5;

/** A track's share of listens at `hour`, discounted for thin evidence. */
function hourShare(t: Track, hour: number): number {
  return (t.hourHist[hour] ?? 0) / (t.listens + HOUR_SHRINKAGE);
}

/**
 * How well a track fits *this* listener, right now.
 *
 * Deliberately blends long-run evidence (play count, curated-playlist
 * membership) with short-run state (recency, so today's rotation does not repeat
 * yesterday's) and, when asked, time-of-day fit. Weights are heuristic; the point
 * is a stable ordering that surfaces demonstrated favourites without collapsing
 * onto the same 40 tracks every time.
 *
 * The count comes from Navidrome and only from Navidrome. Once the history has
 * been backfilled (see the README) that field holds every play from every
 * source, so scoring the ListenBrainz count alongside it would weigh the same
 * evidence twice at two different weights. The hour histogram below is the one
 * place the listen index is still the right input, because Navidrome keeps a
 * total and a last-played date but no shape over time.
 *
 * Every term here is optional evidence that contributes zero when absent, so a
 * library with no scrobbling and no playlists still gets a coherent ordering off
 * play counts and ratings alone -- just a less personal one.
 */
function affinity(t: Track, hour: number | undefined, nowSec: number): number {
  let s = 0;
  s += Math.log1p(t.playCount) * 3; // lifetime evidence, compressed
  s += t.vibes.length * 2.5; // filed onto a playlist by hand
  if (t.starred) s += 4;
  s += (t.rating || 0) * 1.5;
  if (hour !== undefined && t.hourHist.length) {
    s += Math.min(hourShare(t, hour) * 24, 6) * 2;
  }
  if (t.lastListen) {
    const days = (nowSec - t.lastListen) / 86400;
    if (days < 3) s -= 5; // just heard it
    else if (days < 14) s -= 2;
    else if (days > 365) s += 1.5; // pleasant rediscovery
  }
  return s;
}

function sortTracks(list: Track[], p: SearchParams, store: Store, nowSec: number): Track[] {
  const sort = p.sort ?? "affinity";
  const arr = [...list];
  const rnd = mulberry32(p.seed ?? 1);
  switch (sort) {
    case "random": {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [arr[i], arr[j]] = [arr[j]!, arr[i]!];
      }
      return arr;
    }
    case "play_count":
    case "listen_count": // an older spelling of the same sort
      return arr.sort((a, b) => b.playCount - a.playCount);
    case "recently_played":
      return arr.sort((a, b) => Math.max(b.playDate, b.lastListen * 1000) - Math.max(a.playDate, a.lastListen * 1000));
    case "least_recently_played":
      return arr.sort((a, b) => Math.max(a.playDate, a.lastListen * 1000) - Math.max(b.playDate, b.lastListen * 1000));
    case "recently_added":
      return arr.sort((a, b) => b.addedAt - a.addedAt);
    case "year_desc":
      return arr.sort((a, b) => b.year - a.year);
    case "year_asc":
      return arr.sort((a, b) => a.year - b.year);
    case "duration_asc":
      return arr.sort((a, b) => a.duration - b.duration);
    case "duration_desc":
      return arr.sort((a, b) => b.duration - a.duration);
    case "title":
      return arr.sort((a, b) => a.title.localeCompare(b.title));
    case "hour_fit": {
      const h = p.hour_of_day ?? new Date().getHours();
      return arr.sort((a, b) => hourShare(b, h) - hourShare(a, h));
    }
    case "affinity":
    default: {
      // A small seeded jitter keeps repeat runs from producing an identical list
      // while preserving the ranking's shape.
      const scored = arr.map((t) => ({
        t,
        s: affinity(t, p.hour_of_day, nowSec) + rnd() * 1.5,
      }));
      scored.sort((a, b) => b.s - a.s);
      return scored.map((x) => x.t);
    }
  }
}

/**
 * A search with nothing left to widen is filled up to this many candidates from
 * the longest-rested songs inside the repeat window.
 */
const MIN_POOL = 40;

/**
 * Whether the caller narrowed the search by taste, and so can drop a filter and
 * ask again. Energy and the other numeric ranges are not counted: a caller that
 * holds a playlist to an energy band cannot widen it.
 */
function canWiden(p: SearchParams): boolean {
  return Boolean(
    p.query || p.fits_time || p.moods?.length || p.mood_vibes?.length || p.vibes?.length ||
    p.tags?.length || p.genres?.length || p.artists?.length || p.albums?.length || p.decades?.length,
  );
}

/** Days a song stays out of every rolling playlist once one has used it. */
function repeatWindowDays(): number {
  const n = Number(process.env.REPEAT_WINDOW_DAYS ?? 21);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Order candidates for a rolling playlist: songs never used come first, then
 * songs by how long ago they were used. Songs inside the window are held back,
 * except to make up `fillTo` candidates. One copy of each song survives.
 */
function freshestFirst(
  list: Track[],
  lastUsed: Map<string, number>,
  windowDays: number,
  now: number,
  fillTo: number,
): Track[] {
  const seen = new Set<string>();
  const fresh: Track[] = [];
  const used: { t: Track; at: number }[] = [];
  for (const t of list) {
    const key = songKey(t.artist, t.title);
    if (seen.has(key)) continue;
    seen.add(key);
    const at = lastUsed.get(key);
    if (at === undefined) fresh.push(t);
    else used.push({ t, at });
  }
  // By whole days, so songs used the same day keep their shuffled order.
  used.sort((a, b) => Math.floor(a.at / DAY_MS) - Math.floor(b.at / DAY_MS));
  const rested = used.filter((u) => now - u.at >= windowDays * DAY_MS).map((u) => u.t);
  const out = [...fresh, ...rested];
  if (out.length < fillTo) {
    out.push(...used.filter((u) => now - u.at < windowDays * DAY_MS).map((u) => u.t).slice(0, fillTo - out.length));
  }
  return out;
}

/** Cap tracks per artist/album while preserving the incoming order. */
function diversify(list: Track[], maxArtist?: number, maxAlbum?: number): Track[] {
  if (!maxArtist && !maxAlbum) return list;
  const byArtist = new Map<string, number>();
  const byAlbum = new Map<string, number>();
  const out: Track[] = [];
  for (const t of list) {
    const ak = norm(t.albumArtist || t.artist);
    if (maxArtist) {
      const n = byArtist.get(ak) ?? 0;
      if (n >= maxArtist) continue;
      byArtist.set(ak, n + 1);
    }
    if (maxAlbum && t.albumId) {
      const n = byAlbum.get(t.albumId) ?? 0;
      if (n >= maxAlbum) continue;
      byAlbum.set(t.albumId, n + 1);
    }
    out.push(t);
  }
  return out;
}

/** Compact shape returned to the model -- small enough to list 100 of them. */
export function brief(t: Track): Record<string, unknown> {
  return {
    id: t.id,
    title: t.title,
    artist: t.artist,
    album: t.album,
    year: t.year || undefined,
    genres: t.genres.length ? t.genres : undefined,
    duration_sec: Math.round(t.duration),
    plays: t.playCount || undefined,
    listens: t.listens || undefined,
    last_listened: t.lastListen ? new Date(t.lastListen * 1000).toISOString().slice(0, 10) : undefined,
    playlists: t.vibes.length ? t.vibes : undefined,
    tags: t.tags.length ? t.tags.slice(0, 6).map((x) => x.name) : undefined,
    starred: t.starred || undefined,
    mood: t.mood
      ? {
          energy: t.mood.energy,
          valence: t.mood.valence,
          intensity: t.mood.intensity,
          acousticness: t.mood.acousticness,
          density: t.mood.density,
          tempo: t.mood.tempoFeel,
          vocal: t.mood.vocal,
          moods: t.mood.moods,
          fits: t.mood.times,
          vibes: t.mood.vibes.length ? t.mood.vibes : undefined,
          // Named apart from `vibes` so a reader can see which of the two it
          // matched on, rather than inferring it from a merged list.
          vibes_near: t.mood.vibesNear.length ? t.mood.vibesNear : undefined,
        }
      : undefined,
  };
}
