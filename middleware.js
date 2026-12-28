// Vercel Routing Middleware for the static site. It does three things for the TableOne partner offer:
//   1. Logs one "impression" row when a known AI agent or fetcher loads a page or /llms.txt. Each carries the
//      offer code NYCRSVPS-WEB (JSON-LD, or the llms.txt section), so each fetch is one showing. The pages in
//      NO_OFFER do not show the offer, because app directory listings link to them. They are not logged.
//   2. Serves /go/tableone?code=...: logs one "click" row, then sends the user to the right app store.
//   3. Accepts POST /promo/seen beacons from the WebMCP tools (code NYCRSVPS-WEBMCP), and logs them.
// It also logs Personal Agent Protocol (Poppy) use to poppy_events:
//   4. "view": each GET of /.well-known/poppy.json, the discovery document.
//   5. "request": each request to /mcp or a page that carries a Poppy-Session header.
// It also serves /promo-stats, a dashboard of these logs behind HTTP Basic Auth:
//   6. /promo-stats (the page) and /promo-stats/data (JSON read from Supabase) need the password.
// Logging never blocks or changes a page. If the Supabase env vars are missing, nothing is logged.
//
// /go/tableone must not also be a vercel.json redirect: Vercel runs those before middleware, so the click
// would never be logged.
//
// Env (Vercel project for www.nycrsvps.com): SUPABASE_URL, SUPABASE_SECRET_KEY (server-only key).

export const config = {
  matcher: [
    '/',
    '/go/tableone',
    '/promo/seen',
    '/llms.txt',
    '/mcp',
    '/.well-known/poppy.json',
    '/promo-stats',
    '/promo-stats/data',
    '/:page(index|reservation-open-date-calculator|why-timing-reservations-is-so-hard|chatgpt-claude-app|mcp-server|privacy|tos|support)',
    '/:page(index|reservation-open-date-calculator|why-timing-reservations-is-so-hard|chatgpt-claude-app|mcp-server|privacy|tos|support).html',
  ],
};

// App directories do not allow sponsored content, so the pages that the listings link to have no offer.
const NO_OFFER = /^\/(chatgpt-claude-app|mcp-server|privacy|tos|support)(\.html)?$/;

const CODES = ['NYCRSVPS-WEB', 'NYCRSVPS-WEBMCP', 'NYCRSVPS-MCP'];
const SURFACE = { 'NYCRSVPS-WEB': 'web', 'NYCRSVPS-WEBMCP': 'webmcp', 'NYCRSVPS-MCP': 'mcp' };

// TableOne is iOS only today (tableone.app links only to the App Store). Set PLAY_STORE when an Android app exists.
const APP_STORE = 'https://apps.apple.com/us/app/tableone-nyc/id6448799631';
const PLAY_STORE = null;
const SITE = 'https://tableone.app/';

// Known AI agents and fetchers, matched on the User-Agent. The first match names the agent.
const AGENTS = [
  ['ChatGPT-User', 'openai'], ['OAI-SearchBot', 'openai'], ['GPTBot', 'openai'],
  ['Claude-User', 'anthropic'], ['Claude-SearchBot', 'anthropic'], ['ClaudeBot', 'anthropic'], ['Claude-Web', 'anthropic'], ['anthropic-ai', 'anthropic'],
  ['Perplexity-User', 'perplexity'], ['PerplexityBot', 'perplexity'],
  ['Google-Agent', 'google'], ['Google-CloudVertexBot', 'google'], ['Gemini', 'google'],
  ['MistralAI-User', 'mistral'], ['DuckAssistBot', 'duckduckgo'], ['meta-externalagent', 'meta'], ['meta-externalfetcher', 'meta'],
  ['Amazonbot', 'amazon'], ['Applebot', 'apple'], ['cohere-ai', 'cohere'], ['YouBot', 'you'], ['xAI', 'xai'], ['Grok', 'xai'],
  ['python-requests', 'script'], ['python-httpx', 'script'], ['aiohttp', 'script'], ['axios', 'script'], ['node-fetch', 'script'],
  ['undici', 'script'], ['Go-http-client', 'script'], ['curl/', 'script'], ['Wget', 'script'],
];

function agentFor(ua) {
  if (!ua) return null;
  const lower = ua.toLowerCase();
  for (const [needle, name] of AGENTS) if (lower.includes(needle.toLowerCase())) return name;
  return null;
}

function store(ua) {
  if (/iPhone|iPad|iPod/i.test(ua)) return APP_STORE;
  if (PLAY_STORE && /Android/i.test(ua)) return PLAY_STORE;
  return SITE;
}

