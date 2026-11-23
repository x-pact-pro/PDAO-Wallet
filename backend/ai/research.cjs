const { isIP } = require('node:net');

const PROJECT = [
  { title: 'PrivateDAO', url: 'https://privatedao.org', tags: /ecosystem|wallet|marketing|privatepay|محفظ|تسويق/i },
  { title: 'About PrivateDAO', url: 'https://privatedao.org/about', tags: /founder|fahd|kotb|about|team|مؤسس|فهد|قطب/i },
  { title: 'The Coordination Thesis', url: 'https://privatedao.org/thesis', tags: /thesis|coordination|kernel|proof|أطروح|تنسيق|كيرنل/i },
  { title: 'PrivateDAO Agent Exchange', url: 'https://agents.privatedao.org', tags: /agent|exchange|kernel|وكيل|وكلاء|كيرنل/i },
];
const WALLET = 'https://main.d2iwf2bo6lci0r.amplifyapp.com';
const TOKEN_UTILITY = 'https://pdaowallet.com/pdao-token.html';
const HELIUS_PRIVACY = 'https://www.helius.dev/docs/privacy';
const CARD_PAGES = [
  { title: 'PrivateDAO Wallet Terms of Use: Card early access', url: `${WALLET}/terms.html` },
  { title: 'PrivateDAO Wallet Privacy Policy: Card early access', url: `${WALLET}/privacy.html` },
];
const HEADERS = { 'User-Agent': 'PrivateDAO-Wallet-Research/1.0 (+https://privatedao.org)' };
const MAX_BYTES = 320_000;

