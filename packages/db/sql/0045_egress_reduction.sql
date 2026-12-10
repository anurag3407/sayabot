-- 0045_egress_reduction.sql
-- Lightweight RPC for sidebar/home chat previews: returns at most one row per room
-- with only a 200-char text preview instead of streaming hundreds of full message bodies
-- and metadata JSONB blobs over PostgREST.

create or replace function public.room_latest_previews(
  p_room_ids uuid[],
  p_top_level_only boolean default false
)
returns table (
  room_id uuid,
  content_preview text,
  sender_type text,
  sender_id uuid,
  status text,
  created_at timestamptz,
  mentions text[],
  agent_name text
)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct on (m.room_id)
    m.room_id,
    left(regexp_replace(m.content, '\s+', ' ', 'g'), 200) as content_preview,
    m.sender_type::text,
    m.sender_id,
    m.status::text,
    m.created_at,
    m.mentions,
    m.metadata->>'agentName' as agent_name
  from public.messages m
  where m.room_id = any(p_room_ids)
    and (not p_top_level_only or m.thread_root_id is null)
  order by m.room_id, m.created_at desc;
$$;

revoke all on function public.room_latest_previews(uuid[], boolean) from public, anon;
grant execute on function public.room_latest_previews(uuid[], boolean) to authenticated, service_role;
