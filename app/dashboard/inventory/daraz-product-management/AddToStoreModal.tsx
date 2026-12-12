'use client'

import { useMemo, useState } from 'react'
import { X, Store, Sparkles, AlertTriangle, RefreshCw, Check } from 'lucide-react'

interface Props {
    listings: any[]
    stores: Array<{ id: string; seller_account: string }>
    onClose: () => void
    onQueued: (count: number) => void
}

export default function AddToStoreModal({ listings, stores, onClose, onQueued }: Props) {
    const [selectedStoreIds, setSelectedStoreIds] = useState<string[]>([])
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const isBulk = listings.length > 1
    const single = listings[0]

    // Count how many selected items already have all 4 Inventory SKU slots full
    const fullSlotItems = useMemo(
        () => listings.filter(l => l.inventory_slots?.full),
        [listings]
    )

    // For single listing, detect which stores already have this product listed
    const existingAccountsLower = useMemo(() => {
        if (isBulk || !single) return new Set<string>()
        const list: string[] = [
            ...(Array.isArray(single.existing_accounts) ? single.existing_accounts : []),
            single.seller_account
        ].filter(Boolean)
        return new Set(list.map(a => a.toLowerCase().trim()))
    }, [isBulk, single])

    const toggleStore = (id: string) => {
        setSelectedStoreIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
    }

    const handleSubmit = async () => {
        if (selectedStoreIds.length === 0) {
            setError('Please select at least one target seller account.')
            return
        }
        setSubmitting(true)
        setError(null)
        try {
            const res = await fetch('/api/daraz/cross-list', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    listingIds: listings.map(l => l.id),
                    targetStoreIds: selectedStoreIds
                })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error || 'Failed to queue Add to Store generation')
            onQueued(res.count || listings.length)
        } catch (e: any) {
            setError(e?.message || 'Request failed')
        } finally {
            setSubmitting(false)
        }
    }

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
            <div
                className="w-full max-w-xl bg-white dark:bg-zinc-900 rounded-xl shadow-2xl border dark:border-zinc-800 overflow-hidden flex flex-col max-h-[90vh]"
                onClick={e => e.stopPropagation()}
            >
                {/* Header */}
                <div className="flex items-start justify-between p-4 border-b dark:border-zinc-800">
                    <div>
                        <h2 className="font-bold text-base flex items-center gap-2 text-gray-900 dark:text-zinc-100">
                            <Store size={18} className="text-orange-500" />
                            {isBulk ? `Add ${listings.length} Products to Seller Accounts` : 'Add Product to Another Seller Account'}
                        </h2>
                        <p className="text-xs text-gray-500 mt-0.5">
                            Keeps the same images, category, and sales price — generates fresh SEO title, highlights &amp; description per store.
                        </p>
                    </div>
                    <button onClick={onClose} className="p-1 text-gray-400 hover:text-gray-700">
                        <X size={18} />
                    </button>
                </div>

                {/* Body */}
                <div className="p-4 overflow-y-auto space-y-4">
                    {/* Selected product summary */}
                    {!isBulk && single ? (
                        <div className="flex gap-3 p-3 rounded-lg bg-gray-50 dark:bg-zinc-800/60 border dark:border-zinc-700">
                            <img
                                src={single.images?.[0] || '/placeholder.png'}
                                alt=""
                                className="w-12 h-12 rounded object-cover border shrink-0"
                            />
                            <div className="min-w-0 flex-1 text-xs space-y-0.5">
                                <div className="font-semibold text-sm text-gray-900 dark:text-zinc-100 line-clamp-2">
                                    {single.title || single.product_name}
                                </div>
                                <div className="text-gray-500 flex flex-wrap gap-x-3">
                                    <span>Source: <b className="text-gray-700 dark:text-gray-300">{single.seller_account}</b></span>
                                    <span>SKU: <span className="font-mono">{single.seller_sku}</span></span>
                                    {single.special_price ? (
                                        <span>Sales Price: <b>Rs. {single.special_price}</b></span>
                                    ) : single.price ? (
                                        <span>Price: <b>Rs. {single.price}</b></span>
                                    ) : null}
                                </div>
                                <div className="text-[11px] text-gray-500">
                                    Inventory: <b>{single.product_name}</b>
                                    {single.inventory_product_code ? ` (#${single.inventory_product_code})` : ''} ·{' '}
                                    <span className={single.inventory_slots?.full ? 'text-amber-700 font-semibold' : 'text-green-700 font-semibold'}>
                                        {single.inventory_slots?.used ?? 0}/4 SKU slots used
                                    </span>
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="p-3 rounded-lg bg-gray-50 dark:bg-zinc-800/60 border dark:border-zinc-700 text-xs space-y-1.5">
                            <div className="font-semibold text-gray-800 dark:text-zinc-200">
                                {listings.length} products selected for bulk cross-listing
                            </div>
                            <div className="max-h-28 overflow-y-auto space-y-1 pr-1">
                                {listings.map(l => (
                                    <div key={l.id} className="flex items-center justify-between gap-2 text-[11px] text-gray-600 dark:text-gray-400">
                                        <span className="truncate">{l.product_name || l.title} <span className="text-gray-400">({l.seller_account})</span></span>
                                        <span className={`shrink-0 font-mono ${l.inventory_slots?.full ? 'text-amber-600 font-semibold' : 'text-gray-500'}`}>
                                            {l.inventory_slots?.used ?? 0}/4
                                        </span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* 4/4 Inventory Slot Full Warning */}
                    {fullSlotItems.length > 0 && (
                        <div className="flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
                            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-600" />
                            <div>
                                <div className="font-semibold">
                                    {fullSlotItems.length === 1
                                        ? 'All 4 Inventory SKU slots (Seller SKU 1–4) are already full for this product.'
                                        : `${fullSlotItems.length} selected products already have all 4 Inventory SKU slots full.`}
                                </div>
                                <div className="mt-0.5 text-amber-700">
                                    When you Direct Push, a linked <b>Combo</b> product with the same name, image, and underlying component (qty 1) will be automatically created in Inventory List so stock deduction stays accurate.
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Target Stores Picker */}
                    <div>
                        <div className="flex items-center justify-between mb-2">
                            <label className="text-xs font-semibold text-gray-700 dark:text-gray-200">
                                Select Target Seller Account(s)
                            </label>
                            <span className="text-[11px] text-gray-400">Multi-select supported</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {stores.map(store => {
                                const checked = selectedStoreIds.includes(store.id)
                                const alreadyListed = !isBulk && existingAccountsLower.has(store.seller_account.toLowerCase().trim())
                                const isSource = !isBulk && single?.store_id === store.id
                                return (
                                    <button
                                        key={store.id}
                                        type="button"
                                        onClick={() => toggleStore(store.id)}
                                        className={`p-2.5 rounded-lg border text-left transition-all flex items-start gap-2.5 ${
                                            checked
                                                ? 'border-orange-500 bg-orange-50/70 dark:bg-orange-950/30 ring-1 ring-orange-400'
                                                : 'border-gray-200 dark:border-zinc-700 hover:bg-gray-50 dark:hover:bg-zinc-800'
                                        }`}
                                    >
                                        <span
                                            className={`mt-0.5 w-4 h-4 rounded flex items-center justify-center border shrink-0 ${
                                                checked
                                                    ? 'bg-orange-500 border-orange-500 text-white'
                                                    : 'border-gray-300 dark:border-zinc-600 bg-white dark:bg-zinc-800'
                                            }`}
                                        >
                                            {checked && <Check size={11} strokeWidth={3} />}
                                        </span>
                                        <div className="min-w-0 flex-1">
                                            <div className="text-xs font-semibold text-gray-900 dark:text-zinc-100 truncate">
                                                {store.seller_account}
                                            </div>
                                            {isSource ? (
                                                <div className="text-[10px] text-blue-600 font-medium">Source account (adds 2nd SKU)</div>
                                            ) : alreadyListed ? (
                                                <div className="text-[10px] text-amber-600 font-medium">Already linked in Inventory</div>
                                            ) : (
                                                <div className="text-[10px] text-gray-400">New store listing</div>
                                            )}
                                        </div>
                                    </button>
                                )
                            })}
                        </div>
                    </div>

                    {/* Background info */}
                    <div className="text-[11px] bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-300 rounded-lg p-2.5">
                        <b>Runs in background on the server:</b> After clicking Generate, you can safely close this tab or power off your PC. Ready items will appear under the <b>Add to Store Drafts</b> tab where you can review, <b>Save to New Listing</b>, or <b>Direct Push</b> (individually or in bulk).
                    </div>

                    {error && (
                        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md p-2.5">
                            {error}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="p-4 border-t dark:border-zinc-800 flex items-center justify-end gap-2 bg-gray-50/70 dark:bg-zinc-900">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={submitting}
                        className="px-3.5 py-2 rounded-md text-xs font-semibold border bg-white dark:bg-zinc-800 text-gray-700 dark:text-gray-300 hover:bg-gray-100"
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        disabled={submitting || selectedStoreIds.length === 0}
                        onClick={handleSubmit}
                        className="px-4 py-2 rounded-md text-xs font-semibold bg-purple-600 hover:bg-purple-700 text-white flex items-center gap-1.5 shadow disabled:opacity-50"
                    >
                        {submitting ? <RefreshCw size={13} className="animate-spin" /> : <Sparkles size={13} />}
                        {submitting
                            ? 'Queueing AI...'
                            : `Generate AI for ${selectedStoreIds.length || 0} Store${selectedStoreIds.length === 1 ? '' : 's'}`}
                    </button>
                </div>
            </div>
        </div>
    )
}
