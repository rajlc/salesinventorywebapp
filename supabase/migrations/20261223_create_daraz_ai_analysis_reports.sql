-- AI Product Analysis: saved analysis reports (one row per run per seller account / "all")
CREATE TABLE IF NOT EXISTS public.daraz_ai_analysis_reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_key TEXT NOT NULL,                 -- store UUID or 'all'
    store_name TEXT NOT NULL,
    run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    run_date DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'Asia/Kathmandu')::date,
    created_by TEXT,
    ai_model TEXT,
    ai_status TEXT NOT NULL DEFAULT 'ok',     -- ok | fallback | failed
    health_score INTEGER,
    metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
    findings JSONB NOT NULL DEFAULT '{}'::jsonb,
    ai_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    comparison JSONB NOT NULL DEFAULT '{}'::jsonb,
    issue_keys JSONB NOT NULL DEFAULT '{}'::jsonb,
    previous_report_id UUID,
    synced BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_daraz_ai_reports_store_run
    ON public.daraz_ai_analysis_reports (store_key, run_at DESC);

ALTER TABLE public.daraz_ai_analysis_reports ENABLE ROW LEVEL SECURITY;
-- Accessed only through the server (service role / admin client). No public policies.
