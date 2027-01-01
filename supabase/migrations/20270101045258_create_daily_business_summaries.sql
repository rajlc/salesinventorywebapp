-- Daily Business Summary snapshots (Nepal time Asia/Kathmandu, finalized at midnight NPT)
-- Stores daily aggregated metrics for Daraz Orders (shipped & returned), New Product Listings,
-- Purchases (Buy & Sell), Delivered Quantity & Profit, and Telegram 9 PM delivery audit.

CREATE TABLE IF NOT EXISTS public.daily_business_summaries (
    summary_date              DATE PRIMARY KEY,
    is_finalized              BOOLEAN NOT NULL DEFAULT FALSE,
    finalized_at              TIMESTAMPTZ,

    -- 1. Daraz Order Summary (shipped on date + returned on date)
    total_daraz_orders        INTEGER NOT NULL DEFAULT 0,
    total_daraz_sales         NUMERIC(14,2) NOT NULL DEFAULT 0,
    total_returned_orders     INTEGER NOT NULL DEFAULT 0,
    total_returned_amount     NUMERIC(14,2) NOT NULL DEFAULT 0,
    store_orders_breakdown    JSONB NOT NULL DEFAULT '[]'::jsonb,

    -- 2. New Product Listings (pushed/published on date)
    total_new_listings        INTEGER NOT NULL DEFAULT 0,
    unique_new_products       INTEGER NOT NULL DEFAULT 0,
    store_listings_breakdown  JSONB NOT NULL DEFAULT '[]'::jsonb,

    -- 3. Purchase Summary (Buy vs Sell)
    buy_purchase_amount       NUMERIC(14,2) NOT NULL DEFAULT 0,
    buy_purchase_count        INTEGER NOT NULL DEFAULT 0,
    sell_purchase_amount      NUMERIC(14,2) NOT NULL DEFAULT 0,
    sell_purchase_count       INTEGER NOT NULL DEFAULT 0,
    total_purchase_amount     NUMERIC(14,2) NOT NULL DEFAULT 0,

    -- 4. Delivered Order & Profit Summary (delivered on date)
    total_delivered_qty       INTEGER NOT NULL DEFAULT 0,
    total_delivered_revenue   NUMERIC(14,2) NOT NULL DEFAULT 0,
    total_delivered_cost      NUMERIC(14,2) NOT NULL DEFAULT 0,
    total_delivered_fees      NUMERIC(14,2) NOT NULL DEFAULT 0,
    total_delivered_profit    NUMERIC(14,2) NOT NULL DEFAULT 0,
    delivered_synced_count    INTEGER NOT NULL DEFAULT 0,
    delivered_unsynced_count  INTEGER NOT NULL DEFAULT 0,
    store_delivered_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb,

    -- Telegram 9 PM summary delivery audit
    telegram_sent_at          TIMESTAMPTZ,
    telegram_message_id       TEXT,

    computed_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_daily_business_summaries_date_desc
    ON public.daily_business_summaries (summary_date DESC);

-- Enable Row Level Security (Supabase best practice for exposed public schema)
ALTER TABLE public.daily_business_summaries ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE ON TABLE public.daily_business_summaries TO authenticated;
GRANT ALL ON TABLE public.daily_business_summaries TO service_role;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'daily_business_summaries'
          AND policyname = 'Authenticated users can read daily business summaries'
    ) THEN
        CREATE POLICY "Authenticated users can read daily business summaries"
            ON public.daily_business_summaries
            FOR SELECT
            TO authenticated
            USING (true);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'daily_business_summaries'
          AND policyname = 'Authenticated users can upsert daily business summaries'
    ) THEN
        CREATE POLICY "Authenticated users can upsert daily business summaries"
            ON public.daily_business_summaries
            FOR INSERT
            TO authenticated
            WITH CHECK (true);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'daily_business_summaries'
          AND policyname = 'Authenticated users can update daily business summaries'
    ) THEN
        CREATE POLICY "Authenticated users can update daily business summaries"
            ON public.daily_business_summaries
            FOR UPDATE
            TO authenticated
            USING (true)
            WITH CHECK (true);
    END IF;
END $$;
