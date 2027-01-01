-- ============================================================================
-- Merge unverified Daraz "Commission Fee" + "Payment Fee" tax invoices into
-- a single "Tax Invoice - Listing Fees" row (matching official Daraz Nepal
-- Tax Invoice PDFs), while preserving 100% of Verified & Locked rows and
-- storing the Commission Fee + Payment Fee breakdown in `fee_breakdown`.
-- Safe to re-run (idempotent).
-- ============================================================================

BEGIN;

-- 1. Store individual Commission Fee & Payment Fee breakdown for modal inspection
ALTER TABLE public.daraz_tax_invoices
    ADD COLUMN IF NOT EXISTS fee_breakdown JSONB;

-- 2. Remove any stray UNVERIFIED duplicate "Tax Invoice - Listing Fee(s)" row
--    when a VERIFIED "Listing Fee(s)" row already exists for the same store + overlapping period
DELETE FROM public.daraz_tax_invoices u
WHERE u.is_verified = FALSE
  AND (u.invoice_number IS NULL OR BTRIM(u.invoice_number) = '')
  AND LOWER(BTRIM(u.description)) IN ('tax invoice - listing fee', 'tax invoice - listing fees')
  AND EXISTS (
      SELECT 1
      FROM public.daraz_tax_invoices v
      WHERE v.id <> u.id
        AND v.is_verified = TRUE
        AND LOWER(BTRIM(v.description)) IN ('tax invoice - listing fee', 'tax invoice - listing fees')
        AND LOWER(BTRIM(v.store_name)) = LOWER(BTRIM(u.store_name))
        AND (
            LOWER(BTRIM(v.date_period)) = LOWER(BTRIM(u.date_period))
            OR (
                v.period_start IS NOT NULL AND v.period_end IS NOT NULL
                AND u.period_start IS NOT NULL AND u.period_end IS NOT NULL
                AND v.period_start <= u.period_end
                AND v.period_end >= u.period_start
            )
        )
  );

-- 3. Normalize casing on existing Listing Fee rows ("Listing Fee" / "Listing fees" -> "Tax Invoice - Listing Fees")
--    Only updates `description` when no conflicting (statement_number, store_name, 'Tax Invoice - Listing Fees') row exists.
UPDATE public.daraz_tax_invoices t
SET description = 'Tax Invoice - Listing Fees'
WHERE LOWER(BTRIM(t.description)) IN ('tax invoice - listing fee', 'tax invoice - listing fees')
  AND t.description <> 'Tax Invoice - Listing Fees'
  AND NOT EXISTS (
      SELECT 1
      FROM public.daraz_tax_invoices other
      WHERE other.id <> t.id
        AND other.statement_number IS NOT DISTINCT FROM t.statement_number
        AND other.store_name = t.store_name
        AND other.description = 'Tax Invoice - Listing Fees'
  );

