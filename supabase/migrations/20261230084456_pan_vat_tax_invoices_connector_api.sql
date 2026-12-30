-- Migration: PAN/VAT Daraz Tax Invoice Connector API + Duplicate Protection + Audit Log + PDF Storage
-- Non-breaking: preserves all existing columns and behaviour on /dashboard/account/pan-vat-billing/report

-- 1. Extend daraz_tax_invoices with structured period, lock, PDF, Gmail & store reference columns
ALTER TABLE public.daraz_tax_invoices
    ADD COLUMN IF NOT EXISTS store_id UUID REFERENCES public.online_stores(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS period_start DATE,
    ADD COLUMN IF NOT EXISTS period_end DATE,
    ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS verified_by TEXT,
    ADD COLUMN IF NOT EXISTS pdf_url TEXT,
    ADD COLUMN IF NOT EXISTS pdf_filename TEXT,
    ADD COLUMN IF NOT EXISTS gmail_message_id TEXT,
    ADD COLUMN IF NOT EXISTS gmail_account TEXT;

-- 2. Backfill locked, store_id, and period_start / period_end for existing rows
UPDATE public.daraz_tax_invoices
SET locked = TRUE
WHERE is_verified = TRUE AND locked = FALSE;

UPDATE public.daraz_tax_invoices d
SET store_id = s.id
FROM public.online_stores s
WHERE d.store_id IS NULL
  AND LOWER(TRIM(d.store_name)) = LOWER(TRIM(s.seller_account));

UPDATE public.daraz_tax_invoices
SET
    period_start = COALESCE(
        period_start,
        CASE
            WHEN date_period ~ '^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s*-\s*\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$'
            THEN TO_DATE(TRIM(SPLIT_PART(date_period, '-', 1)), 'DD Mon YYYY')
            ELSE date
        END
    ),
    period_end = COALESCE(
        period_end,
        CASE
            WHEN date_period ~ '^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s*-\s*\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$'
            THEN TO_DATE(TRIM(SPLIT_PART(date_period, '-', 2)), 'DD Mon YYYY')
            ELSE date
        END
    )
WHERE period_start IS NULL OR period_end IS NULL;

-- 3. Strict UNIQUE index on invoice_number when not null/blank (duplicate protection across API + UI)
CREATE UNIQUE INDEX IF NOT EXISTS idx_daraz_tax_invoices_invoice_number_unique
    ON public.daraz_tax_invoices (LOWER(TRIM(invoice_number)))
    WHERE invoice_number IS NOT NULL AND TRIM(invoice_number) <> '';

-- 4. Query performance indexes for period overlap, store, and Gmail lookup
CREATE INDEX IF NOT EXISTS idx_daraz_tax_invoices_store_id
    ON public.daraz_tax_invoices (store_id);

CREATE INDEX IF NOT EXISTS idx_daraz_tax_invoices_period
    ON public.daraz_tax_invoices (period_start, period_end);

CREATE INDEX IF NOT EXISTS idx_daraz_tax_invoices_gmail_msg
    ON public.daraz_tax_invoices (gmail_message_id)
    WHERE gmail_message_id IS NOT NULL;

-- 5. Audit log table for every verify / manual_add / update / unlock action
CREATE TABLE IF NOT EXISTS public.daraz_tax_invoice_audit_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id UUID NOT NULL REFERENCES public.daraz_tax_invoices(id) ON DELETE CASCADE,
    action TEXT NOT NULL,           -- 'verify' | 'manual_add' | 'update' | 'unlock'
    actor_id TEXT,
    actor_name TEXT,
    source TEXT NOT NULL DEFAULT 'connector', -- 'connector' | 'ui'
    reason TEXT,
    old_values JSONB,
    new_values JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_daraz_tax_invoice_audit_invoice
    ON public.daraz_tax_invoice_audit_log (invoice_id, created_at DESC);

ALTER TABLE public.daraz_tax_invoice_audit_log ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT ON public.daraz_tax_invoice_audit_log TO authenticated;
GRANT ALL ON public.daraz_tax_invoice_audit_log TO service_role;

DROP POLICY IF EXISTS daraz_tax_invoice_audit_read ON public.daraz_tax_invoice_audit_log;
CREATE POLICY daraz_tax_invoice_audit_read
    ON public.daraz_tax_invoice_audit_log
    FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS daraz_tax_invoice_audit_insert ON public.daraz_tax_invoice_audit_log;
CREATE POLICY daraz_tax_invoice_audit_insert
    ON public.daraz_tax_invoice_audit_log
    FOR INSERT
    TO authenticated
    WITH CHECK (true);

-- 6. Dedicated Storage bucket for Daraz Tax Invoice PDFs / images (max 10 MB)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'daraz-tax-invoices',
    'daraz-tax-invoices',
    TRUE,
    10485760,
    ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
SET
    public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "daraz_tax_invoices_storage_public_read" ON storage.objects;
CREATE POLICY "daraz_tax_invoices_storage_public_read"
    ON storage.objects
    FOR SELECT
    TO public
    USING (bucket_id = 'daraz-tax-invoices');

DROP POLICY IF EXISTS "daraz_tax_invoices_storage_auth_write" ON storage.objects;
CREATE POLICY "daraz_tax_invoices_storage_auth_write"
    ON storage.objects
    FOR INSERT
    TO authenticated
    WITH CHECK (bucket_id = 'daraz-tax-invoices');

DROP POLICY IF EXISTS "daraz_tax_invoices_storage_auth_update" ON storage.objects;
CREATE POLICY "daraz_tax_invoices_storage_auth_update"
    ON storage.objects
    FOR UPDATE
    TO authenticated
    USING (bucket_id = 'daraz-tax-invoices')
    WITH CHECK (bucket_id = 'daraz-tax-invoices');
