// Weekly: read Advantage Gold's public rating and review count from each review site and write data/reviews.json.
// One request per page, robots.txt respected. A site that refuses, blocks or changes its page keeps its last good
// figures (and their date); the run then fails so someone looks. Nothing here works around a block.
//
// Google needs an official key: set the repository secret GOOGLE_PLACES_KEY (Places API (New), Place Details,
// fields rating and userRatingCount) and, once known, GOOGLE_PLACE_ID. Without a key Google keeps its last figures.

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const OUT = 'data/reviews.json';
const UA = 'AdvantageGoldSiteData/1.0 (+https://github.com/dallas-bit/ag-site-data; weekly check of advantagegold.com review figures)';
const today = new Date().toISOString().slice(0, 10);

const prev = JSON.parse(await readFile(OUT, 'utf8').catch(() => '{"sources":{}}'));
const out = { checked: today, sources: { ...prev.sources } };
const problems = [];

async function allowed(url) {
  const u = new URL(url);
  try {
    const r = await fetch(`${u.origin}/robots.txt`, { headers: { 'user-agent': UA } });
    if (!r.ok) return true;
    const lines = (await r.text()).split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim());
    let applies = false; const dis = [], all = [];
    for (const l of lines) {
      const m = l.match(/^([a-z-]+)\s*:\s*(.*)$/i); if (!m) continue;
      const k = m[1].toLowerCase(), v = m[2];
      if (k === 'user-agent') applies = v === '*';
      else if (applies && k === 'disallow' && v) dis.push(v);
      else if (applies && k === 'allow' && v) all.push(v);
    }
    const p = u.pathname;
    const match = (rule) => p.startsWith(rule.replace(/\*.*$/, ''));
    const d = dis.filter(match).sort((a, b) => b.length - a.length)[0];
    const a = all.filter(match).sort((a, b) => b.length - a.length)[0];
    return !d || (a && a.length >= d.length);
  } catch { return true; }
}

async function page(url) {
  if (!(await allowed(url))) throw new Error('robots.txt does not allow this page');
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

const num = (s) => Number(String(s).replace(/,/g, ''));

function ldRating(html) {
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    const t = m[1];
    const v = t.match(/"ratingValue"\s*:\s*"?([\d.]+)/), c = t.match(/"(?:reviewCount|ratingCount)"\s*:\s*"?([\d,]+)/);
    if (v && c) return { rating: Number(v[1]), count: num(c[1]) };
  }
  return null;
}

const SOURCES = {
  trustpilot: {
    url: 'https://www.trustpilot.com/review/advantagegold.com',
    read(html) {
      const s = html.match(/"trustScore"\s*:\s*([\d.]+)/), n = html.match(/"numberOfReviews"\s*:\s*(\d+)/);
      const ld = ldRating(html);
      const rating = s ? Number(s[1]) : ld?.rating, count = n ? Number(n[1]) : ld?.count;
      let five = null;
      const d = html.match(/"(?:ratings|distribution|stars)"\s*:\s*\{[^{}]*"five"\s*:\s*(\d+)[^{}]*\}/);
      if (d) {
        const block = d[0], get = (k) => Number((block.match(new RegExp(`"${k}"\\s*:\\s*(\\d+)`)) || [0, 0])[1]);
        const tot = ['one', 'two', 'three', 'four', 'five'].reduce((a, k) => a + get(k), 0);
        if (tot) five = Math.round((get('five') / tot) * 100);
      }
      return { rating, count, five_star_pct: five };
    },
  },
  consumeraffairs: {
    url: 'https://www.consumeraffairs.com/finance/advantage-gold.html',
    read(html) {
      const ld = ldRating(html);
      if (ld) return ld;
      const c = html.match(/([\d,]+)\s+reviews/i), v = html.match(/>\s*([1-5]\.\d)\s*</);
      return { rating: v && Number(v[1]), count: c && num(c[1]) };
    },
  },
  bbb: {
    url: 'https://www.bbb.org/us/tx/austin/profile/precious-metal-dealers/advantage-gold-llc-0825-1000218426/customer-reviews',
    read(html) {
      const c = html.match(/Average of\s*([\d,]+)\s*Customer Reviews?/i);
      const v = html.match(/([1-5]\.\d{1,2})\s*(?:<[^>]*>\s*)*\/\s*5|"ratingValue"\s*:\s*"?([1-5]\.\d+)/);
      const g = html.match(/BBB Rating[\s\S]{0,400}?\b([A-F][+-]?)(?=\s*<)/);
      return { rating: v && Number(v[1] || v[2]), count: c && num(c[1]), grade: g ? g[1] : undefined };
    },
  },
};

for (const [key, s] of Object.entries(SOURCES)) {
  try {
    const got = s.read(await page(s.url));
    if (!(got.rating >= 1 && got.rating <= 5) || !(got.count > 0)) throw new Error(`could not find the rating and count (${JSON.stringify(got)})`);
    const old = prev.sources[key] || {};
    // a count that falls by more than a tenth is more likely a misread than lost reviews: keep the old figures
    if (old.count && got.count < old.count * 0.9) throw new Error(`count fell from ${old.count} to ${got.count}; not trusted`);
    for (const k of Object.keys(got)) if (got[k] == null) got[k] = old[k];
    out.sources[key] = { ...old, ...got, as_of: today, url: s.url };
    console.log(key, JSON.stringify(out.sources[key]));
  } catch (e) {
    problems.push(`${key}: ${e.message}`);
    console.log(`::warning::${key}: ${e.message}; last figures kept (${prev.sources[key]?.as_of || 'none'})`);
  }
}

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

await mkdir('data', { recursive: true });
await writeFile(OUT, JSON.stringify(out, null, 2) + '\n');
if (problems.length) { console.log(`::error::${problems.join(' | ')}`); process.exit(1); }