function text(value, max) {
  return typeof value === 'string' ? value.replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|nbsp|lt|gt|quot|#39);/g, (_, entity) => ({
      amp: '&', nbsp: ' ', lt: '<', gt: '>', quot: '"', '#39': "'",
    })[entity]).replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function publicLink(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.includes(':') ||
        /\.(local|internal|localhost|test|invalid)$/.test(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

async function read(url, fetchImpl, mediaType) {
  // All fetch destinations are owned constants. Search results are citations only.
  const response = await fetchImpl(url, {
    headers: { ...HEADERS, Accept: mediaType }, redirect: 'error',
    signal: AbortSignal.timeout(7600),
  });
  const contentType = response.headers.get('content-type')?.split(';')[0].trim();
  const accepted = mediaType === 'application/rss+xml' ? ['application/rss+xml', 'application/xml', 'text/xml'] : [mediaType];
  if (!response.ok || !response.body || !accepted.includes(contentType)) {
    await response.body?.cancel();
    throw new Error('Public source unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error('Public source exceeded read limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function projectSource(source, topic, fetchImpl) {
  const html = (await read(source.url, fetchImpl, 'text/html'))
    .replace(/<(script|style|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const blocks = [...html.matchAll(/<(h[1-3]|p)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map(match => text(match[2], 420)).filter(block => block.length >= 12);
  // The About page renders the byline as divs next to a paragraph naming the role.
  if (source.url.endsWith('/about')) {
    const byline = text(html, MAX_BYTES).match(/Founder and owner\s+.{2,70}?\s+Founder and Owner of the PrivateDAO project\./i);
    if (byline) blocks.unshift(byline[0]);
  }
  if (source.url === 'https://agents.privatedao.org' && /kernel|كيرنل/i.test(topic)) {
    const kernel = text(html, MAX_BYTES).match(/Execution foundation\s+PrivateDAO Kernel\s+Policy-controlled routing\s+PrivateDAO runtime boundary/i);
    if (kernel) blocks.unshift(kernel[0]);
  }
  const terms = topic.toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter(term => term.length >= 3 && !['privatedao', 'pdao', 'the'].includes(term));
  const relevant = blocks.filter(block => terms.some(term => block.toLowerCase().includes(term)));
  const excerpt = [...new Set([...relevant, ...blocks])].slice(0, 4).join(' ').slice(0, 900);
  return excerpt ? { title: source.title, url: source.url, excerpt } : null;
}

async function cardSource(source, fetchImpl) {
  const html = (await read(source.url, fetchImpl, 'text/html'))
    .replace(/<(script|style|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const passage = html.match(/<h3\b[^>]*>\s*Card early access\s*<\/h3>\s*<p\b[^>]*>([\s\S]*?)<\/p>/i);
  if (!passage) return null;
  const excerpt = text(passage[1], 900);
  if (!excerpt) return null;
  const effective = text(html.match(/<time\b[^>]*>([\s\S]*?)<\/time>/i)?.[1], 160);
  return { ...source, excerpt: [effective, excerpt].filter(Boolean).join(' ') };
}

async function tokenUtilitySource(fetchImpl) {
  const html = (await read(TOKEN_UTILITY, fetchImpl, 'text/html'))
    .replace(/<(script|style|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const passages = [...html.matchAll(/<article\b[^>]*>\s*<h2\b[^>]*>[\s\S]*?<\/h2>\s*<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map(match => text(match[1], 360));
  if (passages.length !== 3 || passages.some(passage => !passage)) return null;
  return { title: 'PDAO token utility and the developers’ treasury', url: TOKEN_UTILITY, excerpt: passages.join(' ').slice(0, 900) };
}

function markdownSection(markdown, heading) {
  const sections = markdown.split(/^(?:#{1,6})[ \t]+/m);
  return sections.find(section => section.split(/\r?\n/, 1)[0].trim() === heading)
    ?.replace(/^[^\n]*\n/, '') ?? '';
}

function privacyGuarantees(markdown) {
  const defaultRing = markdownSection(markdown, 'Privacy Guarantees')
    .split(/^> \[tab\] /m).find(tab => /^Default Ring[ \t]*\r?\n/.test(tab)) ?? '';
  const disclosure = defaultRing.match(/^> (Sender and recipient addresses[^\r\n]+)/m)?.[1];
  const delegated = markdownSection(markdown, 'Delegated Decryption')
    .match(/^This lets the provider decrypt balances and history, but it does not grant spending authority\.[ \t]*$/m)?.[0];
  return [disclosure, delegated && `Delegated decryption: ${delegated}`].filter(Boolean).join(' ');
}

function privacyFlow(markdown, heading) {
  const rows = markdownSection(markdown, heading)
    .split(/\r?\n/)
    .map(line => line.match(/^\|\s*(Asset|Amount|Sender|Recipient)\s*\|\s*([^|]+?)\s*\|$/))
    .filter(Boolean);
  if (new Set(rows.map(row => row[1])).size !== 4) return '';
  return rows.map(([, field, visibility]) => `${field}: ${visibility}`).join(' ');
}

function privacyArchitecture(markdown) {
  const signing = markdownSection(markdown, 'Private Wallet and User')
    .match(/^Users hold their encrypted balance[^.\r\n]+\./m)?.[0];
  const indexer = markdownSection(markdown, 'RPC').match(/^\* \*\*Indexer\*\* (.+)/m)?.[1];
  return signing && indexer ? `${signing} Indexer ${indexer}` : '';
}

const PRIVACY_PAGES = [
  { title: 'Helius: Encryption and Privacy Guarantees', path: 'concepts/encryption', excerpt: privacyGuarantees },
  { title: 'Helius: Deposit Visibility', path: 'guides/deposit', excerpt: body => privacyFlow(body, 'Deposit: What Is Private') },
  { title: 'Helius: Withdraw Visibility', path: 'guides/withdraw', excerpt: body => privacyFlow(body, 'Withdraw: What Is Private') },
  { title: 'Helius: Solana Privacy Rings Architecture', path: 'concepts/architecture', excerpt: privacyArchitecture },
];

async function privacySource(source, fetchImpl) {
  const url = `${HELIUS_PRIVACY}/${source.path}`;
  // Helius publishes smaller first-party Markdown documents alongside the linked HTML guides.
  const body = await read(`${url}.md`, fetchImpl, 'text/markdown');
  const excerpt = text(source.excerpt(body), 1_200);
  return excerpt ? { title: source.title, url, excerpt } : null;
}

async function referenceSearch(topic, fetchImpl) {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.search = new URLSearchParams({
    action: 'query', generator: 'search', gsrsearch: topic, gsrlimit: '3', gsrnamespace: '0',
    prop: 'extracts', exintro: '1', explaintext: '1', exsentences: '2', exlimit: '3',
    format: 'json', formatversion: '2',
  }).toString();
  const pages = JSON.parse(await read(url.href, fetchImpl, 'application/json')).query?.pages;
  if (!Array.isArray(pages)) return [];
  return pages.sort((a, b) => a.index - b.index).flatMap(page => {
    const title = text(page.title, 180);
    const excerpt = text(page.extract, 900);
    if (!title || !excerpt || !Number.isSafeInteger(page.pageid) || page.pageid <= 0) return [];
    return [{ title, url: `https://en.wikipedia.org/?curid=${page.pageid}`, excerpt }];
  });
}

async function indexedNews(topic, fetchImpl) {
  const url = new URL('https://api.gdeltproject.org/api/v2/doc/doc');
  const query = topic.replace(/\b(latest|recent|news|headlines|today)\b/gi, ' ')
    .replace(/(?:الأخبار|اخبار|أخبار|اليوم)/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!query) return [];
  url.search = new URLSearchParams({ query, mode: 'artlist', format: 'json', maxrecords: '4',
    timespan: '7d', sort: 'datedesc' }).toString();
  const articles = JSON.parse(await read(url.href, fetchImpl, 'application/json')).articles;
  if (!Array.isArray(articles)) return [];
  return articles.flatMap(article => {
    const title = text(article.title, 180);
    const link = publicLink(article.url);
    if (!title || !link) return [];
    // The DOC index supplies a headline and observation time, not article text or a publication date.
    return [{ title, url: link, excerpt: `News index headline: ${title}` }];
  });
}

async function newsSearch(topic, fetchImpl) {
  // Only the public, caller-selected topic reaches the indexes; neither receives conversation context.
  const url = new URL('https://news.google.com/rss/search');
  url.search = new URLSearchParams({ q: `${topic} when:7d`, hl: 'en-US', gl: 'US', ceid: 'US:en' }).toString();
  const [gdelt, rss] = await Promise.allSettled([
    indexedNews(topic, fetchImpl),
    read(url.href, fetchImpl, 'application/rss+xml'),
  ]);
  if (gdelt.status === 'fulfilled' && gdelt.value.length) return gdelt.value;
  if (rss.status !== 'fulfilled') return [];
  const sources = [];
  for (const item of rss.value.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const title = text(item[1].match(/<title>([\s\S]*?)<\/title>/i)?.[1], 180);
    const link = publicLink(item[1].match(/<link>([^<]+)<\/link>/i)?.[1]?.trim());
    if (!title || !link || new URL(link).origin !== 'https://news.google.com') continue;
    const date = Date.parse(item[1].match(/<pubDate>([^<]+)<\/pubDate>/i)?.[1] ?? '');
    sources.push({ title, url: link, excerpt: `News index headline: ${title}`,
      ...(Number.isFinite(date) && { publishedAt: new Date(date).toISOString() }) });
    if (sources.length === 4) break;
  }
  return sources;
}

async function researchSources(publicTopic, fetchImpl = fetch) {
  if (typeof publicTopic !== 'string') return [];
  const topic = publicTopic.trim();
  if (topic.length < 2 || topic.length > 120) return [];
  const card = /\b(?:cards?|waitlist)\b|بطاق[ةت]|ويتليست/iu.test(topic) &&
    /\b(?:pdao|privatedao|private dao|wallet cards?|early[-\s]+access|card waitlist)\b|برايفت\s*داو|محفظ|الوصول المبكر|التسجيل المبكر|قائمة (?:ال)?انتظار/iu.test(topic);
  const privacy = /\b(?:solana privacy rings?|solana\s+(?:spr|default ring)|shielded utxos?)\b|\bhelius\b.{0,40}\b(?:spr|shielded|privacy|confidential|delegated)\b|حلق(?:ات|ة) (?:ال)?خصوصية (?:في |على )?(?:سولانا|هيليوس)|حلقة سولانا الخاصة/iu.test(topic) ||
    (/\b(?:spr|default ring)\b/iu.test(topic) &&
    /\b(?:helius|solana|privacy|indexer|wallet|transfer|deposit|withdraw\w*)\b|سولانا|هيليوس/iu.test(topic));
  const treasury = /(?:\b(?:pdao|privatedao|private\s+dao)\b|بيداو|برايفت\s*داو)/iu.test(topic)
    && /(?:\b(?:utility|treasur(?:y|ies)|commissions?|subscriptions?|revenue|collections?|tokenomics)\b|يوتيلتي|استخدام|فائدة|خز[اي]ن|تحصيل|عمو?ل[ةا]|اشتراك|إيراد)/iu.test(topic);
  if (card || privacy || treasury) {
    const tasks = [
      ...(card ? CARD_PAGES.map(source => cardSource(source, fetchImpl)) : []),
      ...(privacy ? PRIVACY_PAGES.map(source => privacySource(source, fetchImpl)) : []),
      ...(treasury ? [tokenUtilitySource(fetchImpl)] : []),
    ];
    const results = await Promise.allSettled(tasks);
    return results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
  }
  const project = /\b(pdao|privatedao|privatepay|fahd kotb)\b|برايفت\s*داو|فهد\s*قطب/i.test(topic);
  const news = /\b(latest|recent|news|headlines|today)\b|أخبار|اخبار|اليوم/i.test(topic);
  const tasks = [];
  if (project) {
    const matches = PROJECT.filter(source => source.tags.test(topic));
    for (const source of (matches.length ? matches : [PROJECT[0], PROJECT[1]])) {
      tasks.push(projectSource(source, topic, fetchImpl));
    }
  }
  if (news) tasks.push(newsSearch(topic, fetchImpl));
  else if (!project) tasks.push(referenceSearch(topic, fetchImpl));
  const results = await Promise.allSettled(tasks);
  const sources = results.flatMap(result => result.status === 'fulfilled' && result.value ? result.value : []);
  return [...new Map(sources.map(source => [source.url, source])).values()].slice(0, 6);
}

module.exports = { researchSources };
