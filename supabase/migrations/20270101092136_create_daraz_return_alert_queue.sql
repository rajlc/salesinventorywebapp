-- ============================================================================
-- Queue table for 1-minute batched Telegram Return Order Alerts (ERP Support)
-- Deduplicates by (order_number, order_status) and groups rapid Daraz return
-- bursts (Returned Delivered / Customer Return / Customer Return Delivered)
-- into a single clean Telegram message per 1-minute batch window.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.daraz_return_alert_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_number TEXT NOT NULL,
    order_id TEXT,
    store_id UUID,
    seller_account TEXT NOT NULL,
    order_status TEXT NOT NULL,
    order_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    product_summary TEXT,
    alert_status TEXT NOT NULL DEFAULT 'pending' CHECK (alert_status IN ('pending', 'sending', 'sent', 'failed')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    send_after TIMESTAMPTZ NOT NULL,
    sent_at TIMESTAMPTZ,
    telegram_message_id TEXT,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Deduplicate per (order_number, order_status) so webhook retries or repeated syncs never double-alert
CREATE UNIQUE INDEX IF NOT EXISTS idx_daraz_return_alert_queue_order_status_unique
    ON public.daraz_return_alert_queue (order_number, order_status);

-- Fast lookup for due pending alerts
CREATE INDEX IF NOT EXISTS idx_daraz_return_alert_queue_status_send_after
    ON public.daraz_return_alert_queue (alert_status, send_after);

-- Server-only table (accessed via service_role / createAdminClient) — lock down from anon & client access
ALTER TABLE public.daraz_return_alert_queue ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.daraz_return_alert_queue FROM anon, authenticated;

NOTIFY pgrst, 'reload schema';
