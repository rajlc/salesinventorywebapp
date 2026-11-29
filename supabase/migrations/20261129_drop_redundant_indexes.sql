-- =============================================================================
-- Migration: Drop redundant/zero-scan indexes to reduce WAL write amplification
-- and free up storage. These indexes were confirmed at 0 idx_scans in production.
-- Safe to run: uses DROP INDEX IF EXISTS.
-- Date: 2026-11-29
-- =============================================================================

-- -------------------------------------------------------------------------
-- daraz_orders: drop 26 zero-scan / duplicate indexes
-- (table had 45 indexes — keeping ~19 high-use ones)
-- -------------------------------------------------------------------------

-- Duplicate tracking number indexes (keep daraz_orders_pkey, order_number, store_unique)
DROP INDEX IF EXISTS public.idx_daraz_orders_tracking_number;
DROP INDEX IF EXISTS public.idx_daraz_orders_tracking;
DROP INDEX IF EXISTS public.idx_daraz_orders_tracking_number_status;
-- unique_order_tracking is a CONSTRAINT, must use ALTER TABLE to drop it
ALTER TABLE public.daraz_orders DROP CONSTRAINT IF EXISTS unique_order_tracking;

-- Duplicate invoice number indexes (keep daraz_orders_invoice_number_key unique constraint)
DROP INDEX IF EXISTS public.idx_daraz_orders_invoice;
DROP INDEX IF EXISTS public.idx_daraz_orders_invoice_number;
DROP INDEX IF EXISTS public.idx_daraz_orders_invoice_number_lower;
DROP INDEX IF EXISTS public.idx_daraz_orders_invoice_number_status;

-- Duplicate / zero-scan date+status indexes
DROP INDEX IF EXISTS public.idx_daraz_orders_created_at_status;
DROP INDEX IF EXISTS public.idx_daraz_orders_date_status;
DROP INDEX IF EXISTS public.idx_daraz_orders_date_status_created;
DROP INDEX IF EXISTS public.idx_daraz_orders_created_at_for_monitoring;
DROP INDEX IF EXISTS public.idx_daraz_orders_created_at;
DROP INDEX IF EXISTS public.idx_daraz_orders_delivered_at;
DROP INDEX IF EXISTS public.idx_daraz_orders_coalesce_delivered;

-- Zero-scan status indexes (keep idx_daraz_orders_customer_name_status, order_status)
DROP INDEX IF EXISTS public.idx_daraz_orders_status;
DROP INDEX IF EXISTS public.idx_daraz_orders_status_date;
DROP INDEX IF EXISTS public.idx_daraz_orders_status_delivered_at;
DROP INDEX IF EXISTS public.idx_daraz_orders_status_delivered_by_daraz;
DROP INDEX IF EXISTS public.idx_daraz_orders_delivered_only;
DROP INDEX IF EXISTS public.idx_daraz_orders_customer_return_delivered_only;
DROP INDEX IF EXISTS public.idx_daraz_orders_pending;

-- Zero-scan customer name indexes (keep idx_daraz_orders_customer_name_status)
DROP INDEX IF EXISTS public.idx_daraz_orders_customer_name;
DROP INDEX IF EXISTS public.idx_daraz_orders_customer_name_lower;
DROP INDEX IF EXISTS public.idx_daraz_orders_customer;
DROP INDEX IF EXISTS public.idx_daraz_orders_customer_search;

-- Other zero-scan
DROP INDEX IF EXISTS public.idx_daraz_orders_deleted;
DROP INDEX IF EXISTS public.idx_daraz_orders_is_printed;

-- -------------------------------------------------------------------------
-- daraz_order_items: drop 10 zero-scan / duplicate indexes
-- -------------------------------------------------------------------------

DROP INDEX IF EXISTS public.idx_daraz_order_items_seller_account_amount;
DROP INDEX IF EXISTS public.idx_daraz_order_items_product_id_amount;
DROP INDEX IF EXISTS public.idx_daraz_order_items_order_id_amount;
DROP INDEX IF EXISTS public.idx_daraz_order_items_order_id_status;
DROP INDEX IF EXISTS public.idx_daraz_order_items_purchase_cost;
DROP INDEX IF EXISTS public.idx_daraz_items_order;             -- dup of idx_daraz_order_items_order_id
DROP INDEX IF EXISTS public.idx_daraz_order_items_order_id_fkey; -- dup
DROP INDEX IF EXISTS public.idx_daraz_items_seller_account;    -- dup
DROP INDEX IF EXISTS public.idx_daraz_order_items_product_id_status;
DROP INDEX IF EXISTS public.idx_daraz_order_items_seller_account;

-- -------------------------------------------------------------------------
-- Add missing indexes that ARE needed but absent
-- -------------------------------------------------------------------------

-- webhook maps seller_id -> store_id on every incoming event
CREATE INDEX IF NOT EXISTS idx_online_stores_seller_id
  ON public.online_stores (seller_id);

-- delayed-messages cleanup & cron query
CREATE INDEX IF NOT EXISTS idx_delayed_messages_status_scheduled
  ON public.daraz_delayed_messages (status, scheduled_at);

-- -------------------------------------------------------------------------
-- Clean up daraz_delayed_messages bloat (11,687 rows / 10 MB)
-- Delete sent/failed messages older than 30 days
-- -------------------------------------------------------------------------

DELETE FROM public.daraz_delayed_messages
WHERE status IN ('sent', 'failed')
  AND updated_at < now() - interval '30 days';

-- -------------------------------------------------------------------------
-- Note: VACUUM cannot run inside a transaction block (Supabase SQL Editor
-- wraps queries in a transaction). Supabase autovacuum will reclaim space
-- automatically within a few minutes. No manual VACUUM needed.
-- -------------------------------------------------------------------------
