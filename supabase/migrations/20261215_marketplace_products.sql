-- Marketplace Products (Facebook Marketplace first; `platform` makes it reusable for other marketplaces).
-- All access goes through server API routes using the service-role client.

CREATE TABLE IF NOT EXISTS public.marketplace_settings (
    platform TEXT PRIMARY KEY,
    categories JSONB NOT NULL DEFAULT '[]'::jsonb,
    discount_percent NUMERIC NOT NULL DEFAULT 0,
    round_step INTEGER NOT NULL DEFAULT 5,
    ai_instruction TEXT NOT NULL DEFAULT '',
    description_end TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.marketplace_products (
    platform TEXT NOT NULL,
    product_id TEXT NOT NULL,              -- products.id (inventory list row)
    title TEXT,
    description TEXT,
    category TEXT,
    price NUMERIC,
    ai_status TEXT,                        -- NULL | queued | generating | done | failed
    ai_error TEXT,
    ai_attempts INTEGER NOT NULL DEFAULT 0,
    ai_next_at TIMESTAMPTZ,
    ai_done_at TIMESTAMPTZ,
    requested_by TEXT,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (platform, product_id)
);
CREATE INDEX IF NOT EXISTS idx_marketplace_products_queue
    ON public.marketplace_products (platform, ai_status, ai_next_at);

CREATE TABLE IF NOT EXISTS public.marketplace_duplicate_decisions (
    platform TEXT NOT NULL,
    product_a TEXT NOT NULL,               -- kept product
    product_b TEXT NOT NULL,               -- hidden when decision = duplicate
    decision TEXT NOT NULL CHECK (decision IN ('duplicate', 'not_duplicate')),
    decided_by TEXT,
    decided_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (platform, product_a, product_b)
);

ALTER TABLE public.marketplace_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_duplicate_decisions ENABLE ROW LEVEL SECURITY;

INSERT INTO public.marketplace_settings (platform, categories, discount_percent, round_step, ai_instruction, description_end)
VALUES ('facebook', '[]'::jsonb, 0, 5, '', '')
ON CONFLICT (platform) DO NOTHING;
