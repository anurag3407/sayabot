import { describe, expect, it } from "vitest"
import { createDb } from "../../src/client"
import { runAllMigrations } from "../../src/migrate"

const PUBLIC_VIEWS = [
  "provider_keys_public",
  "org_tool_configs_public",
  "vector_providers_public",
  "workspace_connectors_public",
  "vault_secrets_public",
  "agent_secret_grants_public",
]

describe("Supabase Security Advisor invariants", () => {
  it("enables RLS on __sayabot_migrations and sets security_invoker on all public views", async () => {
    const { pool } = createDb("memory")
    try {
      await runAllMigrations(pool, { quiet: true })

      // 1. __sayabot_migrations must have RLS enabled and no client privileges
      const migTable = await pool.query(
        `SELECT relrowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = '__sayabot_migrations'`,
      )
      expect(migTable.rows[0]?.relrowsecurity).toBe(true)

      const migPrivs = await pool.query(
        `SELECT
           has_table_privilege('anon', 'public.__sayabot_migrations', 'SELECT') AS anon_select,
           has_table_privilege('authenticated', 'public.__sayabot_migrations', 'SELECT') AS auth_select`,
      )
      expect(migPrivs.rows[0]).toEqual({ anon_select: false, auth_select: false })

      // 2. All safe public views must have security_invoker = true
      const views = await pool.query(
        `SELECT c.relname, c.reloptions
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'v' AND c.relname = ANY($1::text[])`,
        [PUBLIC_VIEWS],
      )
      expect(views.rows.length).toBe(PUBLIC_VIEWS.length)
      for (const row of views.rows) {
        expect(row.reloptions, row.relname).toContain("security_invoker=true")
      }

      // 3. Ciphertext / secret columns must never be selectable by anon or authenticated
      const secretChecks = [
        ["public.provider_keys", "ciphertext"],
        ["public.provider_keys", "iv"],
        ["public.provider_keys", "tag"],
        ["public.org_tool_configs", "config_enc"],
        ["public.vector_providers", "ciphertext"],
        ["public.vector_providers", "iv"],
        ["public.vector_providers", "tag"],
        ["public.workspace_connectors", "ciphertext"],
        ["public.workspace_connectors", "iv"],
        ["public.workspace_connectors", "tag"],
      ] as const

      for (const [table, col] of secretChecks) {
        const res = await pool.query(
          `SELECT
             has_column_privilege('anon', $1, $2, 'SELECT') AS anon_col,
             has_column_privilege('authenticated', $1, $2, 'SELECT') AS auth_col`,
          [table, col],
        )
        expect(res.rows[0], `${table}.${col}`).toEqual({ anon_col: false, auth_col: false })
      }

      // 4. Safe view columns must remain readable for authenticated (for security_invoker)
      const safeChecks = [
        ["public.provider_keys", "last4"],
        ["public.org_tool_configs", "enabled"],
        ["public.vector_providers", "label"],
        ["public.workspace_connectors", "name"],
      ] as const

      for (const [table, col] of safeChecks) {
        const res = await pool.query(
          `SELECT
             has_column_privilege('anon', $1, $2, 'SELECT') AS anon_col,
             has_column_privilege('authenticated', $1, $2, 'SELECT') AS auth_col`,
          [table, col],
        )
        expect(res.rows[0], `${table}.${col}`).toEqual({ anon_col: false, auth_col: true })
      }

      // 5. Runtime role enforcement: authenticated cannot read base secret columns or __sayabot_migrations
      const client = await pool.connect()
      try {
        const expectDeniedAsAuthenticated = async (sql: string) => {
          await client.query("BEGIN")
          try {
            await client.query("SET LOCAL ROLE authenticated")
            await expect(client.query(sql)).rejects.toThrow()
          } finally {
            await client.query("ROLLBACK")
          }
        }
        await expectDeniedAsAuthenticated("SELECT * FROM public.__sayabot_migrations")
        await expectDeniedAsAuthenticated("SELECT ciphertext FROM public.provider_keys")
        await expectDeniedAsAuthenticated("SELECT * FROM public.provider_keys")
        await expectDeniedAsAuthenticated("SELECT config_enc FROM public.org_tool_configs")
        await expectDeniedAsAuthenticated("SELECT ciphertext FROM public.vector_providers")
        await expectDeniedAsAuthenticated("SELECT ciphertext FROM public.workspace_connectors")

        // Querying safe views as authenticated succeeds (0 rows when auth.uid() is null)
        await client.query("BEGIN")
        try {
          await client.query("SET LOCAL ROLE authenticated")
          const pkView = await client.query("SELECT id, last4 FROM public.provider_keys_public")
          expect(pkView.rows).toEqual([])
          const otView = await client.query("SELECT id, tool FROM public.org_tool_configs_public")
          expect(otView.rows).toEqual([])
          const vpView = await client.query("SELECT id, label FROM public.vector_providers_public")
          expect(vpView.rows).toEqual([])
          const wcView = await client.query(
            "SELECT id, name FROM public.workspace_connectors_public",
          )
          expect(wcView.rows).toEqual([])
        } finally {
          await client.query("ROLLBACK")
        }

        // Org members see their org's safe view rows while ciphertext remains blocked
        await client.query("BEGIN")
        try {
          const userId = "00000000-0000-0000-0000-000000000001"
          const orgId = "00000000-0000-0000-0000-000000000002"
          await client.query(
            `INSERT INTO public.profiles (id, display_name) VALUES ($1, 'Owner') ON CONFLICT DO NOTHING`,
            [userId],
          )
          await client.query(
            `INSERT INTO public.orgs (id, slug, name) VALUES ($1, 'test-org', 'Test Org') ON CONFLICT DO NOTHING`,
            [orgId],
          )
          await client.query(
            `INSERT INTO public.org_members (org_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING`,
            [orgId, userId],
          )
          await client.query(
            `INSERT INTO public.provider_keys (org_id, owner_user_id, provider, label, ciphertext, iv, tag, last4)
             VALUES ($1, $2, 'openai', 'Test Key', 'secret', 'iv', 'tag', '1234')`,
            [orgId, userId],
          )
          await client.query(
            `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$ SELECT '${userId}'::uuid; $$ LANGUAGE sql STABLE;`,
          )
          await client.query("SET LOCAL ROLE authenticated")
          const memberPk = await client.query(
            "SELECT label, last4 FROM public.provider_keys_public",
          )
          expect(memberPk.rows).toEqual([{ label: "Test Key", last4: "1234" }])
          await expect(
            client.query("SELECT ciphertext FROM public.provider_keys"),
          ).rejects.toThrow()
        } finally {
          await client.query("ROLLBACK")
        }
      } finally {
        client.release()
      }

      // 6. notify_vault_changed pins search_path = public
      const fn = await pool.query(
        `SELECT proconfig FROM pg_proc WHERE oid = to_regprocedure('public.notify_vault_changed()')`,
      )
      expect(fn.rows[0]?.proconfig).toContain("search_path=public")

      // 7. room_latest_previews RPC is SECURITY INVOKER with search_path = public and enforces RLS
      const previewFn = await pool.query(
        `SELECT prosecdef, proconfig
         FROM pg_proc
         WHERE oid = to_regprocedure('public.room_latest_previews(uuid[], boolean)')`,
      )
      expect(previewFn.rows[0]?.prosecdef).toBe(false)
      expect(previewFn.rows[0]?.proconfig).toContain("search_path=public")

      await client.query("BEGIN")
      try {
        const userId = "00000000-0000-0000-0000-000000000011"
        const orgId = "00000000-0000-0000-0000-000000000012"
        const roomId = "00000000-0000-0000-0000-000000000013"
        const outsiderId = "00000000-0000-0000-0000-000000000014"
        await client.query(
          `INSERT INTO public.profiles (id, display_name) VALUES ($1, 'Alice'), ($2, 'Bob') ON CONFLICT DO NOTHING`,
          [userId, outsiderId],
        )
        await client.query(
          `INSERT INTO public.orgs (id, slug, name) VALUES ($1, 'p-org', 'P Org') ON CONFLICT DO NOTHING`,
          [orgId],
        )
        await client.query(
          `INSERT INTO public.org_members (org_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`,
          [orgId, userId],
        )
        await client.query(
          `INSERT INTO public.rooms (id, org_id, name, kind) VALUES ($1, $2, 'general', 'public') ON CONFLICT DO NOTHING`,
          [roomId, orgId],
        )
        const longText = "x".repeat(500)
        await client.query(
          `INSERT INTO public.messages (room_id, sender_type, sender_id, content, status, metadata, created_at)
           VALUES ($1, 'human', $2, 'older', 'complete', '{}'::jsonb, now() - interval '10 seconds'),
                  ($1, 'human', $2, $3, 'complete', '{"agentName":"Saya"}'::jsonb, now())`,
          [roomId, userId, longText],
        )
        await client.query(
          `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$ SELECT '${userId}'::uuid; $$ LANGUAGE sql STABLE;`,
        )
        await client.query("SET LOCAL ROLE authenticated")
        const own = await client.query(
          `SELECT room_id, content_preview, agent_name FROM public.room_latest_previews(ARRAY[$1]::uuid[], true)`,
          [roomId],
        )
        expect(own.rows).toHaveLength(1)
        expect(own.rows[0].content_preview).toHaveLength(200)
        expect(own.rows[0].agent_name).toBe("Saya")

        await client.query("RESET ROLE")
        await client.query(
          `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$ SELECT '${outsiderId}'::uuid; $$ LANGUAGE sql STABLE;`,
        )
        await client.query("SET LOCAL ROLE authenticated")
        const outsider = await client.query(
          `SELECT room_id FROM public.room_latest_previews(ARRAY[$1]::uuid[], true)`,
          [roomId],
        )
        expect(outsider.rows).toEqual([])
      } finally {
        await client.query("ROLLBACK")
      }
    } finally {
      await pool.end()
    }
  }, 60_000)
})
