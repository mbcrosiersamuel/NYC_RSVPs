-- Public WebMCP counts for nycrsvps.com/mcp.
-- Returns one row per day and tool from the old site log (webmcp_events), before the Agent Ready tag
-- took over on 2026-10-21. It returns counts only, never args, so the table itself stays unreadable.
-- Run once in the SQL editor of project jguqwrdhbqdpunqmhflt.

create or replace function public.webmcp_public_stats()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_array(day, tool_name, n) order by day), '[]')
  from (
    select (created_at at time zone 'America/New_York')::date as day, tool_name, count(*) as n
    from webmcp_events
    where created_at < '2026-10-21'
    group by 1, 2
  ) t;
$$;

revoke all on function public.webmcp_public_stats() from public;
grant execute on function public.webmcp_public_stats() to anon, authenticated;

-- Check: should list days from March to October.
select public.webmcp_public_stats();
