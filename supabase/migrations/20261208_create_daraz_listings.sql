-- Daraz Products rework: one row per (inventory product x seller SKU slot).
-- Holds the live Daraz copy (title/description/highlights), a local draft,
-- and update tracking. Never stores or syncs stock.

CREATE TABLE IF NOT EXISTS public.daraz_listings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id TEXT NOT NULL,                       -- products.id (as text)
    slot SMALLINT NOT NULL CHECK (slot BETWEEN 1 AND 4),
    store_id UUID,
    seller_account TEXT,
    seller_sku TEXT NOT NULL,
    daraz_item_id TEXT,
    daraz_sku_id TEXT,

    -- Live copy pulled from Daraz
    title TEXT,
    description TEXT,
    highlights TEXT,
    status TEXT,
    images JSONB DEFAULT '[]'::jsonb,
    price NUMERIC,
    special_price NUMERIC,
    daraz_url TEXT,
    daraz_updated_time TIMESTAMPTZ,
    last_synced_at TIMESTAMPTZ,
    removed_from_daraz BOOLEAN NOT NULL DEFAULT FALSE,

    -- Local draft (title/description/highlights only)
    draft_title TEXT,
    draft_description TEXT,
    draft_highlights TEXT,
    draft_saved_at TIMESTAMPTZ,
    draft_source TEXT,                              -- ui | ai | connector
    draft_base_hash TEXT,                           -- hash of live copy when draft was made
    has_draft BOOLEAN NOT NULL DEFAULT FALSE,

    -- Push tracking
    last_pushed_at TIMESTAMPTZ,
    last_pushed_by TEXT,
    last_push_error TEXT,

    -- Derived by sync
    shared_item BOOLEAN NOT NULL DEFAULT FALSE,
    shared_with TEXT[] DEFAULT '{}',
    content_score TEXT NOT NULL DEFAULT 'incomplete',  -- excellent | to_be_improved | incomplete
    content_missing JSONB DEFAULT '[]'::jsonb,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (product_id, slot)
);

CREATE INDEX IF NOT EXISTS idx_daraz_listings_store ON public.daraz_listings (store_id);
CREATE INDEX IF NOT EXISTS idx_daraz_listings_sku ON public.daraz_listings (lower(seller_sku));
CREATE INDEX IF NOT EXISTS idx_daraz_listings_item ON public.daraz_listings (daraz_item_id);
CREATE INDEX IF NOT EXISTS idx_daraz_listings_draft ON public.daraz_listings (has_draft) WHERE has_draft;
CREATE INDEX IF NOT EXISTS idx_daraz_listings_pushed ON public.daraz_listings (last_pushed_at);

CREATE TABLE IF NOT EXISTS public.daraz_unmatched_skus (
    store_id UUID NOT NULL,
    seller_account TEXT,
    seller_sku TEXT NOT NULL,
    daraz_item_id TEXT,
    title TEXT,
    status TEXT,
    image_url TEXT,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (store_id, seller_sku)
);

CREATE TABLE IF NOT EXISTS public.daraz_listing_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id UUID NOT NULL REFERENCES public.daraz_listings(id) ON DELETE CASCADE,
    action TEXT NOT NULL,                           -- push | revert | draft
    source TEXT,                                    -- ui | ai | connector | sync
    before JSONB,
    after JSONB,
    user_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_daraz_listing_history_listing ON public.daraz_listing_history (listing_id, created_at DESC);

ALTER TABLE public.daraz_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daraz_unmatched_skus ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daraz_listing_history ENABLE ROW LEVEL SECURITY;

-- All access goes through server routes using the service role (bypasses RLS).
-- Authenticated users get read-only access.
DROP POLICY IF EXISTS "daraz_listings_read" ON public.daraz_listings;
CREATE POLICY "daraz_listings_read" ON public.daraz_listings FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "daraz_unmatched_read" ON public.daraz_unmatched_skus;
CREATE POLICY "daraz_unmatched_read" ON public.daraz_unmatched_skus FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "daraz_listing_history_read" ON public.daraz_listing_history;
CREATE POLICY "daraz_listing_history_read" ON public.daraz_listing_history FOR SELECT TO authenticated USING (true);
