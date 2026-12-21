// scripts/fetch-news.mjs
// Runs in GitHub Actions (Node 20+). Fetches RSS server-side (no browser CORS
// restrictions apply here) and writes the results to data/*.json.
//
// Run locally with:  node scripts/fetch-news.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const dataDir = path.join(rootDir, "data");

// Scores/match reports go stale fast, so they're kept tight. Transfer news
// stays meaningfully "current" for longer, so it gets a wider window.
const SCORE_MAX_AGE_DAYS = 5;
const TRANSFER_MAX_AGE_DAYS = 30;
const SCORE_WHEN = "5d";
const TRANSFER_WHEN = "30d";
const ARTICLES_LIMIT = 20;

// Overall cap on how many items land in each output file, after merging
// the broad query with all the per-player queries and de-duplicating.
const SCORES_OUTPUT_LIMIT = 40;
const TRANSFERS_OUTPUT_LIMIT = 40;

// A single broad query (e.g. "海外組 日本人選手 サッカー 結果") requires
// Google News to match ALL of those words somewhere in the article. Real
// headlines ("谷口彰悟、劇的決勝弾！") often don't literally contain words
// like "海外組" or "結果", so they never surface at all — not a filtering
// bug, a query-matching miss. Querying per player name fixes this: it
// finds a player's news regardless of how the headline is phrased, and
// stops one player's big story from crowding out a quieter one.
const PER_PLAYER_SCORE_LIMIT = 2;
const PER_PLAYER_TRANSFER_LIMIT = 2;

// Roundup / evergreen / explainer articles rank well for generic queries
// but aren't the individual match/transfer news this app is meant to show.
// Titles matching these are filtered out.
const SUMMARY_TITLE_PATTERN = /まとめ|一覧|総括|振り返り|完全ガイド|特集|決定した移籍は|相次ぐ.*ニュース/;

// This app is specifically about 海外組 (Japanese players based overseas).
// Domestic J-League match reports sometimes slip through the broad search
// query, so they're filtered out here as a safety net regardless of what
// the query itself returns.
const DOMESTIC_LEAGUE_PATTERN = /J1リーグ|J2リーグ|J3リーグ|Ｊ1リーグ|Ｊ2リーグ|Ｊ3リーグ|Jリーグ|Ｊリーグ|天皇杯|ルヴァンカップ/;

function readConfig() {
  const raw = fs.readFileSync(path.join(dataDir, "config.json"), "utf-8");
  return JSON.parse(raw);
}

// Only players actually based overseas get their own query — J1-based
// squad members (大迫敬介 etc.) are out of scope for this app.
function readOverseasPlayerNames() {
  try {
    const raw = fs.readFileSync(path.join(dataDir, "players.json"), "utf-8");
    const data = JSON.parse(raw);
    const names = [];
    for (const group of data.positions || []) {
      for (const p of group.players || []) {
        if (p.league !== "J1リーグ" && p.name) names.push(p.name);
      }
    }
    return names;
  } catch {
    return [];
  }
}

function googleNewsUrl(query, when) {
  const params = new URLSearchParams({ q: `${query} when:${when}`, hl: "ja", gl: "JP", ceid: "JP:ja" });
  return `https://news.google.com/rss/search?${params.toString()}`;
}

function noteRssUrl(user) {
  return `https://note.com/${encodeURIComponent(user)}/rss`;
}

function extractTag(xml, tag) {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i");
  const match = xml.match(regex);
  if (!match) return "";
  let content = match[1].trim();
  const cdata = content.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  if (cdata) content = cdata[1];
  return decodeEntities(content).trim();
}

function decodeEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripHtml(str) {
  return str.replace(/<[^>]*>/g, "").trim();
}

/* Best-effort image extraction. Tries several real-world RSS formats, in
   order of how likely/reliable they are:
   1. <enclosure url="...">                              (standard RSS)
   2. <media:content url="..."> / <media:thumbnail url="..."> (MRSS, attribute form)
   3. <media:content>https://...</media:content>          (MRSS, text-content form —
      not spec-standard, but some platforms including note.com generate it this way)
   4. first <img src="..."> inside the raw item XML (catches images embedded
      in <description>/<content:encoded> HTML)
   Returns null if nothing is found — no placeholder or fabricated image is
   ever used. */
function extractImage(itemXml) {
  const enclosureMatch = itemXml.match(/<enclosure[^>]*url=["']([^"']+)["'][^>]*>/i);
  if (enclosureMatch) return enclosureMatch[1];

  const mediaAttrMatch = itemXml.match(/<media:(?:content|thumbnail)[^>]*\burl=["']([^"']+)["'][^>]*>/i);
  if (mediaAttrMatch) return mediaAttrMatch[1];

  const mediaTextMatch = itemXml.match(/<media:(?:content|thumbnail)[^>]*>\s*(https?:\/\/[^\s<]+)\s*<\/media:(?:content|thumbnail)>/i);
  if (mediaTextMatch) return mediaTextMatch[1];

  const imgMatch = itemXml.match(/<img[^>]*src=["']([^"']+)["']/i);
  if (imgMatch) return imgMatch[1];

  return null;
}

