/**
 * Regression checks on `mood-overlay.json`: labels kept beside the index for
 * songs whose files carry none. Run with `npm run check:overlay`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { songKey } from "../src/listenbrainz.js";
import { Store } from "../src/store.js";

const failures: string[] = [];
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? "  ok  " : "FAIL  "}${msg}`);
  if (!ok) failures.push(msg);
};

const tags = (energy: number) => ({
  ndmood_energy: [String(energy)], ndmood_valence: ["50"], ndmood_intensity: ["50"],
  ndmood_acousticness: ["50"], ndmood_density: ["50"], ndmood_tempo: ["mid"], ndmood_vocal: ["sung"],
});
const songs = [
  { id: "1", title: "Untagged (Remastered)", artist: "A" },
  { id: "2", title: "Tagged", artist: "A", tags: tags(10) },
  { id: "3", title: "Unknown", artist: "A" },
];
const dir = mkdtempSync(join(tmpdir(), "overlay-"));
function energies(): (number | undefined)[] {
  const store = new Store({ dataDir: dir } as never);
  (store as unknown as { build(s: unknown[]): void }).build(songs);
  return store.tracks.map((t) => t.mood?.energy);
}

check(energies().join() === ",10,", "with no overlay file only file tags count");
writeFileSync(
  join(dir, "mood-overlay.json"),
  JSON.stringify({ [songKey("A", "Untagged")]: tags(70), [songKey("A", "Tagged")]: tags(90) }),
);
check(energies()[0] === 70, "an untagged song takes its overlay label, matched by artist and title");
check(energies()[1] === 10, "a song's own tags win over the overlay");
check(energies()[2] === undefined, "a song in neither stays unlabelled");
writeFileSync(join(dir, "mood-overlay.json"), "{broken");
check(energies().join() === ",10,", "a broken overlay is ignored");
rmSync(dir, { recursive: true });

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nall checks passed.");
