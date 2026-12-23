'use client'

import { useEffect, useState } from 'react'
import { X, Sparkles, Save, UploadCloud, RefreshCw, AlertTriangle, History, Trash2, Eye, Code } from 'lucide-react'
import { timeAgo } from './timeAgo'

interface Props {
    listing: any
    onClose: () => void
    onChanged: () => void
}

const sanitizePreview = (html: string) =>
    (html || '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/\son\w+="[^"]*"/gi, '').replace(/javascript:/gi, '')

export default function ListingEditDrawer({ listing, onClose, onChanged }: Props) {
    // Start from the saved draft when there is one, otherwise from the live Daraz copy
    const initial = {
        title: listing.has_draft && listing.draft_title ? listing.draft_title : (listing.title || ''),
        description: listing.has_draft && listing.draft_title ? (listing.draft_description || '') : (listing.description || ''),
        highlights: listing.has_draft && listing.draft_title ? (listing.draft_highlights || '') : (listing.highlights || '')
    }
    const [title, setTitle] = useState(initial.title)
    const [description, setDescription] = useState(initial.description)
    const [highlights, setHighlights] = useState(initial.highlights)
    const [busy, setBusy] = useState<null | 'ai' | 'save' | 'push' | 'discard'>(null)
    const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)
    const [showPreview, setShowPreview] = useState(true)
    const [history, setHistory] = useState<any[] | null>(null)
    const [dirty, setDirty] = useState(false)
    const [missingSpecs, setMissingSpecs] = useState<Array<{ name: string; label: string; input_type: string; options: string[] }>>([])
    const [specValues, setSpecValues] = useState<Record<string, string>>({})
    const [loadingSpecs, setLoadingSpecs] = useState(false)

    // Load live missing required specifications from Daraz when opening the drawer
    useEffect(() => {
        let cancelled = false
        setLoadingSpecs(true)
        fetch(`/api/daraz/ai-analysis?listing=${encodeURIComponent(listing.id)}`, { cache: 'no-store' })
            .then(r => r.json())
            .then(data => {
                if (cancelled) return
                const specs = Array.isArray(data?.listing?.missing_required_specs) ? data.listing.missing_required_specs : []
                setMissingSpecs(specs)
                const seed: Record<string, string> = {}
                for (const s of specs) seed[s.name] = s.name.toLowerCase() === 'brand' ? 'No Brand' : ''
                setSpecValues(seed)
            })
            .catch(() => { /* non-fatal */ })
            .finally(() => { if (!cancelled) setLoadingSpecs(false) })
        return () => { cancelled = true }
    }, [listing.id])

    // Pick up an AI result generated from the card's "Generate AI" button
    useEffect(() => {
        const key = `daraz-ai-preview:${listing.id}`
        const raw = sessionStorage.getItem(key)
        if (raw) {
            sessionStorage.removeItem(key)
            try {
                const r = JSON.parse(raw)
                if (r?.title) {
                    setTitle(r.title); setDescription(r.description || ''); setHighlights(r.highlights || '')
                    setDirty(true)
                    setMsg({ type: 'ok', text: 'AI content generated. Review, then Save Draft or Push.' })
                }
            } catch { /* ignore */ }
        }
    }, [listing.id])

    const call = async (url: string, body: any, method = 'POST') => {
        const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
        if (!res.success) throw new Error(res.error || 'Request failed')
        return res
    }

    const generate = async () => {
        setBusy('ai'); setMsg(null)
        try {
            const res = await call('/api/daraz/listings/generate', { ids: [listing.id], save: false })
            const r = res.results?.[0]
            if (r) {
                setTitle(r.title); setDescription(r.description || ''); setHighlights(r.highlights || '')
                setDirty(true)
                setMsg({ type: 'ok', text: 'AI content generated. Review, then Save Draft or Push.' })
            }
        } catch (e: any) {
            setMsg({ type: 'err', text: 'AI generation failed: ' + e.message })
        } finally { setBusy(null) }
    }

    const saveDraft = async () => {
        setBusy('save'); setMsg(null)
        try {
            await call('/api/daraz/listings/draft', { action: 'save', id: listing.id, title, description, highlights })
            setMsg({ type: 'ok', text: 'Draft saved.' })
            setDirty(false)
            onChanged()
        } catch (e: any) {
            setMsg({ type: 'err', text: e.message })
        } finally { setBusy(null) }
    }

    const push = async () => {
        if (!title.trim()) { setMsg({ type: 'err', text: 'Title is required' }); return }
        const unfilledSpecs = missingSpecs.filter(s => !(specValues[s.name] || '').trim())
        if (unfilledSpecs.length > 0) {
            setMsg({ type: 'err', text: `Fill required Daraz specification(s) first: ${unfilledSpecs.map(s => s.label).join(', ')}` })
            return
        }
        const filledAttrs: Record<string, string> = {}
        for (const s of missingSpecs) {
            const v = (specValues[s.name] || '').trim()
            if (v) filledAttrs[s.name] = v
        }
        const sharedNote = listing.shared_item ? `\n⚠ This Daraz item is shared with ${(listing.shared_with || []).join(', ')}. The change applies to all SKUs of the item.` : ''
        if (!confirm(`Push to Daraz (${listing.seller_account} / ${listing.seller_sku})?${sharedNote}\nTitle, description, highlights${Object.keys(filledAttrs).length > 0 ? ` and ${Object.keys(filledAttrs).length} required specification(s)` : ''} will be updated. Daraz may re-run QC.`)) return
        setBusy('push'); setMsg(null)
        try {
            await call('/api/daraz/listings/push', {
                id: listing.id,
                title,
                description,
                highlights,
                attributes: Object.keys(filledAttrs).length > 0 ? filledAttrs : undefined,
            })
            setMsg({ type: 'ok', text: 'Pushed to Daraz successfully.' })
            onChanged()
            setTimeout(onClose, 900)
        } catch (e: any) {
            setMsg({ type: 'err', text: e.message })
            onChanged()
        } finally { setBusy(null) }
    }

    const discard = async () => {
        if (!confirm('Discard the saved draft and go back to the live Daraz text?')) return
        setBusy('discard')
        try {
            await call('/api/daraz/listings/draft', { action: 'discard', id: listing.id })
            setTitle(listing.title || ''); setDescription(listing.description || ''); setHighlights(listing.highlights || '')
            setDirty(false)
            onChanged(); onClose()
        } catch (e: any) { setMsg({ type: 'err', text: e.message }) } finally { setBusy(null) }
    }

    const loadHistory = async () => {
        const res = await fetch(`/api/daraz/listings/history?id=${listing.id}`).then(r => r.json())
        setHistory(res.history || [])
    }

    const revert = async (historyId: string) => {
        try {
            await call('/api/daraz/listings/history', { id: listing.id, historyId })
            setMsg({ type: 'ok', text: 'Previous version restored as a draft.' })
            onChanged(); onClose()
        } catch (e: any) { setMsg({ type: 'err', text: e.message }) }
    }

    const close = () => {
        if (dirty && !confirm('You have unsaved changes. Close anyway?')) return
        onClose()
    }

    return (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={close}>
            <div className="w-full max-w-2xl h-full bg-white dark:bg-zinc-900 shadow-2xl flex flex-col" onClick={e => e.stopPropagation()}>
                <div className="flex items-start justify-between p-4 border-b dark:border-zinc-800">
                    <div className="min-w-0">
                        <h2 className="font-bold text-base">Edit Listing Text</h2>
                        <p className="text-xs text-gray-500 mt-0.5">
                            Seller SKU: <span className="font-mono font-semibold">{listing.seller_sku}</span> · Seller Account: <span className="font-semibold">{listing.seller_account}</span>
                        </p>
                        <p className="text-[11px] text-gray-400 mt-0.5">
                            {listing.last_pushed_at ? `Last updated ${timeAgo(listing.last_pushed_at)}` : 'Never updated from here'}
                            {listing.outdated ? ' · Outdated (90d+)' : ''}
                        </p>
                    </div>
                    <button onClick={close} className="p-1 text-gray-500 hover:text-gray-900"><X size={18} /></button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-4">
                    <div className="text-[11px] bg-gray-50 dark:bg-zinc-800 border rounded p-2 text-gray-600">
                        Only <b>title, description and highlights</b> can be changed here. Images, category, price and stock are managed elsewhere.
                    </div>

                    {listing.shared_item && (
                        <div className="flex items-start gap-1.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                            Shared Daraz item: also used by {(listing.shared_with || []).join(', ') || 'other SKUs'}. Pushing changes the text for all of them.
                        </div>
                    )}
                    {listing.conflict && (
                        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
                            The text on Daraz changed after this draft was saved. Pushing will overwrite the newer Daraz text.
                        </div>
                    )}

                    {loadingSpecs && (
                        <div className="text-[11px] text-gray-500 flex items-center gap-1.5">
                            <RefreshCw size={11} className="animate-spin" /> Checking required Daraz specifications...
                        </div>
                    )}

                    {missingSpecs.length > 0 && (
                        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/25 border border-amber-300 dark:border-amber-800 space-y-2">
                            <div className="text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                                <AlertTriangle size={14} className="text-amber-600 shrink-0" />
                                Required Specifications Empty on Daraz ({missingSpecs.length})
                            </div>
                            <p className="text-[11px] text-amber-800 dark:text-amber-300">
                                Daraz requires these fields before accepting an update. Fill them below and click Push to Daraz.
                            </p>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {missingSpecs.map(spec => {
                                    const val = specValues[spec.name] || ''
                                    const hasOptions = Array.isArray(spec.options) && spec.options.length > 0
                                    const isStrictSelect = hasOptions && /select/i.test(spec.input_type || '') && !/enum/i.test(spec.input_type || '')
                                    return (
                                        <div key={spec.name} className="space-y-1">
                                            <label className="block text-[11px] font-semibold text-gray-800 dark:text-zinc-200">
                                                {spec.label} <span className="text-red-600">*</span>
                                            </label>
                                            {isStrictSelect ? (
                                                <select
                                                    value={val}
                                                    onChange={e => { setSpecValues(p => ({ ...p, [spec.name]: e.target.value })); setDirty(true) }}
                                                    className="w-full h-9 px-2 rounded border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 text-xs"
                                                >
                                                    <option value="">-- Select {spec.label} --</option>
                                                    {spec.options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                                </select>
                                            ) : hasOptions ? (
                                                <>
                                                    <input
                                                        list={`drawer-spec-opts-${spec.name}`}
                                                        value={val}
                                                        onChange={e => { setSpecValues(p => ({ ...p, [spec.name]: e.target.value })); setDirty(true) }}
                                                        placeholder={`Select or enter ${spec.label}...`}
                                                        className="w-full h-9 px-2 rounded border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 text-xs"
                                                    />
                                                    <datalist id={`drawer-spec-opts-${spec.name}`}>
                                                        {spec.options.map(opt => <option key={opt} value={opt} />)}
                                                    </datalist>
                                                </>
                                            ) : (
                                                <input
                                                    type={spec.input_type === 'numeric' ? 'number' : 'text'}
                                                    value={val}
                                                    onChange={e => { setSpecValues(p => ({ ...p, [spec.name]: e.target.value })); setDirty(true) }}
                                                    placeholder={`Enter ${spec.label}...`}
                                                    className="w-full h-9 px-2 rounded border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 text-xs"
                                                />
                                            )}
                                        </div>
                                    )
                                })}
                            </div>
                        </div>
                    )}

                    <div>
                        <div className="flex justify-between text-xs font-semibold mb-1">
                            <label>Product Title</label>
                            <span className={title.length > 255 ? 'text-red-600' : 'text-gray-400'}>{title.length}/255</span>
                        </div>
                        <input value={title} onChange={e => { setTitle(e.target.value); setDirty(true) }} className="w-full border rounded-md px-3 py-2 text-sm dark:bg-zinc-800 dark:border-zinc-700" />
                    </div>

                    <div>
                        <label className="text-xs font-semibold block mb-1">Highlights <span className="font-normal text-gray-400">(one bullet per line)</span></label>
                        <textarea value={highlights} onChange={e => { setHighlights(e.target.value); setDirty(true) }} rows={6} className="w-full border rounded-md px-3 py-2 text-sm font-mono dark:bg-zinc-800 dark:border-zinc-700" />
                    </div>

                    <div>
                        <div className="flex justify-between items-center mb-1">
                            <label className="text-xs font-semibold">Description (HTML)</label>
                            <button onClick={() => setShowPreview(v => !v)} className="text-xs text-gray-500 hover:text-orange-500 flex items-center gap-1">
                                {showPreview ? <><Code size={12} /> Hide preview</> : <><Eye size={12} /> Show preview</>}
                            </button>
                        </div>
                        <textarea value={description} onChange={e => { setDescription(e.target.value); setDirty(true) }} rows={10} className="w-full border rounded-md px-3 py-2 text-xs font-mono dark:bg-zinc-800 dark:border-zinc-700" />
                        {showPreview && (
                            <div className="mt-2 border rounded-md p-3 text-sm prose prose-sm max-w-none dark:prose-invert max-h-72 overflow-y-auto" dangerouslySetInnerHTML={{ __html: sanitizePreview(description) }} />
                        )}
                    </div>

                    {msg && (
                        <div className={`text-xs rounded p-2 border ${msg.type === 'ok' ? 'bg-green-50 text-green-700 border-green-200' : 'bg-red-50 text-red-700 border-red-200'}`}>{msg.text}</div>
                    )}

                    <div>
                        <button onClick={() => { history ? setHistory(null) : loadHistory() }} className="text-xs text-gray-600 hover:text-orange-500 flex items-center gap-1">
                            <History size={12} /> {history ? 'Hide history' : 'Show change history'}
                        </button>
                        {history && (
                            <div className="mt-2 border rounded divide-y text-xs max-h-56 overflow-y-auto">
                                {history.length === 0 && <div className="p-2 text-gray-400">No history yet.</div>}
                                {history.map(h => (
                                    <div key={h.id} className="p-2 flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <div className="font-semibold capitalize">{h.action} <span className="font-normal text-gray-400">· {h.source} · {timeAgo(h.created_at)}</span></div>
                                            <div className="text-gray-500 truncate">{h.after?.title}</div>
                                        </div>
                                        {h.action === 'push' && h.before?.title && (
                                            <button onClick={() => revert(h.id)} className="shrink-0 text-orange-600 hover:underline">Restore previous</button>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </div>

                <div className="p-3 border-t dark:border-zinc-800 flex flex-wrap items-center gap-2 justify-between">
                    <div className="flex items-center gap-2">
                        <button disabled={!!busy} onClick={generate} className="px-3 py-2 rounded-md text-xs font-semibold bg-purple-600 hover:bg-purple-700 text-white flex items-center gap-1.5 disabled:opacity-50">
                            {busy === 'ai' ? <RefreshCw size={13} className="animate-spin" /> : <Sparkles size={13} />} Generate AI
                        </button>
                        {listing.has_draft && (
                            <button disabled={!!busy} onClick={discard} className="px-3 py-2 rounded-md text-xs font-semibold border text-red-600 hover:bg-red-50 flex items-center gap-1.5 disabled:opacity-50">
                                <Trash2 size={13} /> Discard Draft
                            </button>
                        )}
                    </div>
                    <div className="flex items-center gap-2">
                        <button disabled={!!busy} onClick={saveDraft} className="px-3 py-2 rounded-md text-xs font-semibold border bg-white hover:bg-gray-50 flex items-center gap-1.5 disabled:opacity-50">
                            {busy === 'save' ? <RefreshCw size={13} className="animate-spin" /> : <Save size={13} />} Save Draft
                        </button>
                        <button disabled={!!busy} onClick={push} className="px-3 py-2 rounded-md text-xs font-semibold bg-orange-500 hover:bg-orange-600 text-white flex items-center gap-1.5 disabled:opacity-50">
                            {busy === 'push' ? <RefreshCw size={13} className="animate-spin" /> : <UploadCloud size={13} />} Push to Daraz
                        </button>
                    </div>
                </div>
            </div>
        </div>
    )
}
