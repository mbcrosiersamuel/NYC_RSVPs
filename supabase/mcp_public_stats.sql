-- Public usage stats for https://www.nycrsvps.com/mcp
--
-- Run this in the NYC RSVPs Supabase project (SQL editor). The page calls
-- POST /rest/v1/rpc/mcp_public_stats with the publishable key. The result is cached in
-- mcp_public_stats_cache and rebuilt once a day by pg_cron, so page views never scan tool_calls.
-- It returns only daily totals, never rows, session IDs, user agents, request text, or city names.
--
-- Rules:
-- * Data starts on 2026-10-06. Calls before 2026-10-19 (launch tests and fuzzing), test, smoke, audit,
--   and deploy-check rows, and catalog crawlers are marked as test traffic (app "Test").
-- * Restaurants, neighborhoods, places, speed, and unmatched terms use real traffic only.
-- * A "sweep" is a search for one or two letters (models listing the catalog letter by letter).
--   Sweeps count as calls, but not as interest in a restaurant.
-- * Restaurants, neighborhoods, places, unmatched terms, and speed have the app as their last element, so the
--   page's app filter applies to them. Speed rows with app 'All' are for all apps together (percentiles
--   can't be added up across apps).
-- * Locations are US state or country code only. Unmatched search terms show only when at least
--   two calls used them.
-- * Since Dec 2026 the server logs every MCP request, not only tool calls (column `method`). Charts
--   count tool calls only. The funnel follows one MCP connection (`connection_id`) from initialize
--   to tools/list to a tool call. ChatGPT sends no initialize and no session header, so it has its own
--   funnel (`chat_funnel`), which follows one conversation (`session_id`) from a tool call to a result to a card. Run the connector migration 20261202000000_tool_calls_request_log.sql
--   before this file: it adds `method`, `connection_id`, and `is_test`.

