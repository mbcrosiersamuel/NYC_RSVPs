-- Personal Agent Protocol (Poppy) usage for www.nycrsvps.com.
--   view     GET /.well-known/poppy.json (the discovery document). One row per fetch.
--   request  any request to /mcp or a site page that carries a Poppy-Session header,
--            which only Poppy-aware personal agents send.
-- middleware.js writes the rows with the server-only secret key. Until this table exists, the inserts
-- fail and nothing is logged; pages are not affected.
-- Additive and safe to run again. Run once in the SQL editor of project jguqwrdhbqdpunqmhflt.

create table if not exists public.poppy_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  event text not null check (event in ('view', 'request')),
  method text,
  path text,
  agent text,              -- openai, anthropic, script, ... from the user agent
  poppy_version text,      -- Poppy-Version header
  session_iss text,        -- iss claim of the Poppy-Session JWT (the personal agent's client_id); not verified
  session_agent_id text,   -- agent_id claim of the Poppy-Session JWT, if present; not verified
  user_agent text
);

create index if not exists poppy_events_event_created_idx on public.poppy_events (event, created_at);

-- Only the server (secret key) writes. No policies: anon and authenticated cannot read or write.
alter table public.poppy_events enable row level security;

-- One row per day and event.
create or replace view public.poppy_daily
with (security_invoker = true) as
select date_trunc('day', created_at at time zone 'America/New_York')::date as day,
       event, coalesce(agent, 'unknown') as agent, count(*)::int as n
from public.poppy_events
group by 1, 2, 3;

revoke all on public.poppy_daily from anon, authenticated;

-- Check:
-- select * from public.poppy_daily order by day desc;
