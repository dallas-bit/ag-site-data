// Review figures for advantagegold.com, kept in data/reviews.json (one entry per site, each with the date it was read).
//
// Trustpilot, ConsumerAffairs and the BBB refuse automated readers (Trustpilot's robots.txt disallows the page, the
// other two answer 403 to GitHub's servers; checked 2026-12-18). Their figures are read weekly in Dallas's Chrome by the
// scheduled task "AG review figures" and written to data/reviews.json by hand. Nothing here works around a block.
//
// Google is read here through the official Places API (New) when the repository secret GOOGLE_PLACES_KEY is set
// (Place Details, fields rating and userRatingCount; the variable GOOGLE_PLACE_ID skips the one time search).
// Without a key this script changes nothing.

import { readFile, writeFile } from 'node:fs/promises';

const OUT = 'data/reviews.json';
const today = new Date().toISOString().slice(0, 10);
const prev = JSON.parse(await readFile(OUT, 'utf8'));
const out = { ...prev, sources: { ...prev.sources } };
const problems = [];

if (process.env.GOOGLE_PLACES_KEY) {
  try {
    const key = process.env.GOOGLE_PLACES_KEY;
    let id = process.env.GOOGLE_PLACE_ID;
    if (!id) {
      const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress' },
        body: JSON.stringify({ textQuery: 'Advantage Gold, 3600 W Parmer Ln, Austin, TX' }),
      });
      const j = await r.json();
      id = j.places?.[0]?.id;
      console.log('Google place found:', JSON.stringify(j.places?.[0] || j));
      if (!id) throw new Error('place not found');
    }
    const r = await fetch(`https://places.googleapis.com/v1/places/${id}`, { headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'rating,userRatingCount' } });
    const j = await r.json();
    if (!(j.rating && j.userRatingCount)) throw new Error(`no rating in answer ${JSON.stringify(j).slice(0, 200)}`);
    out.sources.google = { ...(prev.sources.google || {}), rating: j.rating, count: j.userRatingCount, as_of: today, place_id: id };
    console.log('google', JSON.stringify(out.sources.google));
  } catch (e) { problems.push(`google: ${e.message}`); console.log(`::warning::google: ${e.message}`); }
} else {
  console.log('google: no GOOGLE_PLACES_KEY, last figures kept');
}

if (out.sources.google?.as_of === today) out.checked = today;
await writeFile(OUT, JSON.stringify(out, null, 2) + '\n');
if (problems.length) { console.log(`::error::${problems.join(' | ')}`); process.exit(1); }
