// Runs in GitHub Actions (see .github/workflows/update.yml).
// 1. Reads playlist.json (what the phone page edits).
// 2. Fetches each show's podcast feed, adds new episodes to the bottom of the playlist.
// 3. Writes the site to _site/: the editor page, feed.xml, and per-show episode lists.
// No dependencies: needs Node 20 or newer.
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from "node:fs";

const NEW_PER_SHOW = 5; // never add more than this many new episodes from one show at once
const LIST_PER_SHOW = 60; // how many recent episodes the page can browse per show

const SITE_URL = process.env.SITE_URL || "";
const before = existsSync("playlist.json") ? readFileSync("playlist.json", "utf8") : "";
const state = normalize(before ? JSON.parse(before) : {});

mkdirSync("_site/episodes", { recursive: true });
let added = 0;
const errors = {};

for (const show of state.shows) {
  let feed;
  try {
    feed = parseFeed(await fetchText(show.feedUrl));
  } catch (e) {
    errors[show.id] = String(e.message || e);
    console.log(`! ${show.title}: ${errors[show.id]}`);
    continue;
  }
  if (!show.artwork && feed.image) show.artwork = feed.image;
  if (!show.title && feed.title) show.title = feed.title;

  if (show.lastSeen == null) {
    // just added from the page: take its newest episode(s)
    const n = Math.max(0, Math.min(Number(show.addLatest ?? 1), 10));
    for (const ep of feed.items.slice(0, n).reverse()) if (addItem(show, ep)) added++;
    delete show.addLatest;
    show.lastSeen = feed.items.length ? feed.items[0].date : Date.now();
  } else {
    const fresh = feed.items.filter((e) => e.date > show.lastSeen).slice(0, NEW_PER_SHOW).reverse();
    for (const ep of fresh) if (addItem(show, ep)) added++;
    if (feed.items.length) show.lastSeen = Math.max(show.lastSeen, feed.items[0].date);
  }

  // fill in details for episodes the page added by id only
  const byGuid = new Map(feed.items.map((e) => [e.guid, e]));
  for (const it of state.items) {
    if (it.showId === show.id && !it.url && byGuid.has(it.guid)) Object.assign(it, details(byGuid.get(it.guid)));
  }

  writeFileSync(
    `_site/episodes/${safeName(show.id)}.json`,
    JSON.stringify({
      show: { id: show.id, title: show.title },
      checkedAt: Date.now(),
      episodes: feed.items.slice(0, LIST_PER_SHOW).map((e) => ({ guid: e.guid, title: e.title, date: e.date, duration: e.duration })),
    })
  );
  console.log(`✓ ${show.title}: ${feed.items.length} episodes read`);
}

if (added) state.orderStamp = Date.now();
const after = JSON.stringify(state, null, 2) + "\n";
if (after !== before) writeFileSync("playlist.json", after);

writeFileSync("_site/feed.xml", buildFeed(state, SITE_URL));
writeFileSync(
  "_site/status.json",
  JSON.stringify({ builtAt: Date.now(), added, episodes: state.items.filter((i) => i.url).length, errors })
);
copyFileSync("index.html", "_site/index.html");
writeFileSync("_site/.nojekyll", "");
console.log(`Added ${added} new episode(s). Feed has ${state.items.filter((i) => i.url).length} episodes.`);

// ---------- helpers ----------

function normalize(s) {
  return {
    settings: { title: "My Playlist", prefixShow: true, ...(s.settings || {}) },
    shows: s.shows || [],
    items: s.items || [],
    orderStamp: s.orderStamp || Date.now(),
  };
}

function addItem(show, ep) {
  const id = show.id + "|" + ep.guid;
  if (state.items.some((i) => i.id === id)) return false;
  if ((show.removed || []).includes(ep.guid)) return false;
  state.items.push({ id, showId: show.id, guid: ep.guid, ...details(ep) });
  return true;
}

function details(ep) {
  return {
    title: ep.title,
    url: ep.url,
    type: ep.type,
    length: ep.length,
    duration: ep.duration,
    date: ep.date,
    image: ep.image,
    description: ep.description,
  };
}

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, "_");
}