-- 4. Attach Commission Fee + Payment Fee breakdown (ONLY `fee_breakdown`, never modifying amounts/lock/invoice_no)
--    onto existing VERIFIED "Tax Invoice - Listing Fees" rows when matching unverified Commission/Payment rows exist.
WITH cp_pairs AS (
    SELECT
        LOWER(BTRIM(store_name)) AS store_key,
        LOWER(BTRIM(date_period)) AS period_key,
        MIN(period_start) AS p_start,
        MAX(period_end) AS p_end,
        ROUND(COALESCE(SUM(taxable_amount) FILTER (WHERE description = 'Tax Invoice - Commission Fee'), 0)::numeric, 2) AS comm_taxable,
        ROUND(COALESCE(SUM(vat_amount) FILTER (WHERE description = 'Tax Invoice - Commission Fee'), 0)::numeric, 2) AS comm_vat,
        ROUND(COALESCE(SUM(grand_total) FILTER (WHERE description = 'Tax Invoice - Commission Fee'), 0)::numeric, 2) AS comm_grand,
        ROUND(COALESCE(SUM(taxable_amount) FILTER (WHERE description = 'Tax Invoice - Payment Fee'), 0)::numeric, 2) AS pay_taxable,
        ROUND(COALESCE(SUM(vat_amount) FILTER (WHERE description = 'Tax Invoice - Payment Fee'), 0)::numeric, 2) AS pay_vat,
        ROUND(COALESCE(SUM(grand_total) FILTER (WHERE description = 'Tax Invoice - Payment Fee'), 0)::numeric, 2) AS pay_grand
    FROM public.daraz_tax_invoices
    WHERE is_verified = FALSE
      AND (invoice_number IS NULL OR BTRIM(invoice_number) = '')
      AND description IN ('Tax Invoice - Commission Fee', 'Tax Invoice - Payment Fee')
    GROUP BY LOWER(BTRIM(store_name)), LOWER(BTRIM(date_period))
)
UPDATE public.daraz_tax_invoices v
SET fee_breakdown = jsonb_build_object(
    'commission_fee', jsonb_build_object('taxable', p.comm_taxable, 'vat', p.comm_vat, 'grand', p.comm_grand),
    'payment_fee', jsonb_build_object('taxable', p.pay_taxable, 'vat', p.pay_vat, 'grand', p.pay_grand)
)
FROM cp_pairs p
WHERE v.is_verified = TRUE
  AND v.fee_breakdown IS NULL
  AND LOWER(BTRIM(v.description)) IN ('tax invoice - listing fee', 'tax invoice - listing fees')
  AND LOWER(BTRIM(v.store_name)) = p.store_key
  AND (
      LOWER(BTRIM(v.date_period)) = p.period_key
      OR (
          v.period_start IS NOT NULL AND v.period_end IS NOT NULL
          AND p.p_start IS NOT NULL AND p.p_end IS NOT NULL
          AND v.period_start <= p.p_end
          AND v.period_end >= p.p_start
      )
  );

-- 5. Remove duplicate UNVERIFIED Commission Fee & Payment Fee rows for store+periods
--    that ALREADY have a VERIFIED "Tax Invoice - Listing Fees" row (prevents double-counting).
DELETE FROM public.daraz_tax_invoices cp
WHERE cp.is_verified = FALSE
  AND (cp.invoice_number IS NULL OR BTRIM(cp.invoice_number) = '')
  AND cp.description IN ('Tax Invoice - Commission Fee', 'Tax Invoice - Payment Fee')
  AND EXISTS (
      SELECT 1
      FROM public.daraz_tax_invoices v
      WHERE v.is_verified = TRUE
        AND LOWER(BTRIM(v.description)) IN ('tax invoice - listing fee', 'tax invoice - listing fees')
        AND LOWER(BTRIM(v.store_name)) = LOWER(BTRIM(cp.store_name))
        AND (
            LOWER(BTRIM(v.date_period)) = LOWER(BTRIM(cp.date_period))
            OR (
                v.period_start IS NOT NULL AND v.period_end IS NOT NULL
                AND cp.period_start IS NOT NULL AND cp.period_end IS NOT NULL
                AND v.period_start <= cp.period_end
                AND v.period_end >= cp.period_start
            )
        )
  );

