-- ============================================================================
-- Fix PostgREST 42703 errors, 57014 statement timeouts, and lock down
-- anonymous (anon / public) RLS & view exposures across internal ERP tables.
-- ============================================================================

-- 1. Add missing columns causing PostgREST 42703 errors
ALTER TABLE public.online_stores
    ADD COLUMN IF NOT EXISTS order_sync_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS chat_review_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- Backfill online_stores sync flags from app_settings.daraz_store_sync_modes if present
DO $$
DECLARE
    modes_json JSONB;
    kv RECORD;
BEGIN
    SELECT value INTO modes_json
    FROM public.app_settings
    WHERE key = 'daraz_store_sync_modes'
    LIMIT 1;

    IF modes_json IS NOT NULL AND jsonb_typeof(modes_json) = 'object' THEN
        FOR kv IN SELECT key, value FROM jsonb_each(modes_json)
        LOOP
            IF kv.key ~* '^[0-9a-f-]{36}$' AND jsonb_typeof(kv.value) = 'object' THEN
                UPDATE public.online_stores
                SET
                    order_sync_enabled = COALESCE((kv.value->>'order_sync_enabled')::boolean, order_sync_enabled),
                    chat_review_enabled = COALESCE((kv.value->>'chat_review_enabled')::boolean, chat_review_enabled)
                WHERE id = kv.key::uuid;
            END IF;
        END LOOP;
    END IF;
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Skipped online_stores backfill: %', SQLERRM;
END $$;

ALTER TABLE public.user_profiles
    ADD COLUMN IF NOT EXISTS email TEXT;

-- Backfill user_profiles.email from auth.users
UPDATE public.user_profiles up
SET email = u.email
FROM auth.users u
WHERE up.id = u.id
  AND (up.email IS NULL OR BTRIM(up.email) = '');

-- 2. Add missing performance indexes to stop 57014 statement timeouts & Warp worker kills
CREATE INDEX IF NOT EXISTS idx_daraz_orders_created_at_desc
    ON public.daraz_orders (created_at DESC)
    WHERE (deleted IS NULL OR deleted = FALSE);

CREATE INDEX IF NOT EXISTS idx_daraz_orders_shipped_at_desc
    ON public.daraz_orders (shipped_at DESC)
    WHERE (deleted IS NULL OR deleted = FALSE);

