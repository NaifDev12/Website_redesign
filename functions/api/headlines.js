const FEEDS = [
  {
    url: 'https://economictimes.indiatimes.com/wealth/tax/rssfeeds/837555174.cms',
    source: 'Economic Times'
  },
  {
    url: 'https://www.taxmann.com/post/blog/feed',
    source: 'Taxmann'
  }
];

const TOPIC_TERMS = /\b(tax|taxation|gst|income.?tax|tds|itr|accounting|audit|companies act|company law|fema|sebi|cbdt|cbic|capital gains|ind as|financial statement|compliance|corporate law|regulation)\b/i;
const ALLOWED_HOSTS = new Set([
  'economictimes.indiatimes.com',
  'www.taxmann.com',
  'taxmann.com'
]);
const CACHE_CONTROL = 'public, max-age=0, s-maxage=3600';

function decodeCodePoint(value, radix) {
  const codePoint = parseInt(value, radix);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(codePoint);
}

function decodeXml(value) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => decodeCodePoint(hex, 16))
    .replace(/&#([0-9]+);/g, (_, decimal) => decodeCodePoint(decimal, 10))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function readTag(xml, tagName) {
  const match = xml.match(new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}\\s*>`, 'i'));
  return match ? decodeXml(match[1]) : '';
}

function parseFeed(xml, source) {
  const items = [];
  for (const match of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/gi)) {
    const block = match[1];
    const title = readTag(block, 'title');
    const rawUrl = readTag(block, 'link');
    const summary = readTag(block, 'description').slice(0, 260);
    const publishedAt = readTag(block, 'pubDate');
    const categories = [...block.matchAll(/<category(?:\s[^>]*)?>([\s\S]*?)<\/category\s*>/gi)]
      .map(category => decodeXml(category[1]))
      .join(' ');

    if (!title || !TOPIC_TERMS.test(`${title} ${summary} ${categories}`)) continue;

    let articleUrl;
    try {
      articleUrl = new URL(rawUrl);
    } catch {
      continue;
    }
    if (articleUrl.protocol !== 'https:' || !ALLOWED_HOSTS.has(articleUrl.hostname)) continue;

    const date = new Date(publishedAt);
    if (Number.isNaN(date.getTime())) continue;

    items.push({
      title,
      summary,
      url: articleUrl.href,
      publishedAt: date.toISOString(),
      source
    });
  }
  return items;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': CACHE_CONTROL,
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

export async function onRequestGet({ request }) {
  const cache = caches.default;
  const cacheKey = new Request(new URL('/api/headlines', request.url).toString());
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const results = await Promise.allSettled(FEEDS.map(async feed => {
    const response = await fetch(feed.url, {
      headers: { Accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`${feed.source} feed returned ${response.status}.`);
    return parseFeed(await response.text(), feed.source);
  }));

  const items = results
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => result.value)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .filter((item, index, all) => all.findIndex(candidate => candidate.url === item.url) === index)
    .slice(0, 6);

  if (items.length === 0) {
    const feedErrors = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason instanceof Error ? result.reason.message : 'Feed request failed.');
    return jsonResponse({
      error: 'No current headlines could be retrieved.',
      details: feedErrors
    }, 502);
  }

  const response = jsonResponse({
    updatedAt: new Date().toISOString(),
    items
  });
  await cache.put(cacheKey, response.clone());
  return response;
}
