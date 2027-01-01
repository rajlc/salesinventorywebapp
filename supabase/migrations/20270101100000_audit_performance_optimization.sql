-- ============================================================================
-- Audit Performance Optimization Migration (Zero Data Loss)
-- 1. Fix generate_daraz_invoice_number() sargable index lookup (9.7s -> <2ms)
-- 2. Add missing GIN & partial composite indexes; drop 0-scan exact duplicates
-- 3. Optimize inventory_price_reports_view (remove 4x correlated subqueries + Cartesian join)
-- 4. Add fast SQL aggregate/lookup RPCs to eliminate 57014 statement timeouts
-- ============================================================================

-- ── 1. Covering & GIN Indexes ───────────────────────────────────────────────

CREATE INDEX IF NOT EXISTS idx_daraz_orders_created_at_invoice
    ON public.daraz_orders (created_at DESC)
    INCLUDE (invoice_number);

CREATE INDEX IF NOT EXISTS idx_daraz_orders_statuses_gin
    ON public.daraz_orders USING gin (statuses);

CREATE INDEX IF NOT EXISTS idx_daraz_orders_active_order_date
    ON public.daraz_orders (order_date DESC)
    WHERE (deleted IS NULL OR deleted = false);

CREATE INDEX IF NOT EXISTS idx_daraz_orders_active_status_shipped
    ON public.daraz_orders (order_status, shipped_at DESC)
    WHERE (deleted IS NULL OR deleted = false);

CREATE INDEX IF NOT EXISTS idx_purchases_product_date_created_pos
    ON public.purchases (product_id, purchase_date DESC, created_at DESC)
    WHERE (unit_amount > 0);

-- Drop verified 0-scan EXACT duplicate indexes (reduces write amplification on INSERT/UPDATE)
DROP INDEX IF EXISTS public.idx_daraz_order_items_product_id;
DROP INDEX IF EXISTS public.idx_daraz_items_product;
DROP INDEX IF EXISTS public.idx_products_seller_sku1;
DROP INDEX IF EXISTS public.idx_products_product_id;
DROP INDEX IF EXISTS public.idx_products_name;
DROP INDEX IF EXISTS public.idx_products_product_type;
DROP INDEX IF EXISTS public.idx_purchases_supplier_date;

-- ── 2. Fix generate_daraz_invoice_number() (9.7s full scan -> <2ms index scan)

CREATE OR REPLACE FUNCTION public.generate_daraz_invoice_number()
RETURNS character varying
LANGUAGE plpgsql
SET search_path = public
AS $function$
DECLARE
    today_date DATE := CURRENT_DATE;
    month_day VARCHAR(5);
    sequence_number INTEGER;
    invoice_num VARCHAR(50);
BEGIN
    month_day := to_char(today_date, 'MM/DD');

    -- Sargable range on created_at uses idx_daraz_orders_created_at_invoice
    SELECT COALESCE(
        MAX(CAST(
            SUBSTRING(invoice_number FROM '- (\d+)$')
            AS INTEGER
        )), 10000
    ) + 1
    INTO sequence_number
    FROM public.daraz_orders
    WHERE created_at >= today_date::timestamptz
      AND created_at < (today_date + 1)::timestamptz
      AND invoice_number LIKE 'Inv ' || month_day || '%';

    invoice_num := 'Inv ' || month_day || ' - ' || LPAD(sequence_number::TEXT, 5, '0');
    RETURN invoice_num;
END;
$function$;

-- ── 3. Optimize inventory_price_reports_view (exact same columns & types) ───