function parseRssItems(xmlText) {
  const blocks = xmlText.split(/<item[\s>]/i).slice(1);
  return blocks.map((block) => {
    const itemXml = block.split(/<\/item>/i)[0];
    return {
      title: extractTag(itemXml, "title"),
      link: extractTag(itemXml, "link"),
      pubDate: extractTag(itemXml, "pubDate"),
      description: stripHtml(extractTag(itemXml, "description")).slice(0, 160),
      source: extractTag(itemXml, "source") || "Google News",
      image: extractImage(itemXml),
    };
  });
}

function isFresh(pubDateStr, maxAgeDays) {
  const d = new Date(pubDateStr);
  if (isNaN(d.getTime())) return false;
  const ageMs = Date.now() - d.getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  // Reject anything older than maxAgeDays, and reject anything from the
  // future (clock skew / bad parse) beyond a small tolerance.
  return ageDays >= -0.5 && ageDays <= maxAgeDays;
}

// Newest first. Items with an unparseable pubDate are pushed to the end
// rather than dropped, so a parsing hiccup never causes silent data loss.
function sortByDateDesc(items) {
  return [...items].sort((a, b) => {
    const da = new Date(a.pubDate).getTime();
    const db = new Date(b.pubDate).getTime();
    const va = isNaN(da) ? -Infinity : da;
    const vb = isNaN(db) ? -Infinity : db;
    return vb - va;
  });
}

// Trusted football media are bumped to the top of the list, but nothing is
// excluded — a PR TIMES press release or a Qoly ranking article can still
// show up, just lower down, rather than being hidden entirely.
const TRUSTED_SOURCE_PATTERN = /サッカーキング|ゲキサカ|gekisaka|goal\.com|football\s*zone|フットボールゾーン|サッカーダイジェスト|soccer\s*digest|footballchannel|フットボールチャンネル/i;

function isTrustedSource(item) {
  return TRUSTED_SOURCE_PATTERN.test(item.source || "") || TRUSTED_SOURCE_PATTERN.test(item.link || "");
}

// Sorts newest-first within two tiers: trusted football media first, then
// everything else. Stable relative order (by date) is preserved within
// each tier.
function prioritizeAndSort(items) {
  const sorted = sortByDateDesc(items);
  const trusted = sorted.filter(isTrustedSource);
  const others = sorted.filter((item) => !isTrustedSource(item));
  return [...trusted, ...others];
}

function dedupeByLink(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (seen.has(item.link)) continue;
    seen.add(item.link);
    out.push(item);
  }
  return out;
}

async function fetchOne(query, when, maxAgeDays, limit) {
  const url = googleNewsUrl(query, when);
  let res;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; SamuraiWatchBot/1.0)" },
    });
  } catch (err) {
    console.error(`Network error fetching "${query}": ${err.message}`);
    return [];
  }
  if (!res.ok) {
    console.error(`Failed to fetch feed for "${query}": HTTP ${res.status}`);
    return [];
  }
  const text = await res.text();
  const items = parseRssItems(text)
    .filter((item) => item.title && item.link)
    .filter((item) => !SUMMARY_TITLE_PATTERN.test(item.title))
    .filter((item) => !DOMESTIC_LEAGUE_PATTERN.test(item.title))
    .filter((item) => isFresh(item.pubDate, maxAgeDays));
  return prioritizeAndSort(items).slice(0, limit);
}

// Runs the broad catch-all query plus one query per overseas player name,
// merges everything, de-dupes by link, and caps the total. Per-player
// queries fail independently (a single player's fetch hiccup doesn't lose
// the rest) — failures are just logged and skipped.
async function fetchFeedWithPerPlayer({ broadQuery, playerKeyword, when, maxAgeDays, perPlayerLimit, outputLimit, playerNames }) {
  const broadPromise = fetchOne(broadQuery, when, maxAgeDays, 15);
  const perPlayerPromises = playerNames.map((name) =>
    fetchOne(`${name} ${playerKeyword}`, when, maxAgeDays, perPlayerLimit)
  );

  const results = await Promise.allSettled([broadPromise, ...perPlayerPromises]);
  const merged = [];
  for (const r of results) {
    if (r.status === "fulfilled") merged.push(...r.value);
  }
  const deduped = dedupeByLink(merged);
  return prioritizeAndSort(deduped).slice(0, outputLimit);
}

async function fetchNoteArticles(user, limit = ARTICLES_LIMIT) {
  if (!user) return [];
  const url = noteRssUrl(user);
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; SamuraiWatchBot/1.0)" },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch note.com feed for "${user}": HTTP ${res.status}`);
  }
  const text = await res.text();
  const items = parseRssItems(text)
    .filter((item) => item.title && item.link)
    .map((item) => ({ ...item, source: item.source === "Google News" ? "note.com" : item.source }));
  return sortByDateDesc(items).slice(0, limit);
}

