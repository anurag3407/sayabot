-- 0044_supabase_security_advisor.sql
-- Resolves Supabase Security Advisor errors:
--   1. Enable RLS and revoke public/client access on public.__sayabot_migrations.
--   2. Switch safe public views to security_invoker = true with column-level SELECT
--      grants on non-secret columns only and org-scoped SELECT RLS policies so
--      ciphertext/config_enc columns remain unreachable outside service_role.
--   3. Pin search_path on SECURITY DEFINER trigger function notify_vault_changed.

-- 1. Lock down migration ledger table in public schema
alter table if exists public.__sayabot_migrations enable row level security;
do $$ begin
  if to_regclass('public.__sayabot_migrations') is not null then
    execute 'revoke all on public.__sayabot_migrations from anon, authenticated, public';
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute 'grant all on public.__sayabot_migrations to service_role';
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role')
       and to_regclass('public.__sayabot_migrations_id_seq') is not null then
      execute 'grant all on sequence public.__sayabot_migrations_id_seq to service_role';
    end if;
  end if;
end $$;

-- 2. provider_keys: column-level safe SELECT + org-member RLS + security_invoker view
revoke all on public.provider_keys from anon, authenticated, public;
grant select (id, org_id, owner_user_id, provider, base_url, label, last4, created_at)
  on public.provider_keys to authenticated;
drop policy if exists provider_keys_select_member on public.provider_keys;
create policy provider_keys_select_member on public.provider_keys
  for select to authenticated
  using (public.is_org_member(org_id));
alter view if exists public.provider_keys_public set (security_invoker = true);

-- 3. org_tool_configs: column-level safe SELECT + org-admin RLS + security_invoker view
revoke all on public.org_tool_configs from anon, authenticated, public;
grant select (id, org_id, tool, enabled, updated_at)
  on public.org_tool_configs to authenticated;
drop policy if exists org_tool_configs_select_admin on public.org_tool_configs;
create policy org_tool_configs_select_admin on public.org_tool_configs
  for select to authenticated
  using (public.is_org_admin(org_id));
alter view if exists public.org_tool_configs_public set (security_invoker = true);

-- 4. vector_providers: column-level safe SELECT + org-member RLS + security_invoker view
revoke all on public.vector_providers from anon, authenticated, public;
grant select (
  id,
  org_id,
  owner_user_id,
  kind,
  provider,
  label,
  endpoint_url,
  last4,
  config,
  is_active,
  created_at,
  updated_at
) on public.vector_providers to authenticated;
drop policy if exists vector_providers_select_member on public.vector_providers;
create policy vector_providers_select_member on public.vector_providers
  for select to authenticated
  using (public.is_org_member(org_id));
alter view if exists public.vector_providers_public set (security_invoker = true);

-- 5. workspace_connectors: column-level safe SELECT + org-member RLS + security_invoker view
revoke all on public.workspace_connectors from anon, authenticated, public;
grant select (
  id,
  org_id,
  owner_user_id,
  source,
  name,
  status,
  auth_type,
  last4,
  config,
  last_synced_at,
  error_message,
  created_at,
  updated_at
) on public.workspace_connectors to authenticated;
drop policy if exists workspace_connectors_select_member on public.workspace_connectors;
create policy workspace_connectors_select_member on public.workspace_connectors
  for select to authenticated
  using (public.is_org_member(org_id));
alter view if exists public.workspace_connectors_public set (security_invoker = true);

-- 6. Pin search_path on SECURITY DEFINER trigger function from 0009
do $$ begin
  if to_regprocedure('public.notify_vault_changed()') is not null then
    alter function public.notify_vault_changed() set search_path = public;
  end if;
end $$;