create or replace function public.mcp_public_stats_compute()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
with classified as (
  select
    c.id,
    c.method,
    c.connection_id,
    (c.created_at at time zone 'America/New_York')::date as day,
    c.tool_name as tool,
    case
      when c.created_at < '2026-10-19'
        or coalesce(c.source, '') in ('smoke', 'audit', 'deploy-check', 'deploy_check')
        or (coalesce(c.source, '') = 'unknown' and coalesce(c.user_agent, '') not ilike 'muse%')
        or coalesce(c.user_agent, '') ilike 'reason-catalog-sync%'
        or c.is_test then 'Test'
      -- The Codex app names itself. "openai-mcp/1.0.0 (Codex)" with source chatgpt stays ChatGPT: some of
      -- those conversations continue in the ChatGPT phone app.
      when c.source = 'codex' or c.user_agent ~* '^codex ?(desktop|browser)' or (c.user_agent ilike '%codex%' and coalesce(c.source, '') not like 'chatgpt%') then 'Codex'
      when c.source = 'claude' or c.user_agent ilike '%claude%' then 'Claude'
      when c.user_agent ilike 'muse%' then 'Muse'
      when c.source like 'chatgpt%' then 'ChatGPT'
      else 'Other'
    end as client,
    c.args,
    c.error is not null and c.error <> '' as is_error,
    coalesce(c.result_summary, '') ilike 'no tracked%' as is_empty,
    c.session_id,
    c.duration_ms,
    nullif(trim(both '"' from c.user_location::text), '') as loc,
    c.tool_name = 'search_restaurants'
      and length(coalesce(c.args->>'query', c.args->>'name', 'xxx')) <= 2 as is_sweep
  from tool_calls c
  where c.created_at >= '2026-10-06'
    and coalesce(c.source, '') <> 'dispatch'
    and c.tool_name not like 'events/%'
    and c.tool_name <> 'deploy_check'
),
-- Tool calls only. Rows from before the method column are all tool calls.
calls as (select * from classified where coalesce(method, 'tools/call') = 'tools/call'),
-- One row per MCP connection that started with initialize. Its app is the app of its tool calls when
-- it made any, because some hosts name themselves only on tool calls.
connections as (
  select
    connection_id,
    min(day) filter (where method = 'initialize') as day,
    coalesce(min(client) filter (where method = 'tools/call'), min(client)) as client,
    bool_or(method = 'tools/list') as listed,
    bool_or(method = 'tools/call') as called,
    bool_or(method = 'tools/call' and not is_error) as answered
  from classified
  where connection_id is not null
  group by connection_id
  having bool_or(method = 'initialize')
),
real as (select * from calls where client <> 'Test'),
-- Restaurants each call asked about: by ID, by ID list, or by name.
mentions as (
  select distinct c.id, c.day, c.client, r.name, r.area
  from real c
  cross join lateral (
    select c.args->>'restaurant_id' as v
    union all select jsonb_array_elements_text(case when jsonb_typeof(c.args->'restaurant_ids') = 'array' then c.args->'restaurant_ids' else '[]' end)
    union all select jsonb_array_elements_text(case when jsonb_typeof(c.args->'names') = 'array' then c.args->'names' else '[]' end)
    union all select c.args->>'name'
    union all select c.args->>'restaurant_name'
    union all select c.args->>'query'
  ) a
  join restaurants r on r.id::text = a.v or lower(r.name) = lower(trim(a.v))
  where not c.is_sweep
),
-- Search terms that matched nothing we track.
unmatched as (
  select c.day, c.client,
    case when c.args ? 'neighborhood' then 'neighborhood' when c.args ? 'cuisine' then 'cuisine' else 'restaurant' end as kind,
    lower(trim(coalesce(c.args->>'neighborhood', c.args->>'cuisine', c.args->>'name', c.args->>'query'))) as term
  from real c
  where c.tool = 'search_restaurants' and c.is_empty and not c.is_sweep
  union all
  select c.day, c.client, 'restaurant', lower(trim(n))
  from real c
  cross join lateral jsonb_array_elements_text(case when jsonb_typeof(c.args->'names') = 'array' then c.args->'names' else '[]' end) n
  where not exists (select 1 from restaurants r where lower(r.name) = lower(trim(n)))
),
unmatched_ok as (
  select u.day, u.client,
    case when u.kind = 'restaurant' and u.term ~ '^(american|bbq|brunch|chinese|french|greek|indian|italian|japanese|korean|mediterranean|mexican|pizza|seafood|spanish|steak|steakhouse|sushi|thai|vegetarian|vegan)$'
         then 'cuisine' else u.kind end as kind,
    u.term
  from unmatched u
  where u.term ~ '^[a-z0-9 &''.-]{3,40}$'
    and u.term !~ '(restaurant|popular|hard to|hard-to|nyc|reservation)'
    -- Leave out partial names of places we track (for example "torrisi"): those are search misses, not missing restaurants.
    and not exists (select 1 from restaurants r where lower(r.name) like '%' || u.term || '%' or u.term like '%' || lower(r.name) || '%')
    -- Leave out neighborhoods and boroughs we already cover (the search missed for another reason).
    and not (u.kind = 'neighborhood' and (u.term in ('manhattan', 'brooklyn', 'queens', 'bronx', 'staten island')
      or exists (select 1 from restaurants r where lower(r.area) = u.term)))
    and u.term in (select term from unmatched group by term having count(*) >= 2)
),
conversations as (
  select min(day) as day, min(client) as client, count(*) as calls
  from real where session_id is not null group by session_id
),
-- OpenAI apps: one row per conversation. Calls with a connection_id are in `connections` instead.
chats as (
  select min(day) as day, min(client) as client,
    bool_or(not is_error and not is_empty) as found,
    bool_or(tool = 'render_reservation_options' and not is_error) as card
  from real
  where session_id is not null and connection_id is null and client in ('ChatGPT', 'Codex')
  group by session_id
)
select jsonb_build_object(
  'generated_at', now(),
  'since', '2026-10-06',
  'catalog_size', (select count(*) from restaurants),
  'calls', (select coalesce(jsonb_agg(jsonb_build_array(day, tool, client, n, errors, sweeps) order by day), '[]') from (
      select day, tool, client, count(*) n, count(*) filter (where is_error) errors, count(*) filter (where is_sweep) sweeps
      from calls group by 1, 2, 3) t),
  -- [day, name, n, app]
  'restaurants', (select coalesce(jsonb_agg(jsonb_build_array(day, name, n, client) order by day), '[]') from (
      select day, name, client, count(*) n from mentions group by 1, 2, 3) t),
  'areas', (select coalesce(jsonb_agg(jsonb_build_array(day, area, n, client) order by day), '[]') from (
      select day, area, client, count(*) n from mentions where area is not null group by 1, 2, 3) t),
  'locations', (select coalesce(jsonb_agg(jsonb_build_array(day, place, n, client) order by day), '[]') from (
      select day, client,
        case when p[array_length(p, 1)] = 'US' and array_length(p, 1) >= 2 then 'US-' || p[array_length(p, 1) - 1]
             else p[array_length(p, 1)] end as place,
        count(*) n
      from (select day, client, regexp_split_to_array(loc, '\s*,\s*') p from real where loc is not null and loc <> '*') x
      group by 1, 2, 3) t),
  'conversations', (select coalesce(jsonb_agg(jsonb_build_array(day, client, n, calls) order by day), '[]') from (
      select day, client, count(*) n, sum(calls) calls from conversations group by 1, 2) t),
  -- [week, tool, n, errors, p50, p95, app]. App 'All' rows are all apps together.
  'speed', (select coalesce(jsonb_agg(jsonb_build_array(week, tool, n, errors, p50, p95, app) order by week), '[]') from (
      select date_trunc('week', day)::date as week, tool, coalesce(client, 'All') as app, count(*) n, count(*) filter (where is_error) errors,
        round(percentile_cont(0.5) within group (order by duration_ms))::int p50,
        round(percentile_cont(0.95) within group (order by duration_ms))::int p95
      from real where duration_ms is not null and tool in ('search_restaurants', 'render_reservation_options', 'prepare_reminder', 'find_upcoming_releases')
      group by grouping sets ((date_trunc('week', day)::date, tool), (date_trunc('week', day)::date, tool, client))) t),
  'funnel_since', (select min(day) from connections),
  -- [day, app, connections, listed tools, called a tool, got an answer]
  'funnel', (select coalesce(jsonb_agg(jsonb_build_array(day, client, n, listed, called, answered) order by day), '[]') from (
      select day, client, count(*) n, count(*) filter (where listed) listed, count(*) filter (where called) called,
        count(*) filter (where answered) answered
      from connections group by 1, 2) t),
  -- [day, app, conversations that called a tool, got a result, saw a card]
  'chat_funnel', (select coalesce(jsonb_agg(jsonb_build_array(day, client, n, found, card) order by day), '[]') from (
      select day, client, count(*) n, count(*) filter (where found) found, count(*) filter (where card) card from chats group by 1, 2) t),
  -- [day, kind, term, n, app]
  'unmatched', (select coalesce(jsonb_agg(jsonb_build_array(day, kind, term, n, client) order by day), '[]') from (
      select day, kind, term, client, count(*) n from unmatched_ok group by 1, 2, 3, 4) t)
);
$$;

