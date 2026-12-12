-- Add category & background AI queue fields to daraz_listings,
-- and create daraz_cross_list_drafts for "Add to Store" (single + bulk, PC-off background AI).

ALTER TABLE public.daraz_listings
    ADD COLUMN IF NOT EXISTS primary_category_id TEXT,
    ADD COLUMN IF NOT EXISTS category_path TEXT,
    ADD COLUMN IF NOT EXISTS ai_job_status TEXT,            -- queued | generating | failed | null
    ADD COLUMN IF NOT EXISTS ai_job_error TEXT,
    ADD COLUMN IF NOT EXISTS ai_job_attempts SMALLINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS ai_job_next_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS ai_job_requested_by TEXT;

CREATE INDEX IF NOT EXISTS idx_daraz_listings_ai_job
    ON public.daraz_listings (ai_job_status, ai_job_next_at)
    WHERE ai_job_status IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.daraz_cross_list_drafts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_listing_id UUID REFERENCES public.daraz_listings(id) ON DELETE SET NULL,
    source_product_id TEXT NOT NULL,                        -- inventory products.id
    source_seller_account TEXT,
    source_seller_sku TEXT,
    source_daraz_item_id TEXT,
    source_store_id UUID,

    -- Base product info carried over unchanged
    product_name TEXT NOT NULL,
    source_title TEXT,
    source_description TEXT,
    source_highlights TEXT,
    images JSONB NOT NULL DEFAULT '[]'::jsonb,
    primary_category_id TEXT,
    category_path TEXT,
    price NUMERIC,
    special_price NUMERIC,

    -- Target stores (array of online_stores.id UUIDs) & AI-generated content per storeId
    target_stores JSONB NOT NULL DEFAULT '[]'::jsonb,
    titles_per_store JSONB NOT NULL DEFAULT '{}'::jsonb,
    descriptions_per_store JSONB NOT NULL DEFAULT '{}'::jsonb,
    highlights_per_store JSONB NOT NULL DEFAULT '{}'::jsonb,

    -- Background queue & lifecycle state
    status TEXT NOT NULL DEFAULT 'queued',                  -- queued | generating | ready | saved_to_new_listing | pushed | failed
    attempts SMALLINT NOT NULL DEFAULT 0,
    next_run_at TIMESTAMPTZ DEFAULT NOW(),
    error TEXT,
    used_provider TEXT,

    -- Outcome links
    new_listing_draft_id UUID,
    push_results JSONB,

    created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_daraz_cross_list_status
    ON public.daraz_cross_list_drafts (status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_daraz_cross_list_created
    ON public.daraz_cross_list_drafts (created_at DESC);

ALTER TABLE public.daraz_cross_list_drafts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "daraz_cross_list_drafts_read" ON public.daraz_cross_list_drafts;
CREATE POLICY "daraz_cross_list_drafts_read"
    ON public.daraz_cross_list_drafts FOR SELECT TO authenticated USING (true);