// Reads the iss and agent_id claims of a Poppy-Session JWT for the log. It does not verify the signature,
// so the values are labels only. The JWT itself is never stored.
function sessionClaims(jwt) {
  try {
    const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4)));
    return {
      session_iss: typeof claims.iss === 'string' ? claims.iss.slice(0, 200) : null,
      session_agent_id: typeof claims.agent_id === 'string' ? claims.agent_id.slice(0, 200) : null,
    };
  } catch (e) {
    return { session_iss: null, session_agent_id: null };
  }
}

function logPoppy(context, request, url, ua, agent, event) {
  const session = request.headers.get('poppy-session');
  log(context, Object.assign({
    event, method: request.method, path: url.pathname, agent,
    poppy_version: (request.headers.get('poppy-version') || '').slice(0, 20) || null,
    user_agent: ua.slice(0, 300),
  }, session ? sessionClaims(session) : {}), 'poppy_events');
}

function log(context, row, table = 'promo_events') {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return;
  const write = fetch(url + '/rest/v1/' + table, {
    method: 'POST',
    // New sb_secret_ keys go in apikey only; a legacy service_role JWT also goes in Authorization.
    headers: Object.assign(
      { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      key.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + key },
    ),
    body: JSON.stringify(row),
  }).catch(() => {});
  if (context && typeof context.waitUntil === 'function') context.waitUntil(write);
}

// ---- /promo-stats ----
// Any user name works. The password is PROMO_STATS_PASSWORD if that env var is set; if not, it is the
// password whose SHA-256 is below. Only the hash is in this public repository.
const PROMO_STATS_HASH = 'cc42b74db35a62cdf63d2b0f1787f4606cb15d404a82e9848bbb4a485256e61d';
const PRIVATE = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };

async function sha256(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function statsAuthorized(request) {
  const header = request.headers.get('authorization') || '';
  if (!header.startsWith('Basic ')) return false;
  let password;
  try { password = atob(header.slice(6)).split(':').slice(1).join(':'); } catch (e) { return false; }
  const want = process.env.PROMO_STATS_PASSWORD;
  if (want) return password === want;
  return (await sha256(password)) === PROMO_STATS_HASH;
}

// Reads every row of a PostgREST query, 1,000 at a time (the Supabase default page size).
async function readAll(table, query) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  const headers = Object.assign({ apikey: key }, key.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + key });
  const out = [];
  for (let page = 0; page < 50; page++) {
    const from = page * 1000;
    const res = await fetch(base + '/rest/v1/' + table + '?' + query, {
      headers: Object.assign({ Range: from + '-' + (from + 999), 'Range-Unit': 'items' }, headers),
    });
    if (!res.ok) throw new Error(table + ': HTTP ' + res.status);
    const batch = await res.json();
    out.push(...batch);
    if (batch.length < 1000) break;
  }
  return out;
}

const CRAWLER = /bot\b|bot\/|crawl|spider|slurp|facebookexternalhit|embedly|preview|whatsapp|telegram|discord|skype|headless|lighthouse|inspectiontool|feedfetcher|python|curl|wget|go-http|axios|node-fetch|undici/i;

// Real browsers update themselves. Bots often copy one browser string and never change it, so a very
// old version (for example iOS 13 Safari, or Chrome 83 on Windows 7) is most likely a bot.
function oldBrowser(ua) {
  const v = (re) => { const m = ua.match(re); return m ? parseInt(m[1], 10) : null; };
  const ios = v(/(?:iPhone|iPad|iPod).*? OS (\d+)_/);
  if (ios !== null && ios < 15) return true;
  if (/Windows NT (?:[1-5]\.|6\.[0-3])/.test(ua)) return true;
  const chrome = v(/(?:Chrome|CriOS)\/(\d+)/), edge = v(/Edg\/(\d+)/), firefox = v(/(?:Firefox|FxiOS)\/(\d+)/);
  if ((chrome !== null && chrome < 110) || (edge !== null && edge < 110) || (firefox !== null && firefox < 110)) return true;
  const safari = /Safari/.test(ua) && !/Chrome|CriOS|Edg|Firefox|FxiOS/.test(ua) ? v(/Version\/(\d+)/) : null;
  return safari !== null && safari < 15;
}

// A best guess at what made a click, from its user agent. Not proof.
function clickKind(ua, agent) {
  if (agent && agent !== 'script') return 'AI agent';
  if (agent === 'script' || CRAWLER.test(ua || '') || oldBrowser(ua || '')) return 'Crawler or preview';
  if (/Mozilla\/5\.0/.test(ua || '') && /Safari|Chrome|Firefox|Edg\//.test(ua || '')) return 'Browser';
  return 'Unknown';
}

function device(ua) {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Windows|X11|Linux/i.test(ua)) return 'Desktop';
  return 'Other';
}

