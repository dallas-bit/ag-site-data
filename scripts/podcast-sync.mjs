/**
 * Mirrors the Advantage Gold Podcast feed (Riverside) into the site so the podcast page lists new
 * episodes without anyone touching it. Ported 2026-12-08 from AdvantageGold/video-page
 * (.github/scripts/podcast-sync.mjs), which does the same job for the live site.
 *
 *   data/podcast/episodes.json              one entry per episode (newest first)
 *   data/podcast/transcripts/ep01-<slug>.txt Riverside's transcript, downloaded once
 *   data/podcast/peaks/ep01-<slug>.json      waveform (160 loudness values, 0..1), computed once with ffmpeg
 *
 * Run by .github/workflows/podcast-sync.yml every hour. No dependencies beyond ffmpeg.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const FEED = "https://api.riverside.com/hosting/xDbfp8Nd.rss";
const ROOT = fileURLToPath(new URL("../data/podcast/", import.meta.url));
const OUT_JSON = join(ROOT, "episodes.json");
const OUT_DIR = join(ROOT, "transcripts");
const PEAKS_DIR = join(ROOT, "peaks");
const PEAKS_N = 160;

const decode = (s) =>
  String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .trim();
const tag = (xml, name) => {
  const m = xml.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
  return m ? decode(m[1]) : "";
};
const slugify = (t) => t.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const toSeconds = (raw) => {
  raw = String(raw || "").trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  return raw.split(":").reduce((s, p) => s * 60 + (parseInt(p, 10) || 0), 0);
};
const pad2 = (n) => String(n).padStart(2, "0");

const res = await fetch(FEED, { headers: { "user-agent": "AdvantageGoldPodcastSync/1.0" } });
if (!res.ok) throw new Error("feed HTTP " + res.status);
const xml = await res.text();

const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
if (!items.length) throw new Error("feed has no episodes; keeping the current list");
let episodes = items.map((it) => {
  const transcripts = [...it.matchAll(/<podcast:transcript\s+([^>]*)\/?>/g)].map((m) => {
    const a = m[1];
    return { url: (a.match(/url="([^"]+)"/) || [])[1] || "", type: (a.match(/type="([^"]+)"/) || [])[1] || "" };
  });
  const txt = transcripts.find((t) => /text\/plain/i.test(t.type) || /\.txt(\?|$)/.test(t.url)) || transcripts[0] || { url: "" };
  const title = tag(it, "title");
  const enclosure = it.match(/<enclosure\s+([^>]*)\/?>/);
  const audio = enclosure ? (enclosure[1].match(/url="([^"]+)"/) || [])[1] || "" : "";
  return {
    guid: tag(it, "guid"),
    slug: slugify(title),
    title,
    episode: parseInt(tag(it, "itunes:episode"), 10) || 0,
    published: new Date(tag(it, "pubDate")).toISOString(),
    duration: toSeconds(tag(it, "itunes:duration")),
    transcript: txt.url,
    transcriptFile: "",
    audio,
    peaksFile: "",
  };
});

// Same numbering rule as the live site: oldest first, fill gaps, then newest first.
episodes.sort((a, b) => new Date(a.published) - new Date(b.published));
let n = 0;
for (const e of episodes) { if (e.episode <= 0) e.episode = n + 1; n = Math.max(n, e.episode); }
episodes.reverse();

mkdirSync(OUT_DIR, { recursive: true });
let downloaded = 0;
for (const e of episodes) {
  if (!e.transcript) continue;
  const file = "ep" + pad2(e.episode) + "-" + e.slug + ".txt";
  const path = join(OUT_DIR, file);
  if (!existsSync(path)) {
    const r = await fetch(e.transcript);
    if (r.ok) { writeFileSync(path, await r.text()); downloaded++; console.log("downloaded", file); }
    else { console.warn("transcript HTTP " + r.status + " for " + file); continue; }
  }
  e.transcriptFile = "transcripts/" + file;
}

// Waveform peaks: download the MP3 once, decode to 8 kHz mono PCM with ffmpeg, RMS per bucket.
mkdirSync(PEAKS_DIR, { recursive: true });
function computePeaks(mp3Path) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", mp3Path, "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], { maxBuffer: 1 << 30 });
  if (r.error) throw new Error("ffmpeg not available: " + r.error.message);
  if (r.status !== 0) throw new Error("ffmpeg exit " + r.status + ": " + (r.stderr || "").toString().slice(0, 200));
  const pcm = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 2));
  const per = Math.max(1, Math.floor(pcm.length / PEAKS_N));
  const peaks = [];
  for (let i = 0; i < PEAKS_N; i++) {
    let sum = 0, start = i * per, end = Math.min(pcm.length, start + per);
    for (let j = start; j < end; j++) sum += pcm[j] * pcm[j];
    peaks.push(Math.sqrt(sum / Math.max(1, end - start)));
  }
  const max = Math.max(...peaks) || 1;
  return peaks.map((v) => +(v / max).toFixed(3));
}
for (const e of episodes) {
  if (!e.audio) continue;
  const file = "ep" + pad2(e.episode) + "-" + e.slug + ".json";
  const path = join(PEAKS_DIR, file);
  if (!existsSync(path)) {
    try {
      const r = await fetch(e.audio, { redirect: "follow", headers: { "user-agent": "AdvantageGoldPodcastSync/1.0" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      console.log("audio", file, Math.round(buf.length / 1024) + " KB", (r.headers && r.headers.get("content-type")) || "");
      if (buf.length < 100000) throw new Error("audio response too small (" + buf.length + " bytes), not an MP3?");
      const tmp = join(tmpdir(), file.replace(/\.json$/, ".mp3"));
      writeFileSync(tmp, buf);
      const peaks = computePeaks(tmp);
      unlinkSync(tmp);
      writeFileSync(path, JSON.stringify({ guid: e.guid, duration: e.duration, peaks }) + "\n");
      console.log("peaks", file);
    } catch (err) { console.warn("peaks failed for " + file + ": " + err.message); continue; }
  }
  e.peaksFile = "peaks/" + file;
}

// ---------- video episodes (Wistia) ----------
// A video of an episode is uploaded to the "Podcast" folder of the Advantage Gold Wistia account with a name that
// starts with EP and the episode number ("EP 12: Title"). Each episode that has one gets `video` (the Wistia id)
// and `videoPoster` (a still, saved under data/podcast/video/), and the website shows a video player for it.
//   WISTIA_API_TOKEN  (repository secret, read only) lets this job list the folder, so a new upload appears
//                     on its own within the hour. Without it only the videos in data/podcast/videos.json show.
//   data/podcast/videos.json   { "12": "wistia id" }: entries added by hand; they also win over the folder.
// A video whose name does not start with an episode number is ignored. If Wistia cannot be reached, the videos
// already listed stay as they were.
const WISTIA_FOLDER = "v8sqp2ng78";
const VIDEO_DIR = join(ROOT, "video");
const MANUAL = join(ROOT, "videos.json");
const epNumber = (name) => { const m = String(name || "").match(/^\s*(?:EP|EPISODE)\.?\s*#?0*(\d{1,4})\b/i); return m ? Number(m[1]) : 0; };
const before = existsSync(OUT_JSON) ? Object.fromEntries((JSON.parse(readFileSync(OUT_JSON, "utf8")).episodes || []).map((e) => [e.guid, e])) : {};
const videos = {};   // episode number -> { id, thumb }
let listed = false;
if (process.env.WISTIA_API_TOKEN) {
  try {
    const r = await fetch(`https://api.wistia.com/v1/projects/${WISTIA_FOLDER}.json`, { headers: { authorization: "Bearer " + process.env.WISTIA_API_TOKEN } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const medias = (await r.json()).medias || [];
    for (const m of medias.sort((x, y) => String(x.created).localeCompare(String(y.created)))) {   // a later upload of the same episode replaces the earlier one
      const n = epNumber(m.name);
      if (!n || m.type !== "Video" || (m.status && m.status !== "ready")) continue;
      videos[n] = { id: m.hashed_id, thumb: m.thumbnail && m.thumbnail.url };
    }
    listed = true;
    console.log("wistia: folder lists", medias.length, "media,", Object.keys(videos).length, "matched to an episode number");
  } catch (err) { console.warn("wistia: could not list the Podcast folder (" + err.message + "); keeping the videos already listed"); }
} else console.log("wistia: no WISTIA_API_TOKEN, using data/podcast/videos.json only");
if (existsSync(MANUAL)) for (const [n, id] of Object.entries(JSON.parse(readFileSync(MANUAL, "utf8")))) if (/^[a-z0-9]{6,16}$/.test(id)) videos[Number(n)] = { ...(videos[Number(n)] && videos[Number(n)].id === id ? videos[Number(n)] : {}), id };
for (const e of episodes) {
  let v = videos[e.episode];
  if (!v && !listed && before[e.guid] && before[e.guid].video) v = { id: before[e.guid].video };   // Wistia was not asked or did not answer
  e.video = v ? v.id : ""; e.videoPoster = "";
  if (!v) continue;
  const file = `ep${pad2(e.episode)}-${v.id}.jpg`, path = join(VIDEO_DIR, file);
  if (!existsSync(path)) {
    try {
      let thumb = v.thumb;
      if (!thumb) {   // the public embed description of a video gives its still, with no key
        const o = await fetch("https://fast.wistia.com/oembed?url=" + encodeURIComponent("https://advgold.wistia.com/medias/" + v.id));
        if (!o.ok) throw new Error("oembed HTTP " + o.status);
        thumb = (await o.json()).thumbnail_url;
      }
      if (!thumb) throw new Error("no still yet");
      const img = await fetch(thumb.split("?")[0] + "?image_crop_resized=1280x720");
      if (!img.ok || !/image\/jpe?g/.test(img.headers.get("content-type") || "")) throw new Error("still HTTP " + img.status);
      mkdirSync(VIDEO_DIR, { recursive: true }); writeFileSync(path, Buffer.from(await img.arrayBuffer())); console.log("video still", file);
    } catch (err) { console.warn("video still failed for episode " + e.episode + ": " + err.message); }
  }
  if (existsSync(path)) e.videoPoster = "video/" + file;
}

const next = JSON.stringify({ synced: new Date().toISOString(), episodes }, null, 2) + "\n";
const prev = existsSync(OUT_JSON) ? readFileSync(OUT_JSON, "utf8") : "";
// Only rewrite when the episode list itself changed (ignore the synced timestamp) so quiet runs make no commits.
const strip = (s) => s.replace(/"synced": "[^"]*",?\n?/, "");
if (strip(prev) !== strip(next)) { writeFileSync(OUT_JSON, next); console.log("episodes.json updated:", episodes.length, "episodes"); }
else console.log("no change:", episodes.length, "episodes,", downloaded, "new transcripts");
