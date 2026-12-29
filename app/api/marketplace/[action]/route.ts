import { NextRequest, NextResponse, after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope, type ListingScope } from '@/lib/daraz/listing-access'
import { isPlatform } from '@/lib/marketplace/common'
import {
    MarketplaceError,
    getSettings,
    saveSettings,
    listProducts,
    updateProductFields,
    applyWebsiteAutoRuleBulk,
    queueGeneration,
    processQueue,
    analyzeDuplicates,
    decideDuplicate,
    analyzeAll,
    applyFix,
    exportRows,
    type FixType,
} from '@/lib/marketplace/service'
import { listApiKeys, createApiKey, updateApiKeyPerms, revokeApiKey } from '@/lib/marketplace/api-keys'
import {
    createMasterWebhook,
    deleteMasterWebhook,
    listMasterWebhooks,
    testMasterWebhook,
    toggleMasterWebhook,
} from '@/lib/marketplace/master-meta'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

async function run(fn: (scope: ListingScope) => Promise<any>, write = false) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        if (write && !scope.canEdit)
            return NextResponse.json({ success: false, error: 'You have view-only access' }, { status: 403 })
        const data = await fn(scope)
        return NextResponse.json({ success: true, ...data })
    } catch (err: any) {
        if (err instanceof MarketplaceError)
            return NextResponse.json({ success: false, error: err.message }, { status: err.status })
        console.error('[MasterProducts API] error:', err?.message)
        return NextResponse.json({ success: false, error: err?.message || 'Unexpected error' }, { status: 500 })
    }
}

function platformOf(v: any) {
    const p = String(v || 'facebook')
    if (!isPlatform(p)) throw new MarketplaceError('Unknown marketplace')
    return p
}

export async function GET(request: NextRequest, ctx: { params: Promise<{ action: string }> }) {
    const { action } = await ctx.params
    const sp = request.nextUrl.searchParams
    return run(async () => {
        const platform = platformOf(sp.get('platform'))
        switch (action) {
            case 'products':
                return listProducts({
                    platform,
                    search: sp.get('search') || '',
                    status: sp.get('status') || 'all',
                    offset: parseInt(sp.get('offset') || '0'),
                    limit: parseInt(sp.get('limit') || '50'),
                })
            case 'settings':
                return { settings: await getSettings(platform) }
            case 'duplicates':
                return analyzeDuplicates(platform)
            case 'issues':
                return analyzeAll(platform)
            case 'export':
                return exportRows(platform)
            case 'keys':
                return listApiKeys(platform)
            case 'webhooks': {
                const supabase = await createAdminClient()
                return { webhooks: await listMasterWebhooks(supabase) }
            }
            default:
                throw new MarketplaceError('Not found', 404)
        }
    })
}

export async function POST(request: NextRequest, ctx: { params: Promise<{ action: string }> }) {
    const { action } = await ctx.params
    const body = await request.json().catch(() => ({}))
    const writeActions = new Set([
        'settings',
        'update',
        'apply-website-rule',
        'key-create',
        'key-perms',
        'key-revoke',
        'webhook-create',
        'webhook-toggle',
        'webhook-delete',
        'webhook-test',
    ])
    return run(async (scope) => {
        const platform = platformOf(body.platform)
        switch (action) {
            case 'settings':
                return { settings: await saveSettings(platform, body.settings || {}) }
            case 'update':
                return updateProductFields(platform, String(body.productId), body.fields || {}, scope.userId)
            case 'apply-website-rule':
                return applyWebsiteAutoRuleBulk(platform, scope.userId)
            case 'generate': {
                const queued = await queueGeneration(
                    platform,
                    Array.isArray(body.ids) ? body.ids : [],
                    scope.userId,
                    { allPending: !!body.allPending }
                )
                after(async () => {
                    try {
                        await processQueue({ platform, maxBatches: 25, timeBudgetMs: 100_000 })
                    } catch (e: any) {
                        console.error('[MasterProducts after()]', e?.message)
                    }
                })
                return { queuedCount: queued.queuedCount }
            }
            case 'process':
                return processQueue({ platform, maxBatches: 8, timeBudgetMs: 90_000 })
            case 'key-create':
                return createApiKey(platform, String(body.name || ''), scope.userId, {
                    include_purchase_price: Boolean(body.include_purchase_price),
                    include_stock: body.include_stock !== false,
                })
            case 'key-perms':
                return updateApiKeyPerms(platform, String(body.id), {
                    include_purchase_price: body.include_purchase_price,
                    include_stock: body.include_stock,
                })
            case 'key-revoke':
                return revokeApiKey(platform, String(body.id))
            case 'webhook-create': {
                const supabase = await createAdminClient()
                const webhook = await createMasterWebhook(supabase, {
                    name: body.name,
                    url: body.url,
                    events: body.events,
                })
                return { webhook }
            }
            case 'webhook-toggle': {
                const supabase = await createAdminClient()
                const webhooks = await toggleMasterWebhook(supabase, String(body.id), Boolean(body.enabled))
                return { webhooks }
            }
            case 'webhook-delete': {
                const supabase = await createAdminClient()
                const webhooks = await deleteMasterWebhook(supabase, String(body.id))
                return { webhooks }
            }
            case 'webhook-test': {
                const supabase = await createAdminClient()
                const delivery = await testMasterWebhook(supabase, String(body.id))
                return { delivery }
            }
            case 'decide':
                return decideDuplicate(platform, String(body.a), String(body.b), body.decision, scope.userId)
            case 'fix': {
                const res = await applyFix(platform, String(body.productId), body.fix as FixType, scope.userId)
                if (body.fix === 'regenerate') {
                    after(async () => {
                        try {
                            await processQueue({ platform, maxBatches: 5, timeBudgetMs: 60_000 })
                        } catch {
                            /* cron will retry */
                        }
                    })
                }
                return res
            }
            default:
                throw new MarketplaceError('Not found', 404)
        }
    }, writeActions.has(action))
}