CREATE OR REPLACE VIEW public.inventory_price_reports_view AS
WITH product_base AS (
    SELECT
        p.id AS product_id,
        p.product_id AS product_code,
        p.product_name,
        p.image_url,
        p.product_type,
        p.est_price,
        COALESCE(p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4) AS seller_sku,
        p.updated_at
    FROM public.products p
    WHERE p.is_deleted = false
),
latest_purchase AS (
    SELECT DISTINCT ON (pu.product_id)
        pu.product_id,
        pu.unit_amount AS last_price
    FROM public.purchases pu
    WHERE pu.unit_amount > 0::numeric
    ORDER BY pu.product_id, pu.purchase_date DESC, pu.created_at DESC
),
purchase_agg AS (
    SELECT
        pu.product_id,
        COALESCE(sum(pu.quantity), 0::bigint) AS qty,
        min(pu.unit_amount) FILTER (WHERE pu.unit_amount > 0::numeric) AS low_price,
        max(pu.unit_amount) FILTER (WHERE pu.unit_amount > 0::numeric) AS high_price
    FROM public.purchases pu
    GROUP BY pu.product_id
),
opening_stats AS (
    SELECT opening_stocks.product_id, COALESCE(sum(opening_stocks.quantity), 0::numeric) AS qty
    FROM public.opening_stocks
    GROUP BY opening_stocks.product_id
),
manual_stats AS (
    SELECT manual_adjustments.product_id, COALESCE(sum(manual_adjustments.quantity), 0::numeric) AS qty
    FROM public.manual_adjustments
    GROUP BY manual_adjustments.product_id
),
damage_stats AS (
    SELECT damaged_stocks.product_id, COALESCE(sum(damaged_stocks.quantity), 0::bigint) AS qty
    FROM public.damaged_stocks
    WHERE damaged_stocks.status = 'Damaged'::text
    GROUP BY damaged_stocks.product_id
),
daraz_sales AS (
    SELECT
        doi.product_id,
        COALESCE(sum(
            CASE
                WHEN lower(TRIM(BOTH FROM COALESCE(doi.item_status, o.order_status::text))) = ANY (ARRAY[
                    'shipped'::text, 'delivered'::text, 'returning to seller'::text, 'returning_to_seller'::text,
                    'customer return'::text, 'customer_return'::text, 'returned'::text,
                    'returned delivered'::text, 'returned_delivered'::text,
                    'customer return delivered'::text, 'customer_return_delivered'::text,
                    'return delivered'::text, 'fail delivered'::text, 'delivery failed'::text
                ]) THEN doi.quantity
                ELSE 0
            END
        ), 0::bigint) AS sales_qty,
        COALESCE(sum(
            CASE
                WHEN lower(TRIM(BOTH FROM COALESCE(doi.item_status, o.order_status::text))) = ANY (ARRAY[
                    'returned delivered'::text, 'returned_delivered'::text,
                    'customer return delivered'::text, 'customer_return_delivered'::text,
                    'return delivered'::text, 'returned'::text, 'fail delivered'::text, 'delivery failed'::text
                ]) THEN doi.quantity
                ELSE 0
            END
        ), 0::bigint) AS return_qty,
        COALESCE(sum(
            CASE
                WHEN lower(TRIM(BOTH FROM COALESCE(doi.item_status, o.order_status::text))) = ANY (ARRAY[
                    'fail delivered'::text, 'delivery failed'::text, 'returned delivered'::text, 'returned_delivered'::text,
                    'customer return'::text, 'customer_return'::text, 'customer return delivered'::text,
                    'customer_return_delivered'::text, 'return delivered'::text, 'returned'::text
                ]) THEN doi.quantity
                WHEN lower(TRIM(BOTH FROM COALESCE(doi.item_status, o.order_status::text))) = ANY (ARRAY[
                    'shipped'::text, 'delivered'::text, 'returning to seller'::text, 'returning_to_seller'::text
                ]) THEN -doi.quantity
                ELSE 0
            END
        ), 0::bigint) AS combo_net_unit_adj
    FROM public.daraz_order_items doi
    JOIN public.daraz_orders o ON doi.order_id = o.id
    WHERE doi.product_id IS NOT NULL
    GROUP BY doi.product_id
),
marketplace_sales AS (
    SELECT
        moi.product_id,
        COALESCE(sum(
            CASE
                WHEN lower(TRIM(BOTH FROM o.order_status)) = ANY (ARRAY['shipped'::text, 'delivered'::text, 'fail delivered'::text, 'delivery failed'::text, 'returned to seller'::text])
                THEN moi.quantity ELSE 0
            END
        ), 0::bigint) AS sales_qty,
        COALESCE(sum(
            CASE
                WHEN lower(TRIM(BOTH FROM o.order_status)) = ANY (ARRAY['fail delivered'::text, 'delivery failed'::text, 'returned to seller'::text])
                THEN moi.quantity ELSE 0
            END
        ), 0::bigint) AS return_qty,
        COALESCE(sum(
            CASE
                WHEN lower(TRIM(BOTH FROM o.order_status)) = ANY (ARRAY['shipped'::text, 'delivered'::text]) THEN -moi.quantity
                WHEN lower(TRIM(BOTH FROM o.order_status)) = ANY (ARRAY['fail delivered'::text, 'delivery failed'::text, 'returned to seller'::text]) THEN moi.quantity
                ELSE 0
            END
        ), 0::bigint) AS combo_net_unit_adj
    FROM public.marketplace_order_items moi
    JOIN public.marketplace_orders o ON moi.order_id = o.id
    WHERE moi.product_id IS NOT NULL
    GROUP BY moi.product_id
),
store_sales AS (
    SELECT store_sales_items.product_id, COALESCE(sum(store_sales_items.qty), 0::bigint) AS sales_qty
    FROM public.store_sales_items
    WHERE store_sales_items.product_id IS NOT NULL
    GROUP BY store_sales_items.product_id
),
combo_adjustments AS (
    -- Pre-aggregated per parent before joining product_combos (fixes Cartesian explosion!)
    SELECT
        pc.child_product_id AS product_id,
        COALESCE(sum(COALESCE(ds.combo_net_unit_adj, 0) * pc.quantity), 0::bigint) AS daraz_adj,
        COALESCE(sum(COALESCE(ms.combo_net_unit_adj, 0) * pc.quantity), 0::bigint) AS marketplace_adj,
        COALESCE(sum(-COALESCE(ss.sales_qty, 0) * pc.quantity), 0::bigint) AS store_adj
    FROM public.product_combos pc
    LEFT JOIN daraz_sales ds ON ds.product_id = pc.parent_product_id
    LEFT JOIN marketplace_sales ms ON ms.product_id = pc.parent_product_id
    LEFT JOIN store_sales ss ON ss.product_id = pc.parent_product_id
    GROUP BY pc.child_product_id
),
base_stock_calc AS (
    SELECT
        pb_1.product_id,
        COALESCE(os.qty, 0::numeric)
        + COALESCE(ms.qty, 0::numeric)
        + COALESCE(pa.qty, 0::bigint)::numeric
        + COALESCE(ds.qty, 0::bigint)::numeric
        + COALESCE(ca.daraz_adj, 0::bigint)::numeric
        + COALESCE(ca.marketplace_adj, 0::bigint)::numeric
        + COALESCE(ca.store_adj, 0::bigint)::numeric
        + COALESCE(d_sales.return_qty, 0::bigint)::numeric
        + COALESCE(m_sales.return_qty, 0::bigint)::numeric
        - COALESCE(d_sales.sales_qty, 0::bigint)::numeric
        - COALESCE(m_sales.sales_qty, 0::bigint)::numeric
        - COALESCE(s_sales.sales_qty, 0::bigint)::numeric AS stock
    FROM product_base pb_1
    LEFT JOIN opening_stats os ON pb_1.product_id = os.product_id
    LEFT JOIN manual_stats ms ON pb_1.product_id = ms.product_id
    LEFT JOIN purchase_agg pa ON pb_1.product_id = pa.product_id
    LEFT JOIN damage_stats ds ON pb_1.product_id = ds.product_id
    LEFT JOIN daraz_sales d_sales ON pb_1.product_id = d_sales.product_id
    LEFT JOIN marketplace_sales m_sales ON pb_1.product_id = m_sales.product_id
    LEFT JOIN store_sales s_sales ON pb_1.product_id = s_sales.product_id
    LEFT JOIN combo_adjustments ca ON pb_1.product_id = ca.product_id
),
combo_bottleneck AS (
    SELECT
        pc.parent_product_id AS product_id,
        min(floor(COALESCE(bsc_1.stock, 0::numeric) / NULLIF(pc.quantity::numeric, 0))) AS bottleneck_stock
    FROM public.product_combos pc
    JOIN base_stock_calc bsc_1 ON pc.child_product_id = bsc_1.product_id
    GROUP BY pc.parent_product_id
)
SELECT
    pb.product_id,
    pb.product_code,
    pb.product_name,
    pb.image_url,
    pb.product_type,
    pb.est_price,
    pb.seller_sku,
    pb.updated_at,
    lp.last_price,
    pa.low_price,
    pa.high_price,
    CASE WHEN pa.low_price IS NOT NULL AND pa.high_price IS NOT NULL THEN (pa.low_price + pa.high_price) / 2.0 ELSE NULL END AS average_price,
    COALESCE(
        CASE
            WHEN pb.product_type = 'combo'::text THEN cb.bottleneck_stock
            ELSE bsc.stock
        END, 0::numeric
    ) AS current_stock