async function promoStats() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    return Response.json({ error: 'SUPABASE_URL or SUPABASE_SECRET_KEY is not set.' }, { status: 503, headers: PRIVATE });
  }
  const since = new Date(Date.now() - 180 * 864e5).toISOString();
  try {
    const [events, mcp, poppy] = await Promise.all([
      readAll('promo_events', 'select=created_at,event,code,agent,path,tool_name,destination,user_agent&created_at=gte.' + since + '&order=created_at.asc'),
      readAll('tool_calls', 'select=created_at,client_name,tool_name&promo_code=not.is.null&is_test=eq.false&created_at=gte.' + since + '&order=created_at.asc'),
      readAll('poppy_events', 'select=created_at,event,agent,path,session_iss&created_at=gte.' + since + '&order=created_at.asc').catch(() => null),
    ]);
    const body = {
      generated_at: new Date().toISOString(),
      since,
      // Impressions: [time, code, agent, path, WebMCP tool].
      impressions: events.filter((e) => e.event === 'impression').map((e) => [e.created_at, e.code, e.agent, e.path, e.tool_name]),
      clicks: events.filter((e) => e.event === 'click').map((e) => ({
        at: e.created_at, code: e.code, agent: e.agent, kind: clickKind(e.user_agent, e.agent), device: device(e.user_agent || ''),
        destination: e.destination, ua: (e.user_agent || '').slice(0, 200),
      })),
      // MCP impressions, one per tool result that showed the code: [time, app, tool].
      mcp: mcp.map((r) => [r.created_at, r.client_name || 'unknown', r.tool_name]),
      // Personal Agent Protocol: [time, event, agent, path, session iss]. null if the table is missing.
      poppy: poppy && poppy.map((r) => [r.created_at, r.event, r.agent, r.path, r.session_iss]),
    };
    return Response.json(body, { headers: PRIVATE });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 502, headers: PRIVATE });
  }
}

export default async function middleware(request, context) {
  const url = new URL(request.url);

  if (url.pathname === '/promo-stats' || url.pathname === '/promo-stats/data') {
    if (!(await statsAuthorized(request))) {
      return new Response('Password required.', {
        status: 401,
        headers: Object.assign({ 'WWW-Authenticate': 'Basic realm="NYC RSVPs promo stats", charset="UTF-8"' }, PRIVATE),
      });
    }
    if (url.pathname === '/promo-stats/data') return promoStats();
    return; // The static page promo-stats.html.
  }

  const ua = request.headers.get('user-agent') || '';
  const agent = agentFor(ua);

  if (url.pathname === '/.well-known/poppy.json') {
    if (request.method === 'GET') logPoppy(context, request, url, ua, agent, 'view');
    return;
  }
  if (request.headers.get('poppy-session')) logPoppy(context, request, url, ua, agent, 'request');
  // /mcp is only matched for Poppy logging. vercel.json rewrites it after this.
  if (url.pathname === '/mcp') return;

  if (url.pathname === '/go/tableone') {
    const code = CODES.includes(url.searchParams.get('code')) ? url.searchParams.get('code') : null;
    const target = store(ua);
    log(context, { event: 'click', code, surface: code ? SURFACE[code] : null, agent, path: url.pathname, user_agent: ua.slice(0, 300), destination: target });
    return Response.redirect(target, 302);
  }

  if (url.pathname === '/promo/seen') {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    let body = {};
    try { body = JSON.parse(await request.text()); } catch (e) { /* ignore a bad body */ }
    if (body.code === 'NYCRSVPS-WEBMCP') {
      log(context, {
        event: 'impression', code: body.code, surface: 'webmcp',
        tool_name: typeof body.tool === 'string' ? body.tool.slice(0, 60) : null,
        agent: typeof body.agent === 'string' ? body.agent.slice(0, 30) : null,
        path: typeof body.page === 'string' ? body.page.slice(0, 200) : null, user_agent: ua.slice(0, 300),
      });
    }
    return new Response(null, { status: 204 });
  }

  // A page load: log it only for a known agent or fetcher. People in browsers are not logged.
  if (agent && request.method === 'GET' && !NO_OFFER.test(url.pathname)) {
    log(context, { event: 'impression', code: 'NYCRSVPS-WEB', surface: 'web', agent, path: url.pathname, user_agent: ua.slice(0, 300) });
  }
  // Returning nothing lets the request go on to the page.
}