-- 6. Merge all remaining UNVERIFIED Commission Fee + Payment Fee pairs into ONE pending
--    "Tax Invoice - Listing Fees" row with combined Taxable, VAT 13%, Grand Total, and fee_breakdown.
WITH pending_groups AS (
    SELECT
        statement_number,
        store_name,
        date_period,
        MAX(date) AS date,
        MIN(period_start) AS period_start,
        MAX(period_end) AS period_end,
        (ARRAY_AGG(store_id) FILTER (WHERE store_id IS NOT NULL))[1] AS store_id,
        (ARRAY_AGG(company_name) FILTER (WHERE company_name IS NOT NULL))[1] AS company_name,
        (ARRAY_AGG(fiscal_year_id) FILTER (WHERE fiscal_year_id IS NOT NULL))[1] AS fiscal_year_id,
        ROUND(COALESCE(SUM(taxable_amount) FILTER (WHERE description = 'Tax Invoice - Commission Fee'), 0)::numeric, 2) AS comm_taxable,
        ROUND(COALESCE(SUM(vat_amount) FILTER (WHERE description = 'Tax Invoice - Commission Fee'), 0)::numeric, 2) AS comm_vat,
        ROUND(COALESCE(SUM(grand_total) FILTER (WHERE description = 'Tax Invoice - Commission Fee'), 0)::numeric, 2) AS comm_grand,
        ROUND(COALESCE(SUM(taxable_amount) FILTER (WHERE description = 'Tax Invoice - Payment Fee'), 0)::numeric, 2) AS pay_taxable,
        ROUND(COALESCE(SUM(vat_amount) FILTER (WHERE description = 'Tax Invoice - Payment Fee'), 0)::numeric, 2) AS pay_vat,
        ROUND(COALESCE(SUM(grand_total) FILTER (WHERE description = 'Tax Invoice - Payment Fee'), 0)::numeric, 2) AS pay_grand
    FROM public.daraz_tax_invoices
    WHERE is_verified = FALSE
      AND (invoice_number IS NULL OR BTRIM(invoice_number) = '')
      AND description IN ('Tax Invoice - Commission Fee', 'Tax Invoice - Payment Fee')
    GROUP BY statement_number, store_name, date_period
),
computed AS (
    SELECT
        *,
        ROUND((comm_taxable + pay_taxable)::numeric, 2) AS combined_taxable,
        ROUND(((comm_taxable + pay_taxable) * 0.13)::numeric, 2) AS combined_vat,
        ROUND((ROUND((comm_taxable + pay_taxable)::numeric, 2) + ROUND(((comm_taxable + pay_taxable) * 0.13)::numeric, 2))::numeric, 2) AS combined_grand,
        jsonb_build_object(
            'commission_fee', jsonb_build_object('taxable', comm_taxable, 'vat', comm_vat, 'grand', comm_grand),
            'payment_fee', jsonb_build_object('taxable', pay_taxable, 'vat', pay_vat, 'grand', pay_grand)
        ) AS breakdown_json
    FROM pending_groups
    WHERE (comm_taxable + pay_taxable) > 0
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
    fee_breakdown,
    updated_at
)
SELECT
    c.statement_number,
    c.date,
    c.date_period,
    c.period_start,
    c.period_end,
    c.store_id,
    c.store_name,
    COALESCE(c.company_name, 'Bagmati Traders'),
    NULL,
    'Tax Invoice - Listing Fees',
    c.combined_taxable,
    c.combined_vat,
    c.combined_grand,
    FALSE,
    FALSE,
    'auto',
    c.fiscal_year_id,
    c.breakdown_json,
    NOW()
FROM computed c
ON CONFLICT (statement_number, store_name, description)
DO UPDATE SET
    taxable_amount = CASE WHEN public.daraz_tax_invoices.is_verified THEN public.daraz_tax_invoices.taxable_amount ELSE EXCLUDED.taxable_amount END,
    vat_amount     = CASE WHEN public.daraz_tax_invoices.is_verified THEN public.daraz_tax_invoices.vat_amount     ELSE EXCLUDED.vat_amount     END,
    grand_total    = CASE WHEN public.daraz_tax_invoices.is_verified THEN public.daraz_tax_invoices.grand_total    ELSE EXCLUDED.grand_total    END,
    fee_breakdown  = COALESCE(public.daraz_tax_invoices.fee_breakdown, EXCLUDED.fee_breakdown),
    updated_at     = CASE WHEN public.daraz_tax_invoices.is_verified THEN public.daraz_tax_invoices.updated_at     ELSE NOW()                  END;

-- 7. Delete the now-merged UNVERIFIED Commission Fee & Payment Fee rows
DELETE FROM public.daraz_tax_invoices
WHERE is_verified = FALSE
  AND (invoice_number IS NULL OR BTRIM(invoice_number) = '')
  AND description IN ('Tax Invoice - Commission Fee', 'Tax Invoice - Payment Fee');

COMMIT;

NOTIFY pgrst, 'reload schema';
