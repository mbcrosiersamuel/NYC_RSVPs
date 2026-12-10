// Vercel Routing Middleware for the static site. It does three things for the TableOne partner offer:
//   1. Logs one "impression" row when a known AI agent or fetcher loads a page or /llms.txt. Each carries the
//      offer code NYCRSVPS-WEB (JSON-LD and footer, or the llms.txt section), so each fetch is one showing.
//   2. Serves /go/tableone?code=...: logs one "click" row, then sends the user to the right app store.
//   3. Accepts POST /promo/seen beacons from the WebMCP tools (code NYCRSVPS-WEBMCP), and logs them.
// It also logs Personal Agent Protocol (Poppy) use to poppy_events:
//   4. "view": each GET of /.well-known/poppy.json, the discovery document.
//   5. "request": each request to /mcp or a page that carries a Poppy-Session header.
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
    '/:page(index|reservation-open-date-calculator|why-timing-reservations-is-so-hard|chatgpt-claude-app|mcp-server|privacy|tos|support)',
    '/:page(index|reservation-open-date-calculator|why-timing-reservations-is-so-hard|chatgpt-claude-app|mcp-server|privacy|tos|support).html',
  ],
};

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

export default async function middleware(request, context) {
  const url = new URL(request.url);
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
  if (agent && request.method === 'GET') {
    log(context, { event: 'impression', code: 'NYCRSVPS-WEB', surface: 'web', agent, path: url.pathname, user_agent: ua.slice(0, 300) });
  }
  // Returning nothing lets the request go on to the page.
}