function readExisting(fileName) {
  try {
    const raw = fs.readFileSync(path.join(dataDir, fileName), "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeWithFailsafe(fileName, freshItems, now) {
  const existing = readExisting(fileName);
  const out = freshItems.length > 0
    ? { updatedAt: now, items: freshItems }
    : (existing || { updatedAt: now, items: [] });
  fs.writeFileSync(path.join(dataDir, fileName), JSON.stringify(out, null, 2) + "\n");
  return out;
}


// Keeps a long-lived archive of every scores/transfers item ever fetched,
// so the ARCHIVE page can show older months even though scores.json /
// transfers.json only hold the latest few dozen items.
const ARCHIVE_MAX_DAYS = 400;
const ARCHIVE_MAX_ITEMS = 5000;

function mergeArchive(existingItems, freshByKind, nowIso) {
  const byLink = new Map();
  for (const item of existingItems || []) {
    if (item && item.link) byLink.set(item.link, item);
  }
  for (const [kind, items] of Object.entries(freshByKind)) {
    for (const item of items || []) {
      if (!item || !item.link || byLink.has(item.link)) continue;
      byLink.set(item.link, {
        title: item.title || "",
        link: item.link,
        source: item.source || "",
        pubDate: item.pubDate || nowIso,
        kind,
      });
    }
  }
  const cutoff = new Date(nowIso).getTime() - ARCHIVE_MAX_DAYS * 24 * 60 * 60 * 1000;
  return [...byLink.values()]
    .filter((i) => {
      const t = new Date(i.pubDate).getTime();
      return isNaN(t) || t >= cutoff;
    })
    .sort((a, b) => (new Date(b.pubDate).getTime() || 0) - (new Date(a.pubDate).getTime() || 0))
    .slice(0, ARCHIVE_MAX_ITEMS);
}

async function main() {
  const config = readConfig();
  const playerNames = readOverseasPlayerNames();
  const now = new Date().toISOString();

  console.log(`Querying ${playerNames.length} overseas players individually, plus the broad catch-all query, for both scores and transfers.`);

  const [scores, transfers, articles] = await Promise.all([
    fetchFeedWithPerPlayer({
      broadQuery: config.scoreQuery,
      playerKeyword: "サッカー",
      when: SCORE_WHEN,
      maxAgeDays: SCORE_MAX_AGE_DAYS,
      perPlayerLimit: PER_PLAYER_SCORE_LIMIT,
      outputLimit: SCORES_OUTPUT_LIMIT,
      playerNames,
    }),
    fetchFeedWithPerPlayer({
      broadQuery: config.transferQuery,
      playerKeyword: "移籍",
      when: TRANSFER_WHEN,
      maxAgeDays: TRANSFER_MAX_AGE_DAYS,
      perPlayerLimit: PER_PLAYER_TRANSFER_LIMIT,
      outputLimit: TRANSFERS_OUTPUT_LIMIT,
      playerNames,
    }),
    fetchNoteArticles(config.noteUser),
  ]);

  // Failsafe: if a fetch genuinely comes back empty (e.g. a quiet news day,
  // or a feed hiccup), don't overwrite good existing data with an empty
  // list — keep what was there.
  const scoresOut = writeWithFailsafe("scores.json", scores, now);
  const transfersOut = writeWithFailsafe("transfers.json", transfers, now);
  const articlesOut = writeWithFailsafe("articles.json", articles, now);

  const archiveExisting = readExisting("archive.json");
  const archiveItems = mergeArchive(archiveExisting && archiveExisting.items, {
    scores: scoresOut.items,
    transfers: transfersOut.items,
  }, now);
  fs.writeFileSync(path.join(dataDir, "archive.json"), JSON.stringify({ updatedAt: now, items: archiveItems }) + "\n");
  console.log(`archive: ${archiveItems.length} item(s) total`);

  console.log(`scores: ${scores.length} fresh item(s) fetched (kept ${scoresOut.items.length})`);
  console.log(`transfers: ${transfers.length} fresh item(s) fetched (kept ${transfersOut.items.length})`);
  console.log(`articles: ${articles.length} fresh item(s) fetched (kept ${articlesOut.items.length})`);

  // Expose the *fresh* counts (before the failsafe kicks in) to the GitHub
  // Actions workflow, so it can decide whether to send a "0 results"
  // notification even though the failsafe kept the old data visible on
  // the site.
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `scores_count=${scores.length}\ntransfers_count=${transfers.length}\narticles_count=${articles.length}\n`
    );
  }
}

export { mergeArchive };

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main().catch((err) => {
  console.error(err);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `error_message=${String(err.message || err).slice(0, 500)}\n`);
  }
  process.exit(1);
});