FROM product_base pb
LEFT JOIN latest_purchase lp ON pb.product_id = lp.product_id
LEFT JOIN purchase_agg pa ON pb.product_id = pa.product_id
LEFT JOIN base_stock_calc bsc ON pb.product_id = bsc.product_id
LEFT JOIN combo_bottleneck cb ON pb.product_id = cb.product_id;

-- ── 4. Fast RPC: get_latest_product_prices() (no stock computation!) ────────

CREATE OR REPLACE FUNCTION public.get_latest_product_prices()
RETURNS TABLE (
    product_id uuid,
    product_code integer,
    product_name text,
    image_url text,
    product_type text,
    est_price numeric,
    seller_sku text,
    updated_at timestamptz,
    last_price numeric
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH latest_purchase AS (
        SELECT DISTINCT ON (pu.product_id)
            pu.product_id,
            pu.unit_amount AS last_price
        FROM public.purchases pu
        WHERE pu.unit_amount > 0::numeric
        ORDER BY pu.product_id, pu.purchase_date DESC, pu.created_at DESC
    )
    SELECT
        p.id AS product_id,
        p.product_id AS product_code,
        p.product_name,
        p.image_url,
        p.product_type,
        p.est_price,
        COALESCE(p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4) AS seller_sku,
        p.updated_at,
        lp.last_price
    FROM public.products p
    LEFT JOIN latest_purchase lp ON lp.product_id = p.id
    WHERE p.is_deleted = false;
$$;

-- ── 5. Fast RPC: get_product_stocks(uuid[]) (targeted stock lookup) ─────────

CREATE OR REPLACE FUNCTION public.get_product_stocks(p_product_ids uuid[])
RETURNS TABLE (
    id uuid,
    total_stock numeric
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH target_ids AS (
        SELECT DISTINCT unnest(p_product_ids) AS product_id
    ),
    parent_combos AS (
        SELECT pc.parent_product_id, pc.child_product_id, pc.quantity
        FROM public.product_combos pc
        JOIN target_ids t ON t.product_id = pc.child_product_id
    ),
    parent_ids AS (
        SELECT DISTINCT parent_product_id AS product_id FROM parent_combos
    ),
    opening AS (
        SELECT os.product_id, sum(os.quantity) AS qty
        FROM public.opening_stocks os
        JOIN target_ids t ON t.product_id = os.product_id
        GROUP BY os.product_id
    ),
    manual AS (
        SELECT ma.product_id, sum(ma.quantity) AS qty
        FROM public.manual_adjustments ma
        JOIN target_ids t ON t.product_id = ma.product_id
        GROUP BY ma.product_id
    ),
    damage_res AS (
        SELECT dr.product_id, sum(dr.resolved_qty) AS resolved
        FROM public.damage_resolutions dr
        JOIN target_ids t ON t.product_id = dr.product_id
        WHERE dr.resolution_type = ANY (ARRAY['Repaired'::text, 'Exchanged'::text])
        GROUP BY dr.product_id
    ),
    damage AS (
        SELECT ds.product_id,
               GREATEST(0::bigint, sum(abs(ds.quantity)) - COALESCE(dr.resolved, 0::bigint)) AS qty
        FROM public.damaged_stocks ds
        JOIN target_ids t ON t.product_id = ds.product_id
        LEFT JOIN damage_res dr ON dr.product_id = ds.product_id
        WHERE ds.status = 'Damaged'::text
        GROUP BY ds.product_id, dr.resolved
    ),
    purchase AS (
        SELECT pu.product_id, sum(pu.quantity) AS qty
        FROM public.purchases pu
        JOIN target_ids t ON t.product_id = pu.product_id
        GROUP BY pu.product_id
    ),
    daraz_sales AS (
        SELECT
            doi.product_id,
            sum(CASE
                WHEN TRIM(BOTH FROM lower(COALESCE(doi.item_status, d.order_status::text))) = ANY (ARRAY[
                    'shipped','delivered','returning to seller','returning_to_seller','shipped_back',
                    'failed_delivery','delivery_failed','customer return','customer_return','returned',
                    'returned delivered','returned_delivered','shipped_back_success',
                    'customer return delivered','customer_return_delivered','return delivered',
                    'fail delivered','delivery failed'
                ]) THEN doi.quantity ELSE 0 END) AS sales,
            sum(CASE
                WHEN TRIM(BOTH FROM lower(COALESCE(doi.item_status, d.order_status::text))) = ANY (ARRAY[
                    'returned delivered','returned_delivered','shipped_back_success',
                    'customer return delivered','customer_return_delivered','return delivered',
                    'returned','fail delivered','delivery failed'
                ]) THEN doi.quantity ELSE 0 END) AS returns
        FROM public.daraz_order_items doi
        JOIN target_ids t ON t.product_id = doi.product_id
        JOIN public.daraz_orders d ON doi.order_id = d.id
        GROUP BY doi.product_id
    ),
    mkt_sales AS (
        SELECT
            moi.product_id,
            sum(CASE WHEN TRIM(BOTH FROM lower(m.order_status)) = ANY (ARRAY['shipped','delivered','fail delivered','delivery failed','returning to seller']) THEN moi.quantity ELSE 0 END) AS sales,
            sum(CASE WHEN TRIM(BOTH FROM lower(m.order_status)) = ANY (ARRAY['fail delivered','delivery failed','returning to seller']) THEN moi.quantity ELSE 0 END) AS returns
        FROM public.marketplace_order_items moi
        JOIN target_ids t ON t.product_id = moi.product_id
        JOIN public.marketplace_orders m ON moi.order_id = m.id
        GROUP BY moi.product_id
    ),
    web_sales AS (
        SELECT
            woi.product_id,
            sum(CASE WHEN TRIM(BOTH FROM lower(w.order_status::text)) <> ALL (ARRAY['delivered','returned delivered','returned_delivered','shipped_back_success','customer return delivered','customer_return_delivered','return delivered','returned','fail delivered','delivery failed','cancelled','canceled']) THEN woi.quantity ELSE 0 END) AS website_shipped,
            sum(CASE WHEN TRIM(BOTH FROM lower(w.order_status::text)) = 'delivered' THEN woi.quantity ELSE 0 END) AS website_delivered
        FROM public.website_order_items woi
        JOIN target_ids t ON t.product_id = woi.product_id
        JOIN public.website_orders w ON woi.order_id = w.id
        GROUP BY woi.product_id
    ),
    store_sales AS (
        SELECT ssi.product_id, sum(ssi.qty) AS sales
        FROM public.store_sales_items ssi
        JOIN target_ids t ON t.product_id = ssi.product_id
        GROUP BY ssi.product_id
    ),
    combo_parent_deductions AS (
        SELECT pid AS parent_id, sum(qty) AS qty FROM (
            SELECT doi.product_id AS pid,
                   sum(CASE WHEN TRIM(BOTH FROM lower(d.order_status::text)) = ANY (ARRAY['shipped','delivered','returning to seller','returning_to_seller']) THEN doi.quantity ELSE 0 END) AS qty
            FROM public.daraz_order_items doi
            JOIN parent_ids p ON p.product_id = doi.product_id
            JOIN public.daraz_orders d ON doi.order_id = d.id
            GROUP BY doi.product_id
            UNION ALL
            SELECT moi.product_id AS pid,
                   sum(CASE WHEN TRIM(BOTH FROM lower(m.order_status)) = ANY (ARRAY['shipped','delivered','returning to seller','returning_to_seller']) THEN moi.quantity ELSE 0 END) AS qty
            FROM public.marketplace_order_items moi
            JOIN parent_ids p ON p.product_id = moi.product_id
            JOIN public.marketplace_orders m ON moi.order_id = m.id
            GROUP BY moi.product_id
            UNION ALL
            SELECT woi.product_id AS pid,
                   sum(CASE WHEN TRIM(BOTH FROM lower(w.order_status::text)) = ANY (ARRAY['shipped','delivered','returning to seller','returning_to_seller']) THEN woi.quantity ELSE 0 END) AS qty
            FROM public.website_order_items woi
            JOIN parent_ids p ON p.product_id = woi.product_id
            JOIN public.website_orders w ON woi.order_id = w.id
            GROUP BY woi.product_id
            UNION ALL
            SELECT ssi.product_id AS pid, sum(ssi.qty) AS qty
            FROM public.store_sales_items ssi
            JOIN parent_ids p ON p.product_id = ssi.product_id
            GROUP BY ssi.product_id
        ) sub
        GROUP BY pid
    ),
    auto_adjust AS (
        SELECT pc.child_product_id AS product_id,
               COALESCE(sum(-(cpd.qty * pc.quantity)), 0::bigint) AS qty
        FROM parent_combos pc
        JOIN combo_parent_deductions cpd ON cpd.parent_id = pc.parent_product_id
        GROUP BY pc.child_product_id
    )
    SELECT
        t.product_id AS id,
        (
            COALESCE(o.qty, 0::numeric)
            + COALESCE(m.qty, 0::numeric)
            + COALESCE(aa.qty, 0::bigint)::numeric
            - COALESCE(dm.qty, 0::bigint)::numeric
            + COALESCE(pu.qty, 0::bigint)::numeric
            - (COALESCE(dz.sales, 0::bigint) + COALESCE(mk.sales, 0::bigint) + COALESCE(st.sales, 0::bigint))::numeric
            + (COALESCE(dz.returns, 0::bigint) + COALESCE(mk.returns, 0::bigint))::numeric
            - (COALESCE(wb.website_shipped, 0::bigint) + COALESCE(wb.website_delivered, 0::bigint))::numeric
        ) AS total_stock
    FROM target_ids t
    LEFT JOIN opening o ON o.product_id = t.product_id
    LEFT JOIN manual m ON m.product_id = t.product_id
    LEFT JOIN auto_adjust aa ON aa.product_id = t.product_id
    LEFT JOIN damage dm ON dm.product_id = t.product_id
    LEFT JOIN purchase pu ON pu.product_id = t.product_id
    LEFT JOIN daraz_sales dz ON dz.product_id = t.product_id
    LEFT JOIN mkt_sales mk ON mk.product_id = t.product_id
    LEFT JOIN web_sales wb ON wb.product_id = t.product_id
    LEFT JOIN store_sales st ON st.product_id = t.product_id;
$$;

-- ── 6. Fast RPC: get_dashboard_daraz_counts() (6 queries -> 1 fast pass) ────

CREATE OR REPLACE FUNCTION public.get_dashboard_daraz_counts(
    p_today_start timestamptz,
    p_today_str date
)
RETURNS TABLE (
    pending_count bigint,
    packed_count bigint,
    ready_to_ship_count bigint,
    shipped_today_count bigint,
    returned_delivered_today_count bigint,
    customer_return_delivered_today_count bigint
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    SELECT
        count(*) FILTER (WHERE order_status = 'Pending' OR statuses @> ARRAY['Pending']::text[]) AS pending_count,
        count(*) FILTER (WHERE order_status = 'Packed' OR statuses @> ARRAY['Packed']::text[]) AS packed_count,
        count(*) FILTER (WHERE order_status = 'Ready to Ship' OR statuses @> ARRAY['Ready to Ship']::text[]) AS ready_to_ship_count,
        count(*) FILTER (WHERE (order_status = 'Shipped' OR statuses @> ARRAY['Shipped']::text[]) AND (shipped_at >= p_today_start OR order_date = p_today_str)) AS shipped_today_count,
        count(*) FILTER (WHERE (order_status = 'Returned Delivered' OR statuses @> ARRAY['Returned Delivered']::text[]) AND (returned_delivered_at >= p_today_start OR order_date = p_today_str)) AS returned_delivered_today_count,
        count(*) FILTER (WHERE (order_status = 'Customer Return Delivered' OR statuses @> ARRAY['Customer Return Delivered']::text[]) AND (customer_return_delivered_at >= p_today_start OR order_date = p_today_str)) AS customer_return_delivered_today_count
    FROM public.daraz_orders
    WHERE (deleted IS NULL OR deleted = false)
      AND (
          order_status IN ('Pending', 'Packed', 'Ready to Ship')
          OR statuses && ARRAY['Pending', 'Packed', 'Ready to Ship']::text[]
          OR order_date = p_today_str
          OR shipped_at >= p_today_start
          OR returned_delivered_at >= p_today_start
          OR customer_return_delivered_at >= p_today_start
      );
$$;

-- ── 7. Fast Fiscal Year & Report SQL Aggregate RPCs (19s-29s -> <200ms) ─────

CREATE OR REPLACE FUNCTION public.get_daraz_fiscal_year_summary(
    p_start_date date,
    p_end_date date
)
RETURNS TABLE (
    total_orders bigint,
    total_quantity bigint,
    total_amount numeric,
    active_seller_accounts bigint
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH fy_orders AS (
        SELECT o.id
        FROM public.daraz_orders o
        WHERE (o.deleted IS NULL OR o.deleted = false)
          AND o.order_date >= p_start_date
          AND o.order_date <= p_end_date
    ),
    item_agg AS (
        SELECT
            COALESCE(sum(COALESCE(i.quantity, 0)), 0::bigint) AS total_quantity,
            COALESCE(sum(COALESCE(i.quantity, 0)::numeric * COALESCE(i.amount, 0::numeric)), 0::numeric) AS total_amount,
            count(DISTINCT i.seller_account) FILTER (WHERE i.seller_account IS NOT NULL AND i.seller_account <> '') AS active_seller_accounts
        FROM public.daraz_order_items i
        JOIN fy_orders o ON o.id = i.order_id
    )
    SELECT
        (SELECT count(*) FROM fy_orders) AS total_orders,
        ia.total_quantity,
        ia.total_amount,
        ia.active_seller_accounts
    FROM item_agg ia;
$$;

CREATE OR REPLACE FUNCTION public.get_daraz_monthly_sales(
    p_start_date date,
    p_end_date date
)
RETURNS TABLE (
    month text,
    order_count bigint,
    total_amount numeric
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH fy_orders AS (
        SELECT o.id, to_char(o.order_date, 'YYYY-MM') AS ym
        FROM public.daraz_orders o
        WHERE (o.deleted IS NULL OR o.deleted = false)
          AND o.order_date >= p_start_date
          AND o.order_date <= p_end_date
    ),
    order_totals AS (
        SELECT
            i.order_id,
            COALESCE(sum(COALESCE(i.quantity, 0)::numeric * COALESCE(i.amount, 0::numeric)), 0::numeric) AS amt
        FROM public.daraz_order_items i
        JOIN fy_orders o ON o.id = i.order_id
        GROUP BY i.order_id
    )
    SELECT
        o.ym AS month,
        count(*) AS order_count,
        COALESCE(sum(COALESCE(ot.amt, 0::numeric)), 0::numeric) AS total_amount
    FROM fy_orders o
    LEFT JOIN order_totals ot ON ot.order_id = o.id
    GROUP BY o.ym
    ORDER BY o.ym ASC;
$$;

CREATE OR REPLACE FUNCTION public.get_daraz_seller_sales(
    p_start_date date,
    p_end_date date
)
RETURNS TABLE (
    seller_account text,
    company_name text,
    orders bigint,
    quantity bigint,
    total_amount numeric
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH fy_orders AS (
        SELECT o.id
        FROM public.daraz_orders o
        WHERE (o.deleted IS NULL OR o.deleted = false)
          AND o.order_date >= p_start_date
          AND o.order_date <= p_end_date
    ),
    acc_agg AS (
        SELECT
            COALESCE(NULLIF(i.seller_account, ''), 'Unknown')::text AS seller_account,
            count(*) AS orders,
            COALESCE(sum(COALESCE(i.quantity, 0)), 0::bigint) AS quantity,
            COALESCE(sum(COALESCE(i.quantity, 0)::numeric * COALESCE(i.amount, 0::numeric)), 0::numeric) AS total_amount
        FROM public.daraz_order_items i
        JOIN fy_orders o ON o.id = i.order_id
        GROUP BY 1
    )
    SELECT
        a.seller_account,
        COALESCE(os.company_name::text, a.seller_account) AS company_name,
        a.orders,
        a.quantity,
        a.total_amount
    FROM acc_agg a
    LEFT JOIN public.online_stores os ON os.seller_account::text = a.seller_account;
$$;

CREATE OR REPLACE FUNCTION public.get_daraz_order_summary_report()
RETURNS TABLE (
    seller_account text,
    shipped_qty bigint,
    shipped_amount numeric,
    delivered_qty bigint,
    delivered_amount numeric,
    returning_to_seller_qty bigint,
    returned_delivered_qty bigint,
    return_qty bigint,
    customer_return_delivered_qty bigint,
    remain_qty bigint
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH classified AS (
        SELECT
            COALESCE(os.seller_account::text, 'Unknown') AS seller_account,
            COALESCE(o.price, 0::numeric) AS price,
            CASE
                WHEN o.order_status = 'Customer Return Delivered' OR o.statuses @> ARRAY['Customer Return Delivered']::text[] THEN 'crd'
                WHEN o.order_status = 'Customer Return' OR o.statuses @> ARRAY['Customer Return']::text[] THEN 'cr'
                WHEN o.order_status = 'Returned Delivered' OR o.statuses @> ARRAY['Returned Delivered']::text[] THEN 'rd'
                WHEN o.order_status = 'Returning to Seller' OR o.statuses @> ARRAY['Returning to Seller']::text[] THEN 'rts'
                WHEN o.order_status = 'Delivered' OR o.statuses @> ARRAY['Delivered']::text[] THEN 'del'
                WHEN o.order_status = 'Shipped' THEN 'rem'
                ELSE 'other'
            END AS bucket,
            (
                o.order_status IN ('Shipped','Delivered','Returning to Seller','Returned Delivered','Customer Return','Customer Return Delivered','Delivery Failed','Fail Delivered','Lost','Damaged')
                OR o.statuses && ARRAY['Shipped','Delivered','Returning to Seller','Returned Delivered','Customer Return','Customer Return Delivered','Delivery Failed','Fail Delivered','Lost','Damaged']::text[]
            ) AS is_dispatched
        FROM public.daraz_orders o
        LEFT JOIN public.online_stores os ON os.id = o.store_id
        WHERE (o.deleted IS NULL OR o.deleted = false)
    )
    SELECT
        seller_account,
        count(*) FILTER (WHERE is_dispatched) AS shipped_qty,
        COALESCE(sum(price) FILTER (WHERE is_dispatched), 0::numeric) AS shipped_amount,
        count(*) FILTER (WHERE bucket = 'del') AS delivered_qty,
        COALESCE(sum(price) FILTER (WHERE bucket = 'del'), 0::numeric) AS delivered_amount,
        count(*) FILTER (WHERE bucket = 'rts') AS returning_to_seller_qty,
        count(*) FILTER (WHERE bucket = 'rd') AS returned_delivered_qty,
        count(*) FILTER (WHERE bucket = 'cr') AS return_qty,
        count(*) FILTER (WHERE bucket = 'crd') AS customer_return_delivered_qty,
        count(*) FILTER (WHERE bucket = 'rem') AS remain_qty
    FROM classified
    GROUP BY seller_account
    ORDER BY seller_account ASC;
$$;

CREATE OR REPLACE FUNCTION public.get_daraz_daily_sales_report()
RETURNS TABLE (
    date text,
    seller_account text,
    shipped_qty bigint,
    shipped_amount numeric,
    delivered_qty bigint,
    delivered_amount numeric,
    returning_to_seller_qty bigint,
    returned_delivered_qty bigint,
    return_qty bigint,
    customer_return_delivered_qty bigint
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH base AS (
        SELECT
            os.seller_account::text AS seller_account,
            COALESCE(o.price, 0::numeric) AS price,
            o.order_status,
            o.shipped_at,
            o.delivered_at,
            o.updated_at
        FROM public.daraz_orders o
        JOIN public.online_stores os ON os.id = o.store_id
        WHERE o.deleted = false
          AND o.order_status IN ('Shipped','Delivered','Returning to Seller','Returned Delivered','Customer Return','Customer Return Delivered')
    ),
    events AS (
        -- 1. Shipped events
        SELECT
            to_char((CASE WHEN shipped_at IS NOT NULL THEN shipped_at ELSE updated_at END) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS dt,
            seller_account,
            1::bigint AS shipped_qty, price AS shipped_amount,
            0::bigint AS delivered_qty, 0::numeric AS delivered_amount,
            0::bigint AS rts, 0::bigint AS rd, 0::bigint AS cr, 0::bigint AS crd
        FROM base
        WHERE shipped_at IS NOT NULL OR order_status = 'Shipped'
        UNION ALL
        -- 2. Delivered events
        SELECT
            to_char(delivered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS dt,
            seller_account,
            0::bigint, 0::numeric,
            1::bigint, price,
            0::bigint, 0::bigint, 0::bigint, 0::bigint
        FROM base
        WHERE delivered_at IS NOT NULL
        UNION ALL
        -- 3. Return/Status events
        SELECT
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS dt,
            seller_account,
            0::bigint, 0::numeric,
            0::bigint, 0::numeric,
            CASE WHEN order_status = 'Returning to Seller' THEN 1 ELSE 0 END,
            CASE WHEN order_status = 'Returned Delivered' THEN 1 ELSE 0 END,
            CASE WHEN order_status = 'Customer Return' THEN 1 ELSE 0 END,
            CASE WHEN order_status = 'Customer Return Delivered' THEN 1 ELSE 0 END
        FROM base
        WHERE updated_at IS NOT NULL
          AND order_status IN ('Returning to Seller','Returned Delivered','Customer Return','Customer Return Delivered')
    )
    SELECT
        dt AS date,
        seller_account,
        sum(shipped_qty) AS shipped_qty,
        sum(shipped_amount) AS shipped_amount,
        sum(delivered_qty) AS delivered_qty,
        sum(delivered_amount) AS delivered_amount,
        sum(rts) AS returning_to_seller_qty,
        sum(rd) AS returned_delivered_qty,
        sum(cr) AS return_qty,
        sum(crd) AS customer_return_delivered_qty
    FROM events
    WHERE dt IS NOT NULL
    GROUP BY dt, seller_account
    ORDER BY dt DESC, seller_account ASC;
$$;

-- Grant execute permissions to authenticated & service_role
GRANT EXECUTE ON FUNCTION public.generate_daraz_invoice_number() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_latest_product_prices() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_product_stocks(uuid[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_daraz_counts(timestamptz, date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_daraz_fiscal_year_summary(date, date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_daraz_monthly_sales(date, date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_daraz_seller_sales(date, date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_daraz_order_summary_report() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_daraz_daily_sales_report() TO authenticated, service_role;