CREATE INDEX IF NOT EXISTS idx_daraz_orders_returned_delivered_at
    ON public.daraz_orders (returned_delivered_at DESC)
    WHERE (returned_delivered_at IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_daraz_order_items_order_seq
    ON public.daraz_order_items (order_id, item_sequence);

-- 3. Lock down internal ERP views (revoke anon access + enable security_invoker)
DO $$
DECLARE
    v TEXT;
    views_to_lock TEXT[] := ARRAY[
        'daily_sales_stats_view',
        'daraz_order_report_view',
        'daraz_order_report_view_optimized',
        'daraz_orders_with_totals',
        'inventory_price_reports_view',
        'product_prices_view',
        'stock_ledger_view'
    ];
BEGIN
    FOREACH v IN ARRAY views_to_lock
    LOOP
        IF EXISTS (
            SELECT 1 FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = v AND c.relkind = 'v'
        ) THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', v);
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated, service_role', v);
            EXECUTE format('ALTER VIEW public.%I SET (security_invoker = true)', v);
        END IF;
    END LOOP;
END $$;

-- 4. Lock down wide-open anon / public RLS policies on internal ERP tables
--    (Preserves full access for authenticated ERP staff and service_role; keeps
--     ecommerce_products public active catalog untouched.)

-- 4a. daraz_draft_listings (was mistakenly TO public instead of service_role/authenticated)
DROP POLICY IF EXISTS "Service role full access on daraz_draft_listings" ON public.daraz_draft_listings;
DROP POLICY IF EXISTS "Authenticated users can manage daraz_draft_listings" ON public.daraz_draft_listings;
CREATE POLICY "Authenticated users can manage daraz_draft_listings"
    ON public.daraz_draft_listings
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

-- 4b. daraz_tax_invoices
DROP POLICY IF EXISTS "daraz_tax_invoices_all_policy" ON public.daraz_tax_invoices;
DROP POLICY IF EXISTS "Authenticated users can manage daraz_tax_invoices" ON public.daraz_tax_invoices;
CREATE POLICY "Authenticated users can manage daraz_tax_invoices"
    ON public.daraz_tax_invoices
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

-- 4c. daraz_orders & daraz_order_items
DROP POLICY IF EXISTS "Users can view all daraz orders" ON public.daraz_orders;
DROP POLICY IF EXISTS "Users can update daraz orders" ON public.daraz_orders;
CREATE POLICY "Users can view all daraz orders"
    ON public.daraz_orders
    FOR SELECT
    TO authenticated
    USING (true);
CREATE POLICY "Users can update daraz orders"
    ON public.daraz_orders
    FOR UPDATE
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Users can view all daraz order items" ON public.daraz_order_items;
CREATE POLICY "Users can view all daraz order items"
    ON public.daraz_order_items
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

-- 4d. daraz_competitor_products & daraz_competitor_snapshots
DROP POLICY IF EXISTS "Allow public read access to daraz_competitor_products" ON public.daraz_competitor_products;
DROP POLICY IF EXISTS "Allow public write access to daraz_competitor_products" ON public.daraz_competitor_products;
DROP POLICY IF EXISTS "Authenticated users can manage daraz_competitor_products" ON public.daraz_competitor_products;
CREATE POLICY "Authenticated users can manage daraz_competitor_products"
    ON public.daraz_competitor_products
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Allow public read access to daraz_competitor_snapshots" ON public.daraz_competitor_snapshots;
DROP POLICY IF EXISTS "Allow public write access to daraz_competitor_snapshots" ON public.daraz_competitor_snapshots;
DROP POLICY IF EXISTS "Authenticated users can manage daraz_competitor_snapshots" ON public.daraz_competitor_snapshots;
CREATE POLICY "Authenticated users can manage daraz_competitor_snapshots"
    ON public.daraz_competitor_snapshots
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

-- 4e. Confidential product wholesale prices & internal products catalog
DROP POLICY IF EXISTS "Allow public read-only access to wholesale_prices" ON public.product_wholesale_prices;
DROP POLICY IF EXISTS "Authenticated users can manage product_wholesale_prices" ON public.product_wholesale_prices;
CREATE POLICY "Authenticated users can manage product_wholesale_prices"
    ON public.product_wholesale_prices
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Allow public read-only access to products" ON public.products;
DROP POLICY IF EXISTS "Full Public Access" ON public.products;

-- 4f. Stores, fiscal years, pages, settings, profiles
DROP POLICY IF EXISTS "Admin can manage online stores" ON public.online_stores;
DROP POLICY IF EXISTS "Anyone can view online stores" ON public.online_stores;
DROP POLICY IF EXISTS "Users can view all online stores" ON public.online_stores;
DROP POLICY IF EXISTS "Enable all access for authenticated users" ON public.online_stores;
DROP POLICY IF EXISTS "Authenticated users can manage online_stores" ON public.online_stores;
CREATE POLICY "Authenticated users can manage online_stores"
    ON public.online_stores
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Admin can manage retail stores" ON public.retail_stores;
DROP POLICY IF EXISTS "Anyone can view retail stores" ON public.retail_stores;
DROP POLICY IF EXISTS "Users can view all retail stores" ON public.retail_stores;
DROP POLICY IF EXISTS "Enable all access for authenticated users" ON public.retail_stores;
DROP POLICY IF EXISTS "Authenticated users can manage retail_stores" ON public.retail_stores;
CREATE POLICY "Authenticated users can manage retail_stores"
    ON public.retail_stores
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Admin can manage fiscal years" ON public.fiscal_years;
DROP POLICY IF EXISTS "Anyone can view fiscal years" ON public.fiscal_years;
DROP POLICY IF EXISTS "Users can view all fiscal years" ON public.fiscal_years;
DROP POLICY IF EXISTS "Authenticated users can manage fiscal_years" ON public.fiscal_years;
CREATE POLICY "Authenticated users can manage fiscal_years"
    ON public.fiscal_years
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Allow all access to pages" ON public.pages;
DROP POLICY IF EXISTS "Authenticated users can manage pages" ON public.pages;
CREATE POLICY "Authenticated users can manage pages"
    ON public.pages
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Allow all access to settings" ON public.settings;
DROP POLICY IF EXISTS "Authenticated users can manage settings" ON public.settings;
CREATE POLICY "Authenticated users can manage settings"
    ON public.settings
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Profiles are readable" ON public.profiles;
DROP POLICY IF EXISTS "Authenticated users can read profiles" ON public.profiles;
CREATE POLICY "Authenticated users can read profiles"
    ON public.profiles
    FOR SELECT
    TO authenticated
    USING (true);

-- 4g. Supplier ledger shares & comments (public /share/ledger/[token] now uses token-validated server admin client)
DROP POLICY IF EXISTS "Public read by token" ON public.supplier_ledger_shares;
DROP POLICY IF EXISTS "Authenticated users can manage supplier_ledger_shares" ON public.supplier_ledger_shares;
CREATE POLICY "Authenticated users can manage supplier_ledger_shares"
    ON public.supplier_ledger_shares
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Anyone can read comments" ON public.ledger_comments;
DROP POLICY IF EXISTS "Anyone can insert comments" ON public.ledger_comments;
DROP POLICY IF EXISTS "Authenticated users can manage ledger_comments" ON public.ledger_comments;
CREATE POLICY "Authenticated users can manage ledger_comments"
    ON public.ledger_comments
    FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

-- 5. Ask PostgREST to reload its schema cache immediately
NOTIFY pgrst, 'reload schema';
