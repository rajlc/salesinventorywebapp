'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import {
    Search, RefreshCw, Edit3, FileText, Info, Sparkles, UploadCloud, AlertTriangle, Link2, Copy, X, CheckCircle2, XCircle
} from 'lucide-react'
import { Card } from '@/components/ui-shim'
import ListingEditDrawer from './ListingEditDrawer'
import { timeAgo } from './timeAgo'
import { usePermissions } from '@/lib/permissions/PermissionContext'

const SCORE_STYLE: Record<string, { label: string; cls: string; dot: string }> = {
    excellent: { label: 'Excellent', cls: 'bg-green-50 text-green-700 border border-green-200', dot: 'bg-green-500' },
    to_be_improved: { label: 'To be Improved', cls: 'bg-amber-50 text-amber-700 border border-amber-200', dot: 'bg-amber-500' },
    incomplete: { label: 'Incomplete', cls: 'bg-red-50 text-red-600 border border-red-200', dot: 'bg-red-500' }
}

const PAGE_SIZE = 50

interface Props {
    onPushToAnotherAccount: (product: any) => void
}

type BulkResult = { id: string; label: string; ok: boolean; message: string }

export default function DarazProductsTab({ onPushToAnotherAccount }: Props) {
    const { userRole, hasPermission } = usePermissions()
    const isSingleStoreLocked = userRole !== 'admin' && hasPermission('Daraz Listing') && !hasPermission('Daraz Listing', 'All')

    const [tab, setTab] = useState('all')
    const [listings, setListings] = useState<any[]>([])
    const [unmatched, setUnmatched] = useState<any[]>([])
    const [counts, setCounts] = useState<Record<string, number>>({})
    const [total, setTotal] = useState(0)
    const [page, setPage] = useState(1)
    const [loading, setLoading] = useState(true)
    const [syncing, setSyncing] = useState(false)
    const [syncMessage, setSyncMessage] = useState<string | null>(null)

    const [searchInput, setSearchInput] = useState('')
    const [search, setSearch] = useState('')
    const [storeFilter, setStoreFilter] = useState('')
    const [scoreFilter, setScoreFilter] = useState('all')
    const [sort, setSort] = useState('default')
    const [stores, setStores] = useState<any[]>([])

    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [editId, setEditId] = useState<string | null>(null)

    // bulk
    const [bulkBusy, setBulkBusy] = useState<null | 'generate' | 'push'>(null)
    const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 })
    const [bulkResults, setBulkResults] = useState<BulkResult[] | null>(null)
    const cancelRef = useRef(false)

    // stores
    useEffect(() => {
        fetch('/api/daraz/stores').then(r => r.json()).then(json => {
            if (json.success && json.data) {
                setStores(json.data)
                if (isSingleStoreLocked && json.data.length === 1) setStoreFilter(json.data[0].id)
            }
        }).catch(() => { })
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const fetchData = useCallback(async () => {
        setLoading(true)
        try {
            const offset = (page - 1) * PAGE_SIZE
            const common = new URLSearchParams({ store_id: storeFilter, search, offset: String(offset), limit: String(PAGE_SIZE) })
            if (tab === 'unmatched') {
                const [res, resCounts] = await Promise.all([
                    fetch(`/api/daraz/listings/unmatched?${common}`).then(r => r.json()),
                    fetch(`/api/daraz/listings?${new URLSearchParams({ store_id: storeFilter, search, score: scoreFilter, limit: '1', counts: '1' })}`).then(r => r.json())
                ])
                if (res.success) { setUnmatched(res.unmatched); setTotal(res.total) }
                if (resCounts.success && resCounts.counts) setCounts(resCounts.counts)
            } else {
                const params = new URLSearchParams({ tab, store_id: storeFilter, search, score: scoreFilter, sort, offset: String(offset), limit: String(PAGE_SIZE), counts: '1' })
                const res = await fetch(`/api/daraz/listings?${params}`).then(r => r.json())
                if (res.success) {
                    setListings(res.listings)
                    setTotal(res.total)
                    if (res.counts) setCounts(res.counts)
                }
            }
        } catch (err) {
            console.error('Failed to load Daraz listings:', err)
        } finally {
            setLoading(false)
        }
    }, [tab, storeFilter, search, scoreFilter, sort, page])

    useEffect(() => { fetchData() }, [fetchData])
    useEffect(() => { setPage(1); setSelected(new Set()) }, [tab, storeFilter, search, scoreFilter, sort])

    // ── sync ──
    const handleSync = async () => {
        setSyncing(true)
        setSyncMessage(null)
        try {
            const res = await fetch('/api/daraz/products/sync', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ storeId: storeFilter || undefined })
            }).then(r => r.json())
            setSyncMessage(res.message || res.error || 'Sync finished')
            fetchData()
        } catch (err: any) {
            setSyncMessage('Failed to sync products: ' + err.message)
        } finally {
            setSyncing(false)
        }
    }

    // ── selection ──
    const toggleOne = (id: string, checked: boolean) => {
        setSelected(prev => { const n = new Set(prev); checked ? n.add(id) : n.delete(id); return n })
    }
    const toggleAll = (checked: boolean) => setSelected(checked ? new Set(listings.map(l => l.id)) : new Set())
    const selectedListings = listings.filter(l => selected.has(l.id))
    const labelOf = (l: any) => `${l.seller_account || ''} | ${l.seller_sku}`

    // ── bulk generate ──
    const bulkGenerate = async () => {
        if (selectedListings.length === 0) return
        cancelRef.current = false
        setBulkBusy('generate')
        setBulkResults(null)
        const groups = new Map<string, any[]>()
        selectedListings.forEach(l => groups.set(l.product_id, [...(groups.get(l.product_id) || []), l]))
        setBulkProgress({ done: 0, total: selectedListings.length })
        const results: BulkResult[] = []
        let done = 0
        for (const [, group] of groups) {
            if (cancelRef.current) break
            try {
                const res = await fetch('/api/daraz/listings/generate', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ids: group.map(g => g.id), save: true })
                }).then(r => r.json())
                if (!res.success) throw new Error(res.error || 'AI generation failed')
                group.forEach(g => results.push({ id: g.id, label: labelOf(g), ok: true, message: 'Draft saved' }))
            } catch (e: any) {
                group.forEach(g => results.push({ id: g.id, label: labelOf(g), ok: false, message: e.message }))
            }
            done += group.length
            setBulkProgress({ done, total: selectedListings.length })
        }
        setBulkResults(results)
        setBulkBusy(null)
        fetchData()
    }

    // ── bulk push ──
    const bulkPush = async () => {
        const withDraft = selectedListings.filter(l => l.has_draft)
        const skipped = selectedListings.length - withDraft.length
        if (withDraft.length === 0) {
            alert('None of the selected listings has a saved draft. Use Generate AI or Edit first.')
            return
        }
        const shared = withDraft.filter(l => l.shared_item).length
        const msg = `Push ${withDraft.length} draft(s) to Daraz?` +
            (skipped ? `\n${skipped} selected listing(s) without a draft will be skipped.` : '') +
            (shared ? `\n⚠ ${shared} listing(s) share a Daraz item with other SKUs; the change applies to the whole item.` : '')
        if (!confirm(msg)) return

        cancelRef.current = false
        setBulkBusy('push')
        setBulkResults(null)
        setBulkProgress({ done: 0, total: withDraft.length })
        const results: BulkResult[] = []
        let done = 0
        for (const l of withDraft) {
            if (cancelRef.current) break
            try {
                const res = await fetch('/api/daraz/listings/push', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: l.id })
                }).then(r => r.json())
                if (!res.success) throw new Error(res.error || 'Push failed')
                results.push({ id: l.id, label: labelOf(l), ok: true, message: 'Pushed' })
            } catch (e: any) {
                results.push({ id: l.id, label: labelOf(l), ok: false, message: e.message })
            }
            done++
            setBulkProgress({ done, total: withDraft.length })
            await new Promise(r => setTimeout(r, 500))
        }
        setBulkResults(results)
        setBulkBusy(null)
        setSelected(new Set())
        fetchData()
    }

    // single-card quick actions
    const [cardBusy, setCardBusy] = useState<Record<string, string>>({})
    const quickGenerate = async (l: any) => {
        setCardBusy(p => ({ ...p, [l.id]: 'generate' }))
        try {
            const res = await fetch('/api/daraz/listings/generate', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: [l.id], save: false })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error)
            setEditId(l.id)
            // open drawer; it will request its own generation preview via sessionStorage handoff
            sessionStorage.setItem(`daraz-ai-preview:${l.id}`, JSON.stringify(res.results?.[0] || null))
        } catch (e: any) {
            alert('AI generation failed: ' + e.message)
        } finally {
            setCardBusy(p => { const n = { ...p }; delete n[l.id]; return n })
        }
    }
    const quickPush = async (l: any) => {
        if (!l.has_draft) { setEditId(l.id); return }
        if (!confirm(`Push saved draft for ${l.seller_sku} (${l.seller_account}) to Daraz?` + (l.shared_item ? `\n⚠ Shared Daraz item with: ${(l.shared_with || []).join(', ')}` : ''))) return
        setCardBusy(p => ({ ...p, [l.id]: 'push' }))
        try {
            const res = await fetch('/api/daraz/listings/push', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: l.id })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error)
            fetchData()
        } catch (e: any) {
            alert('Push failed: ' + e.message)
        } finally {
            setCardBusy(p => { const n = { ...p }; delete n[l.id]; return n })
        }
    }

    const copyToAccount = (l: any) => {
        onPushToAnotherAccount({
            item_id: l.daraz_item_id || l.product_id,
            productId: l.product_id,
            name: l.draft_title || l.title,
            images: l.images || [],
            attributes: { name: l.title, description: l.draft_description || l.description, short_description: l.draft_highlights || l.highlights },
            skus: [{ SellerSku: l.seller_sku, price: l.price || 0, special_price: l.special_price || undefined, quantity: 0, inventoryProductId: l.product_id }],
            sellerAccount: l.seller_account,
            storeId: l.store_id
        })
    }

    const tabs = [
        { label: 'All', value: 'all' },
        { label: 'Active', value: 'active' },
        { label: 'Inactive', value: 'inactive' },
        { label: 'Daraz Draft', value: 'daraz_draft' },
        { label: 'Pending QC', value: 'pending_qc' },
        { label: 'Deleted', value: 'deleted' },
        { label: 'Draft Saved', value: 'draft_saved' },
        { label: 'Outdated 90d+', value: 'outdated' },
        { label: 'Shared Item', value: 'shared' },
        { label: 'Unmatched', value: 'unmatched' }
    ]

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
    const editListing = listings.find(l => l.id === editId) || null

    return (
        <div className="space-y-4">
            {/* Tabs */}
            <div className="flex border-b dark:border-zinc-800 overflow-x-auto gap-4 scrollbar-none bg-white dark:bg-zinc-900 p-2 rounded-t-lg shadow-sm">
                {tabs.map(t => (
                    <button
                        key={t.value}
                        onClick={() => setTab(t.value)}
                        className={`pb-2 px-3 text-sm font-semibold transition-all border-b-2 whitespace-nowrap ${tab === t.value ? 'border-orange-500 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-900 dark:hover:text-zinc-100'}`}
                    >
                        {t.label}
                        <span className="ml-1.5 px-1.5 py-0.5 rounded-full text-xs bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-gray-400">
                            {counts[t.value] ?? 0}
                        </span>
                    </button>
                ))}
            </div>

            {/* Filter bar */}
            <Card className="p-4 bg-white dark:bg-zinc-900 border dark:border-zinc-800 flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-3">
                    <div className="relative min-w-[260px] flex-1 max-w-xl">
                        <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-gray-400"><Search size={16} /></span>
                        <input
                            type="text"
                            placeholder="Search product name or Seller SKU (comma / new line for many: Sku1, Sku2, Sku3)"
                            value={searchInput}
                            onChange={e => setSearchInput(e.target.value)}
                            onKeyDown={e => e.key === 'Enter' && setSearch(searchInput)}
                            onBlur={() => setSearch(searchInput)}
                            className="w-full pl-9 pr-4 py-2 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 focus:outline-none focus:ring-1 focus:ring-orange-500"
                        />
                    </div>

                    <select
                        value={storeFilter}
                        onChange={e => setStoreFilter(e.target.value)}
                        disabled={isSingleStoreLocked && stores.length === 1}
                        className="py-2 px-3 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 disabled:opacity-75"
                    >
                        {!(isSingleStoreLocked && stores.length === 1) && (
                            <option value="">{isSingleStoreLocked ? 'All Permitted Accounts' : 'All Seller Accounts'}</option>
                        )}
                        {stores.map(s => <option key={s.id} value={s.id}>{s.seller_account}</option>)}
                    </select>

                    <select value={scoreFilter} onChange={e => setScoreFilter(e.target.value)} className="py-2 px-3 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 font-medium">
                        <option value="all">All Content Scores</option>
                        <option value="excellent">● Excellent</option>
                        <option value="to_be_improved">● To be Improved</option>
                        <option value="incomplete">● Incomplete</option>
                    </select>

                    <select value={sort} onChange={e => setSort(e.target.value)} className="py-2 px-3 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700">
                        <option value="default">Sort: Default</option>
                        <option value="oldest_update">Oldest update first</option>
                        <option value="newest_update">Newest update first</option>
                    </select>

                    <button onClick={fetchData} disabled={loading} className="p-2 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md border dark:border-zinc-700 text-gray-600" title="Refresh List">
                        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                    </button>

                    <button
                        type="button"
                        onClick={handleSync}
                        disabled={syncing}
                        className="py-2 px-3 bg-orange-500 hover:bg-orange-600 text-white rounded-md text-xs font-semibold flex items-center gap-1.5 shadow disabled:opacity-50"
                    >
                        <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} />
                        {syncing ? 'Syncing Daraz...' : storeFilter ? 'Sync This Account from Daraz' : 'Sync Products from Daraz'}
                    </button>
                </div>

                {syncMessage && (
                    <div className="flex items-start justify-between gap-2 text-xs bg-blue-50 border border-blue-200 text-blue-800 rounded-md px-3 py-2">
                        <span>{syncMessage}</span>
                        <button onClick={() => setSyncMessage(null)}><X size={14} /></button>
                    </div>
                )}

                {/* Bulk bar */}
                {selected.size > 0 && tab !== 'unmatched' && (
                    <div className="flex flex-wrap items-center gap-2 bg-orange-50 dark:bg-orange-950/20 px-3 py-2 rounded-lg border border-orange-200">
                        <span className="text-xs font-semibold text-orange-700">{selected.size} Selected</span>
                        <button
                            disabled={!!bulkBusy}
                            onClick={bulkGenerate}
                            className="px-2.5 py-1 rounded bg-purple-600 hover:bg-purple-700 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                        >
                            <Sparkles size={12} /> Bulk Generate AI
                        </button>
                        <button
                            disabled={!!bulkBusy}
                            onClick={bulkPush}
                            className="px-2.5 py-1 rounded bg-orange-500 hover:bg-orange-600 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                        >
                            <UploadCloud size={12} /> Bulk Push
                        </button>
                        <button disabled={!!bulkBusy} onClick={() => setSelected(new Set())} className="px-2 py-1 text-xs text-gray-600 hover:underline">Clear</button>
                        {bulkBusy && (
                            <div className="flex items-center gap-2 text-xs text-gray-700 ml-2">
                                <RefreshCw size={12} className="animate-spin" />
                                {bulkBusy === 'generate' ? 'Generating' : 'Pushing'} {bulkProgress.done}/{bulkProgress.total}
                                <button onClick={() => { cancelRef.current = true }} className="text-red-600 hover:underline">Stop</button>
                            </div>
                        )}
                    </div>
                )}

                {bulkResults && (
                    <div className="border rounded-md p-3 text-xs space-y-1 bg-gray-50 dark:bg-zinc-800/50 max-h-48 overflow-y-auto">
                        <div className="flex justify-between font-semibold">
                            <span>
                                Done: {bulkResults.filter(r => r.ok).length} succeeded, {bulkResults.filter(r => !r.ok).length} failed
                            </span>
                            <button onClick={() => setBulkResults(null)}><X size={14} /></button>
                        </div>
                        {bulkResults.map(r => (
                            <div key={r.id} className={`flex items-start gap-1.5 ${r.ok ? 'text-green-700' : 'text-red-600'}`}>
                                {r.ok ? <CheckCircle2 size={12} className="mt-0.5" /> : <XCircle size={12} className="mt-0.5" />}
                                <span className="font-mono">{r.label}</span> <span>- {r.message}</span>
                            </div>
                        ))}
                    </div>
                )}
            </Card>

            {/* List */}
            <div className="bg-white dark:bg-zinc-900 border dark:border-zinc-800 rounded-lg shadow-sm">
                {tab !== 'unmatched' && (
                    <div className="flex items-center gap-2 px-4 py-2 border-b dark:border-zinc-800 text-xs text-gray-500">
                        <input type="checkbox" checked={listings.length > 0 && selected.size === listings.length} onChange={e => toggleAll(e.target.checked)} />
                        Select all on this page
                    </div>
                )}

                {loading ? (
                    <div className="p-8 text-center text-gray-500 flex justify-center items-center gap-2">
                        <RefreshCw className="animate-spin text-orange-500" size={18} /> Loading listings...
                    </div>
                ) : tab === 'unmatched' ? (
                    unmatched.length === 0 ? (
                        <div className="p-12 text-center text-gray-400 text-sm">No unmatched Daraz SKUs. Everything on Daraz exists in your Inventory List (run a sync to refresh).</div>
                    ) : (
                        <div className="divide-y divide-gray-100 dark:divide-zinc-800">
                            <div className="px-4 py-2 text-xs text-amber-700 bg-amber-50">These Daraz SKUs are not in your Inventory List, so they are not listed here. Add the SKU + seller account to an inventory product and sync again.</div>
                            {unmatched.map(u => (
                                <div key={`${u.store_id}-${u.seller_sku}`} className="p-3 flex gap-3">
                                    <img src={u.image_url || '/placeholder.png'} alt="" className="w-12 h-12 rounded object-cover border" />
                                    <div className="min-w-0 text-sm">
                                        <div className="font-semibold line-clamp-2">{u.title || '(no title)'}</div>
                                        <div className="text-xs text-gray-500 flex flex-wrap gap-x-3">
                                            <span>Seller SKU: <span className="font-mono">{u.seller_sku}</span></span>
                                            <span>Seller Account: <span className="font-semibold">{u.seller_account}</span></span>
                                            <span>Item Id: <span className="font-mono">{u.daraz_item_id}</span></span>
                                            <span>{u.status}</span>
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )
                ) : listings.length === 0 ? (
                    <div className="p-12 text-center text-gray-400 text-sm">
                        No listings found. {counts.all === 0 && 'Click "Sync Products from Daraz" to load your listings.'}
                    </div>
                ) : (
                    <div className="divide-y divide-gray-100 dark:divide-zinc-800">
                        {listings.map(l => {
                            const score = SCORE_STYLE[l.content_score] || SCORE_STYLE.incomplete
                            const busy = cardBusy[l.id]
                            const displayTitle = l.has_draft && l.draft_title ? l.draft_title : l.title
                            return (
                                <div key={l.id} className="p-3 flex gap-3 hover:bg-gray-50/55 dark:hover:bg-zinc-800/40">
                                    <div className="pt-1">
                                        <input type="checkbox" checked={selected.has(l.id)} onChange={e => toggleOne(l.id, e.target.checked)} />
                                    </div>
                                    <img src={l.images?.[0] || '/placeholder.png'} alt="" className="w-14 h-14 rounded object-cover border dark:border-zinc-700 shrink-0" />

                                    <div className="min-w-0 flex-1 space-y-1">
                                        <button onClick={() => setEditId(l.id)} className="font-semibold text-sm text-gray-800 dark:text-gray-100 hover:text-orange-500 text-left line-clamp-2">
                                            {displayTitle || l.product_name}
                                        </button>
                                        {l.has_draft && l.draft_title && l.draft_title !== l.title && (
                                            <div className="text-[11px] text-gray-400 line-clamp-1">Live: {l.title}</div>
                                        )}
                                        {/* Seller SKU + Seller Account under the product name */}
                                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-400">
                                            <span>Seller SKU: <span className="font-mono font-semibold text-gray-800 dark:text-gray-200">{l.seller_sku}</span></span>
                                            <span>Seller Account: <span className="font-semibold text-gray-800 dark:text-gray-200">{l.seller_account}</span></span>
                                            <span className="text-gray-400">Item Id: <span className="font-mono">{l.daraz_item_id || '-'}</span></span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                            <span className={`px-2 py-0.5 rounded-full font-semibold ${/active|live/i.test(l.status || '') ? 'bg-green-100 text-green-700' : 'bg-yellow-100 text-yellow-700'}`}>{l.removed_from_daraz ? 'Removed from Daraz' : (l.status || 'Unknown')}</span>

                                            <span className={`relative group px-2 py-0.5 rounded-full font-semibold flex items-center gap-1 ${score.cls}`}>
                                                <span className={`w-1.5 h-1.5 rounded-full ${score.dot}`} />{score.label}
                                                {l.content_missing?.length > 0 && <Info size={11} className="opacity-70" />}
                                                {l.content_missing?.length > 0 && (
                                                    <span className="absolute bottom-full left-0 mb-1 hidden group-hover:block z-30 w-52 p-2 bg-gray-900 text-white rounded-lg shadow-xl pointer-events-none font-normal">
                                                        <span className="font-bold text-amber-400 block mb-1">To improve score:</span>
                                                        {l.content_missing.map((m: string, i: number) => <span key={i} className="block">• {m}</span>)}
                                                    </span>
                                                )}
                                            </span>

                                            {l.has_draft && (
                                                <span className="px-2 py-0.5 rounded-full font-bold flex items-center gap-1 text-amber-700 bg-amber-50 border border-amber-200">
                                                    <FileText size={11} /> Draft Saved{l.draft_source === 'ai' ? ' (AI)' : l.draft_source === 'connector' ? ' (Connector)' : ''}
                                                </span>
                                            )}
                                            {l.last_pushed_at ? (
                                                <span className="px-2 py-0.5 rounded-full font-semibold text-green-700 bg-green-50 border border-green-200" title={new Date(l.last_pushed_at).toLocaleString()}>
                                                    Updated: {timeAgo(l.last_pushed_at)}
                                                </span>
                                            ) : l.last_updated_at ? (
                                                <span className="px-2 py-0.5 rounded-full text-gray-600 bg-gray-100" title="Last modified on Daraz">Daraz edit: {timeAgo(l.last_updated_at)}</span>
                                            ) : (
                                                <span className="px-2 py-0.5 rounded-full text-gray-500 bg-gray-100">Never updated</span>
                                            )}
                                            {l.outdated && <span className="px-2 py-0.5 rounded-full font-semibold text-orange-700 bg-orange-50 border border-orange-200">Outdated (90d+)</span>}
                                            {l.conflict && <span className="px-2 py-0.5 rounded-full font-semibold text-red-700 bg-red-50 border border-red-200" title="Daraz text changed after this draft was saved">Changed on Daraz</span>}
                                            {l.inventory_changed && <span className="px-2 py-0.5 rounded-full text-blue-700 bg-blue-50 border border-blue-200" title="Inventory SKU/account changed. Sync to refresh.">Inventory changed - sync</span>}
                                            {l.last_push_error && <span className="px-2 py-0.5 rounded-full text-red-700 bg-red-50 border border-red-200 max-w-[260px] truncate" title={l.last_push_error}>Push error: {l.last_push_error}</span>}
                                        </div>
                                        {l.shared_item && (
                                            <div className="flex items-start gap-1 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                                                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                                                Shared Daraz item with {(l.shared_with || []).join(', ') || 'other SKUs'}: title/description/highlights apply to ALL SKUs of this item.
                                            </div>
                                        )}
                                    </div>

                                    <div className="flex flex-col items-end gap-1.5 shrink-0">
                                        <div className="flex items-center gap-1.5">
                                            <button onClick={() => setEditId(l.id)} className={`px-2 py-1 rounded text-xs font-semibold flex items-center gap-1 border ${l.has_draft ? 'bg-amber-100 text-amber-900 border-amber-300' : 'bg-white dark:bg-zinc-800 text-gray-700 dark:text-gray-300 border-gray-200 dark:border-zinc-700 hover:bg-gray-100'}`}>
                                                <Edit3 size={11} /> {l.has_draft ? 'Edit Draft' : 'Edit'}
                                            </button>
                                            <button disabled={!!busy} onClick={() => quickGenerate(l)} className="px-2 py-1 rounded text-xs font-semibold flex items-center gap-1 bg-purple-50 text-purple-700 border border-purple-200 hover:bg-purple-100 disabled:opacity-50">
                                                {busy === 'generate' ? <RefreshCw size={11} className="animate-spin" /> : <Sparkles size={11} />} Generate AI
                                            </button>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            <button disabled={!!busy} onClick={() => quickPush(l)} className="px-2 py-1 rounded text-xs font-semibold flex items-center gap-1 bg-orange-500 hover:bg-orange-600 text-white disabled:opacity-50" title={l.has_draft ? 'Push saved draft to Daraz' : 'Open editor'}>
                                                {busy === 'push' ? <RefreshCw size={11} className="animate-spin" /> : <UploadCloud size={11} />} Push
                                            </button>
                                            <button onClick={() => copyToAccount(l)} className="px-2 py-1 rounded text-xs font-medium bg-gray-100 dark:bg-zinc-800 text-gray-700 hover:bg-gray-200 border dark:border-zinc-700 flex items-center gap-1" title="Copy this listing to another seller account (New Listing)">
                                                <Copy size={11} /> Copy
                                            </button>
                                            {l.daraz_url && (
                                                <a href={l.daraz_url} target="_blank" rel="noreferrer" className="p-1 rounded border text-gray-500 hover:text-orange-500" title="Open on Daraz"><Link2 size={12} /></a>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                )}

                {total > PAGE_SIZE && (
                    <div className="p-3 bg-gray-50 dark:bg-zinc-800/40 border-t dark:border-zinc-800 flex items-center justify-between text-xs font-semibold text-gray-600">
                        <div>Showing {(page - 1) * PAGE_SIZE + 1}-{Math.min(total, page * PAGE_SIZE)} of {total}</div>
                        <div className="flex items-center gap-2">
                            <button disabled={page === 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="px-2.5 py-1 rounded border bg-white hover:bg-gray-100 disabled:opacity-50">Previous</button>
                            <span className="px-2 font-bold">Page {page} of {totalPages}</span>
                            <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)} className="px-2.5 py-1 rounded border bg-white hover:bg-gray-100 disabled:opacity-50">Next</button>
                        </div>
                    </div>
                )}
            </div>

            {editListing && (
                <ListingEditDrawer
                    listing={editListing}
                    onClose={() => setEditId(null)}
                    onChanged={() => fetchData()}
                />
            )}
        </div>
    )
}