-- Old version took no cache; drop it so the new one replaces it cleanly.
drop function if exists public.mcp_public_stats();

create table if not exists public.mcp_public_stats_cache (
  id int primary key default 1 check (id = 1),
  stats jsonb not null,
  refreshed_at timestamptz not null default now()
);
alter table public.mcp_public_stats_cache enable row level security;

create or replace function public.mcp_public_stats_refresh()
returns void
language sql
security definer
set search_path = public
as $$
  insert into mcp_public_stats_cache (id, stats, refreshed_at) values (1, mcp_public_stats_compute(), now())
  on conflict (id) do update set stats = excluded.stats, refreshed_at = excluded.refreshed_at;
$$;

-- What the page calls. Returns the cached copy; builds it once if the cache is empty.
create or replace function public.mcp_public_stats()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare result jsonb;
begin
  select stats into result from mcp_public_stats_cache where id = 1;
  if result is null then
    perform mcp_public_stats_refresh();
    select stats into result from mcp_public_stats_cache where id = 1;
  end if;
  return result;
end;
$$;

revoke all on function public.mcp_public_stats_compute() from public, anon, authenticated;
revoke all on function public.mcp_public_stats_refresh() from public, anon, authenticated;
revoke all on function public.mcp_public_stats() from public;
grant execute on function public.mcp_public_stats() to anon, authenticated;

-- Rebuild the cache every day at 5:00 AM New York time (10:00 UTC), and now.
select cron.unschedule('mcp-public-stats') where exists (select 1 from cron.job where jobname = 'mcp-public-stats');
select cron.schedule('mcp-public-stats', '0 10 * * *', $$select public.mcp_public_stats_refresh()$$);
select public.mcp_public_stats_refresh();
