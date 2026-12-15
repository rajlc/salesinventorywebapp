-- API keys for the public Marketplace Products API (read-only, per platform).
CREATE TABLE IF NOT EXISTS public.marketplace_api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    platform TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL UNIQUE,          -- public identifier (sent in X-API-Key)
    secret_hash TEXT NOT NULL,             -- sha256 of the secret (secret is shown only once)
    created_by TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_marketplace_api_keys_platform ON public.marketplace_api_keys (platform);
ALTER TABLE public.marketplace_api_keys ENABLE ROW LEVEL SECURITY;