async function fetchText(url) {
  const r = await fetch(url, {
    headers: { "user-agent": "CarPlaylist/1.0 (+github actions)", accept: "application/rss+xml, application/xml, text/xml, */*" },
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error("feed returned " + r.status);
  return r.text();
}

function parseFeed(xml) {
  const firstItem = xml.search(/<item[\s>]/);
  const head = firstItem === -1 ? xml : xml.slice(0, firstItem);
  const title = tagText(head, "title");
  const image = attr(firstTag(head, "itunes:image"), "href") || tagText(tagRaw(head, "image") || "", "url");
  const items = [];
  const re = /<item[\s>][\s\S]*?<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && items.length < 2000) {
    const block = m[0];
    const enc = firstTag(block, "enclosure");
    const url = attr(enc, "url");
    if (!url) continue;
    const pub = Date.parse(tagText(block, "pubDate"));
    items.push({
      guid: tagText(block, "guid") || decodeEntities(url),
      title: tagText(block, "title") || "Untitled episode",
      url: decodeEntities(url),
      type: attr(enc, "type") || "audio/mpeg",
      length: attr(enc, "length") || "0",
      duration: tagText(block, "itunes:duration"),
      date: isNaN(pub) ? 0 : pub,
      image: decodeEntities(attr(firstTag(block, "itunes:image"), "href") || ""),
      description: stripHtml(tagText(block, "description") || tagText(block, "itunes:summary")).slice(0, 1500),
    });
  }
  items.sort((a, b) => b.date - a.date); // newest first
  return { title, image: decodeEntities(image || ""), items };
}

function tagRaw(xml, name) {
  const m = xml.match(new RegExp("<" + escRe(name) + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + escRe(name) + ">"));
  return m ? m[1] : null;
}
function tagText(xml, name) {
  const raw = tagRaw(xml, name);
  if (raw == null) return "";
  const cdata = raw.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return (cdata ? cdata[1] : decodeEntities(raw)).trim();
}
function firstTag(xml, name) {
  const m = xml.match(new RegExp("<" + escRe(name) + "\\b[^>]*>"));
  return m ? m[0] : "";
}
function attr(tag, name) {
  if (!tag) return "";
  const m = tag.match(new RegExp("\\s" + escRe(name) + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)')"));
  return m ? (m[2] ?? m[3] ?? "") : "";
}
function escRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function decodeEntities(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}
function stripHtml(s) {
  return decodeEntities(String(s).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

// Apple Podcasts plays a "serial" show in episode-number order and moves to the
// next one automatically. So: itunes:type serial, episodes numbered 1..N in your
// order, and dates that increase in the same order.
function buildFeed(state, siteUrl) {
  const s = state.settings;
  const showById = new Map(state.shows.map((x) => [x.id, x]));
  const ready = state.items.filter((i) => i.url);
  // Apple wants square show art of at least 1400px; Apple's own image links can be resized in the URL.
  const art = (s.artwork || (state.shows.find((x) => x.artwork) || {}).artwork || "").replace(/\/\d+x\d+bb\.(jpe?g|png)$/, "/3000x3000bb.$1");
  const n = ready.length;
  const base = state.orderStamp;
  const items = ready
    .map((e, i) => {
      const showTitle = (showById.get(e.showId) || {}).title || "";
      const title = s.prefixShow && showTitle ? `${showTitle}: ${e.title}` : e.title;
      const date = new Date(base - (n - 1 - i) * 60_000).toUTCString();
      const image = e.image || (showById.get(e.showId) || {}).artwork || "";
      const desc = (showTitle ? `From ${showTitle}. ` : "") + (e.description || "");
      return `    <item>
      <title>${x(title)}</title>
      <guid isPermaLink="false">${x("pl-" + e.id)}</guid>
      <pubDate>${date}</pubDate>
      <enclosure url="${x(e.url)}" type="${x(e.type || "audio/mpeg")}" length="${x(e.length || "0")}"/>
      <description>${x(desc)}</description>
      <itunes:author>${x(showTitle)}</itunes:author>
      <itunes:episode>${i + 1}</itunes:episode>
      <itunes:episodeType>full</itunes:episodeType>${e.duration ? `\n      <itunes:duration>${x(e.duration)}</itunes:duration>` : ""}${image ? `\n      <itunes:image href="${x(image)}"/>` : ""}
    </item>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>${x(s.title)}</title>
    <link>${x(siteUrl)}</link>
    <description>${x("My playlist, in my order.")}</description>
    <language>en-us</language>
    <itunes:type>serial</itunes:type>
    <itunes:author>${x(s.title)}</itunes:author>
    <itunes:explicit>false</itunes:explicit>
    <itunes:category text="Leisure"/>${art ? `\n    <itunes:image href="${x(art)}"/>\n    <image><url>${x(art)}</url><title>${x(s.title)}</title><link>${x(siteUrl)}</link></image>` : ""}
${items}
  </channel>
</rss>
`;
}

function x(s) {
  return String(s ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
