-- ============================================================================
-- 1. Remove fake unverified auto-estimated "Tax Invoice - Merchant Managed Services Charge"
--    rows whose statement does NOT actually contain Merchant Managed Services Charge
--    in real Daraz finance transactions (preserves 100% of verified/manual/gmail rows
--    and all statements that genuinely charged Merchant Managed Services Charge).
-- 2. Backfill real "Tax Invoice - Sponsored Solutions Top-Up" rows from synced
--    Daraz finance transactions when actually present (amount >= NPR 50) and not
--    already recorded for that store + period.
-- Safe to re-run (idempotent).
-- ============================================================================

BEGIN;

-- 1. Delete fake/estimated unverified Merchant Managed Services Charge rows
--    not backed by real Daraz statement transactions.
WITH real_mms_statements AS (
    SELECT DISTINCT
        LOWER(BTRIM(COALESCE(s.seller_account, ''))) AS store_key,
        LOWER(BTRIM(COALESCE(t.statement, ''))) AS stmt_key
    FROM public.daraz_finance_transactions t
    LEFT JOIN public.online_stores s ON s.id = t.store_id
    WHERE t.fee_name ILIKE '%Merchant Managed%'
      AND COALESCE(t.amount, 0) <> 0
)
DELETE FROM public.daraz_tax_invoices d
WHERE d.is_verified = FALSE
  AND d.source = 'auto'
  AND (d.invoice_number IS NULL OR BTRIM(d.invoice_number) = '')
  AND d.description ILIKE '%Merchant Managed%'
  AND NOT EXISTS (
      SELECT 1
      FROM real_mms_statements m
      WHERE (m.store_key = '' OR m.store_key = LOWER(BTRIM(d.store_name)))
        AND (
            m.stmt_key = LOWER(BTRIM(COALESCE(d.date_period, '')))
            OR m.stmt_key = LOWER(BTRIM(COALESCE(d.statement_number, '')))
        )
  );

-- 2. Backfill real "Tax Invoice - Sponsored Solutions Top-Up" from daraz_finance_transactions
--    when actually present in a statement (net >= NPR 50) and not already recorded/verified.
WITH real_sponsored AS (
    SELECT
        t.store_id,
        COALESCE(s.seller_account, '') AS store_name,
        COALESCE(s.company_name, 'Bagmati Traders') AS company_name,
        BTRIM(t.statement) AS statement_label,
        ROUND(ABS(SUM(t.amount))::numeric, 2) AS net_amount
    FROM public.daraz_finance_transactions t
    JOIN public.online_stores s ON s.id = t.store_id
    WHERE t.fee_name ILIKE '%Sponsored Solutions%'
      AND t.statement IS NOT NULL
      AND BTRIM(t.statement) <> ''
    GROUP BY t.store_id, s.seller_account, s.company_name, BTRIM(t.statement)
    HAVING ABS(SUM(t.amount)) >= 50
),
matched_meta AS (
    SELECT
        rs.store_id,
        rs.store_name,
        COALESCE(sib.company_name, rs.company_name) AS company_name,
        sib.statement_number,
        sib.date,
        COALESCE(sib.date_period, rs.statement_label) AS date_period,
        sib.period_start,
        sib.period_end,
        sib.fiscal_year_id,
        ROUND((rs.net_amount / 1.13)::numeric, 2) AS taxable_amount,
        ROUND((ROUND((rs.net_amount / 1.13)::numeric, 2) * 0.13)::numeric, 2) AS vat_amount,
        ROUND((ROUND((rs.net_amount / 1.13)::numeric, 2) + ROUND((ROUND((rs.net_amount / 1.13)::numeric, 2) * 0.13)::numeric, 2))::numeric, 2) AS grand_total
    FROM real_sponsored rs
    JOIN LATERAL (
        SELECT
            d.statement_number,
            d.date,
            d.date_period,
            d.period_start,
            d.period_end,
            d.company_name,
            d.fiscal_year_id
        FROM public.daraz_tax_invoices d
        WHERE LOWER(BTRIM(d.store_name)) = LOWER(BTRIM(rs.store_name))
          AND (
              LOWER(BTRIM(d.date_period)) = LOWER(BTRIM(rs.statement_label))
              OR LOWER(BTRIM(COALESCE(d.statement_number, ''))) = LOWER(BTRIM(rs.statement_label))
          )
          AND d.statement_number IS NOT NULL
        ORDER BY d.updated_at DESC NULLS LAST
        LIMIT 1
    ) sib ON TRUE
)
INSERT INTO public.daraz_tax_invoices (
    statement_number,
    date,
    date_period,
    period_start,
    period_end,
    store_id,
    store_name,
    company_name,
    invoice_number,
    description,
    taxable_amount,
    vat_amount,
    grand_total,
    is_verified,
    locked,
    source,
    fiscal_year_id,
    updated_at
)
SELECT
    m.statement_number,
    m.date,
    m.date_period,
    m.period_start,
    m.period_end,
    m.store_id,
    m.store_name,
    m.company_name,
    NULL,
    'Tax Invoice - Sponsored Solutions Top-Up',
    m.taxable_amount,
    m.vat_amount,
    m.grand_total,
    FALSE,
    FALSE,
    'auto',
    m.fiscal_year_id,
    NOW()
FROM matched_meta m
WHERE NOT EXISTS (
    SELECT 1
    FROM public.daraz_tax_invoices existing
    WHERE LOWER(BTRIM(existing.store_name)) = LOWER(BTRIM(m.store_name))
      AND existing.description ILIKE '%Sponsored Solutions%'
      AND (
          LOWER(BTRIM(existing.date_period)) = LOWER(BTRIM(m.date_period))
          OR (
              existing.period_start IS NOT NULL AND existing.period_end IS NOT NULL
              AND m.period_start IS NOT NULL AND m.period_end IS NOT NULL
              AND existing.period_start <= m.period_end
              AND existing.period_end >= m.period_start
          )
      )
)
ON CONFLICT (statement_number, store_name, description)
DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';
