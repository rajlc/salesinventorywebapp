-- Per seller-SKU (Live 1-4 slot) Daraz / Campaign / Mega Campaign prices.
-- product_id matches daraz_avg_prices.product_id (products.product_id).
CREATE TABLE IF NOT EXISTS public.daraz_sku_prices (
    product_id TEXT NOT NULL,
    slot SMALLINT NOT NULL CHECK (slot BETWEEN 1 AND 4),
    seller_sku TEXT,
    market_price NUMERIC DEFAULT NULL,
    campaign_price NUMERIC DEFAULT NULL,
    mega_campaign_price NUMERIC DEFAULT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    PRIMARY KEY (product_id, slot)
);

CREATE INDEX IF NOT EXISTS idx_daraz_sku_prices_sku ON public.daraz_sku_prices (seller_sku);

ALTER TABLE public.daraz_sku_prices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "daraz_sku_prices_authenticated_all" ON public.daraz_sku_prices;
CREATE POLICY "daraz_sku_prices_authenticated_all" ON public.daraz_sku_prices
    FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- Seed: copy existing global prices into every slot that has a SKU (run once).
INSERT INTO public.daraz_sku_prices (product_id, slot, seller_sku, market_price, campaign_price, mega_campaign_price)
SELECT dap.product_id::text, s.slot, s.sku, dap.market_price, dap.campaign_price, dap.mega_campaign_price
FROM public.daraz_avg_prices dap
JOIN public.products p ON (p.id::text = dap.product_id::text OR p.product_id::text = dap.product_id::text)
CROSS JOIN LATERAL (VALUES (1, p.seller_sku1), (2, p.seller_sku2), (3, p.seller_sku3), (4, p.seller_sku4)) AS s(slot, sku)
WHERE s.sku IS NOT NULL AND s.sku <> ''
  AND (dap.market_price IS NOT NULL OR dap.campaign_price IS NOT NULL OR dap.mega_campaign_price IS NOT NULL)
ON CONFLICT (product_id, slot) DO NOTHING;
