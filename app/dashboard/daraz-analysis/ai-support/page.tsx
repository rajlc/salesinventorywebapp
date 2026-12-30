'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
    AlertTriangle,
    ArrowLeft,
    AtSign,
    Bot,
    CheckCircle2,
    ChevronDown,
    ChevronUp,
    ExternalLink,
    Loader2,
    MessageSquareText,
    Package,
    PackageX,
    RefreshCw,
    Send,
    Settings,
    SkipForward,
    Sparkles,
    Trash2,
    TrendingUp,
    User,
    X,
    XCircle,
} from 'lucide-react'
import type {
    PendingSupportAction,
    ProductSnapshot,
    SupportChatMessage,
    SupportProductHit,
} from '@/lib/daraz/ai-support-service'
import type { LossOrderAlertRecord } from '@/lib/daraz/loss-order-monitor-service'

interface CommandDef {
    command: string
    label: string
    description: string
    example: string
}

interface TelegramStatus {
    enabled: boolean
    connected: boolean
    bot_username: string
    allowed_chat_ids: string[]
    webhook_url: string
    connected_at?: string | null
    supports_inline_queries?: boolean
    masked_token: string
}

function renderInlineMd(line: string): React.ReactNode {
    // Split on **bold** and `code`
    const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
    return parts.map((p, idx) => {
        if (p.startsWith('**') && p.endsWith('**')) {
            return (
                <strong key={idx} className="font-bold">
                    {p.slice(2, -2)}
                </strong>
            )
        }
        if (p.startsWith('`') && p.endsWith('`')) {
            return (
                <code
                    key={idx}
                    className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[11px] font-mono text-indigo-700 dark:text-indigo-300"
                >
                    {p.slice(1, -1)}
                </code>
            )
        }
        return <React.Fragment key={idx}>{p}</React.Fragment>
    })
}

function RichText({ text }: { text: string }) {
    const lines = String(text || '').split('\n')
    return (
        <div className="space-y-1 text-[13px] leading-relaxed">
            {lines.map((line, i) =>
                line.trim() === '' ? (
                    <div key={i} className="h-1" />
                ) : (
                    <div key={i}>{renderInlineMd(line)}</div>
                )
            )}
        </div>
    )
}

function ActionConfirmCard({
    action,
    busy,
    onConfirm,
    onCancel,
}: {
    action: PendingSupportAction
    busy: boolean
    onConfirm: (opts: {
        actionId: string
        updateErpCost: boolean
        selectedStoreIds: string[]
        overrides: Record<string, { price?: number; stock?: number }>
    }) => void
    onCancel: (actionId: string) => void
}) {
    const [selectedIds, setSelectedIds] = useState<Set<string>>(
        () => new Set(action.targets.map((t) => t.store_id))
    )
    const [valueEdits, setValueEdits] = useState<Record<string, string>>(() => {
        const init: Record<string, string> = {}
        for (const t of action.targets) {
            const key = `${t.store_id}|${t.seller_sku.toLowerCase()}`
            init[key] =
                action.type === 'price_update'
                    ? String(t.new_price ?? '')
                    : String(t.new_stock ?? 0)
        }
        return init
    })

    const isDone = action.status !== 'pending'
    const isPrice = action.type === 'price_update'
    const isStockOut = action.type === 'stock_out'

    const buildOverrides = () => {
        const ov: Record<string, { price?: number; stock?: number }> = {}
        for (const t of action.targets) {
            const key = `${t.store_id}|${t.seller_sku.toLowerCase()}`
            const n = Number(valueEdits[key])
            if (Number.isFinite(n)) {
                ov[key] = isPrice ? { price: n } : { stock: n }
            }
        }
        return ov
    }

    return (
        <div
            className={`mt-3 rounded-2xl border overflow-hidden shadow-sm ${
                action.status === 'applied'
                    ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-950/15'
                    : action.status === 'cancelled'
                        ? 'border-slate-200 dark:border-zinc-700 bg-slate-50/70 dark:bg-zinc-800/40 opacity-75'
                        : isStockOut
                            ? 'border-rose-200 dark:border-rose-900 bg-rose-50/40 dark:bg-rose-950/20'
                            : 'border-amber-200 dark:border-amber-900 bg-amber-50/40 dark:bg-amber-950/20'
            }`}
        >
            <div className="px-4 py-2.5 border-b border-black/5 dark:border-white/5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                    {isStockOut ? (
                        <PackageX size={15} className="text-rose-600 shrink-0" />
                    ) : isPrice ? (
                        <TrendingUp size={15} className="text-amber-600 shrink-0" />
                    ) : (
                        <Package size={15} className="text-indigo-600 shrink-0" />
                    )}
                    <span className="text-xs font-bold text-slate-900 dark:text-zinc-100 truncate">
                        {isStockOut
                            ? 'Confirm Stock Out on Daraz'
                            : isPrice
                                ? 'Confirm Daraz Price Update'
                                : 'Confirm Daraz Restock'}
                    </span>
                    {action.locked_single_sku && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-200">
                            Loss Order SKU Only
                        </span>
                    )}
                </div>
                <span
                    className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${
                        action.status === 'applied'
                            ? 'bg-emerald-100 text-emerald-700'
                            : action.status === 'cancelled'
                                ? 'bg-slate-200 text-slate-600'
                                : action.status === 'failed'
                                    ? 'bg-rose-100 text-rose-700'
                                    : 'bg-amber-100 text-amber-800'
                    }`}
                >
                    {action.status}
                </span>
            </div>

            <div className="p-3.5 space-y-2.5">
                <div className="flex items-center gap-2.5">
                    {action.image_url && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                            src={action.image_url}
                            alt=""
                            className="w-10 h-10 rounded-lg object-cover border border-slate-200 bg-white shrink-0"
                        />
                    )}
                    <div className="min-w-0">
                        <div className="text-xs font-bold text-slate-900 dark:text-zinc-100 line-clamp-1">
                            {action.product_name}
                        </div>
                        {isPrice && action.new_cost ? (
                            <div className="text-[11px] text-slate-600 dark:text-zinc-400">
                                Cost: Rs. {action.current_cost ?? 0} →{' '}
                                <strong className="text-indigo-700 dark:text-indigo-300">Rs. {action.new_cost}</strong> ·
                                New Breakeven: <strong>Rs. {action.new_breakeven ?? '-'}</strong> · 20% Price:{' '}
                                <strong>Rs. {action.new_regular_20 ?? '-'}</strong>
                            </div>
                        ) : null}
                    </div>
                </div>

                <div className="space-y-1.5">
                    {action.targets.map((t) => {
                        const key = `${t.store_id}|${t.seller_sku.toLowerCase()}`
                        const checked = selectedIds.has(t.store_id)
                        return (
                            <div
                                key={key}
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 text-xs"
                            >
                                <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                                    {!isDone && (
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            onChange={() =>
                                                setSelectedIds((prev) => {
                                                    const next = new Set(prev)
                                                    next.has(t.store_id) ? next.delete(t.store_id) : next.add(t.store_id)
                                                    return next
                                                })
                                            }
                                            className="w-3.5 h-3.5 rounded text-indigo-600"
                                        />
                                    )}
                                    <div className="min-w-0">
                                        <div className="font-bold text-slate-800 dark:text-zinc-100 flex items-center gap-1.5">
                                            <span>{t.store_name}</span>
                                            {t.daraz_url && (
                                                <a
                                                    href={t.daraz_url}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    className="text-indigo-600 hover:text-indigo-800"
                                                    title="Open on Daraz"
                                                >
                                                    <ExternalLink size={11} />
                                                </a>
                                            )}
                                        </div>
                                        <div className="text-[10px] font-mono text-slate-400">
                                            {t.seller_sku}
                                            {!isPrice && t.current_price != null && (
                                                <span className="ml-1.5 font-sans font-semibold text-slate-500">
                                                    · Live Rs. {t.current_price}
                                                </span>
                                            )}
                                            {isStockOut && (t.reserved_order_qty || 0) > 0 && (
                                                <span className="ml-1.5 font-sans font-bold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded">
                                                    {t.reserved_order_qty} Pending/Packed → Sellable = 0
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </label>

                                <div className="flex items-center gap-2 tabular-nums">
                                    <span className="text-slate-500">
                                        {isPrice
                                            ? `Rs. ${t.current_price ?? '-'}`
                                            : `Stock: ${t.current_stock ?? '-'}`}
                                    </span>
                                    <span className="text-slate-400">→</span>
                                    {isDone ? (
                                        <span className="font-bold text-slate-900 dark:text-zinc-100">
                                            {isPrice ? `Rs. ${valueEdits[key]}` : `Qty ${valueEdits[key]}`}
                                        </span>
                                    ) : (
                                        <input
                                            type="number"
                                            min={0}
                                            value={valueEdits[key] ?? ''}
                                            onChange={(e) =>
                                                setValueEdits((p) => ({ ...p, [key]: e.target.value }))
                                            }
                                            className="w-20 h-7 px-2 text-right font-bold rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                                        />
                                    )}
                                    {isPrice && t.new_profit_rs != null && (
                                        <span
                                            className={`text-[10px] font-bold ${
                                                t.new_profit_rs >= 0 ? 'text-emerald-600' : 'text-rose-600'
                                            }`}
                                        >
                                            ({t.new_profit_rs >= 0 ? '+' : ''}Rs.{t.new_profit_rs})
                                        </span>
                                    )}
                                </div>
                            </div>
                        )
                    })}
                </div>

                {!isDone && (
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => onCancel(action.id)}
                            className="h-8 px-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 text-xs font-semibold hover:bg-slate-50 disabled:opacity-40"
                        >
                            Cancel
                        </button>
                        {isPrice && action.new_cost && action.new_cost > 0 ? (
                            <>
                                <button
                                    type="button"
                                    disabled={busy || selectedIds.size === 0}
                                    onClick={() =>
                                        onConfirm({
                                            actionId: action.id,
                                            updateErpCost: false,
                                            selectedStoreIds: Array.from(selectedIds),
                                            overrides: buildOverrides(),
                                        })
                                    }
                                    className="h-8 px-3 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-sm"
                                >
                                    {busy ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                                    Update Daraz Price Only
                                </button>
                                <button
                                    type="button"
                                    disabled={busy || selectedIds.size === 0}
                                    onClick={() =>
                                        onConfirm({
                                            actionId: action.id,
                                            updateErpCost: true,
                                            selectedStoreIds: Array.from(selectedIds),
                                            overrides: buildOverrides(),
                                        })
                                    }
                                    className="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-sm"
                                >
                                    {busy ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                                    Update ERP Cost + Daraz Price
                                </button>
                            </>
                        ) : (
                            <button
                                type="button"
                                disabled={busy || selectedIds.size === 0}
                                onClick={() =>
                                    onConfirm({
                                        actionId: action.id,
                                        updateErpCost: false,
                                        selectedStoreIds: Array.from(selectedIds),
                                        overrides: buildOverrides(),
                                    })
                                }
                                className={`h-8 px-4 rounded-lg text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-sm ${
                                    isStockOut ? 'bg-rose-600 hover:bg-rose-700' : 'bg-orange-500 hover:bg-orange-600'
                                }`}
                            >
                                {busy ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                                {isStockOut ? 'Confirm Stock Out & Verify' : 'Confirm & Push to Daraz'}
                            </button>
                        )}
                    </div>
                )}
            </div>
        </div>
    )
}

function ProductSnapshotCard({
    snap,
    onQuickAction,
}: {
    snap: ProductSnapshot
    onQuickAction: (cmdText: string, productId: string) => void
}) {
    const [costInput, setCostInput] = useState('')

    return (
        <div className="mt-3 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-sm">
            <div className="p-3.5 flex items-start gap-3 border-b border-slate-100 dark:border-zinc-800">
                {snap.image_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                        src={snap.image_url}
                        alt=""
                        className="w-14 h-14 rounded-xl object-cover border border-slate-200 bg-white shrink-0"
                    />
                ) : (
                    <div className="w-14 h-14 rounded-xl bg-slate-100 dark:bg-zinc-800 flex items-center justify-center text-slate-400 shrink-0">
                        <Package size={20} />
                    </div>
                )}
                <div className="min-w-0 flex-1">
                    <div className="font-bold text-sm text-slate-900 dark:text-zinc-100 line-clamp-2">
                        {snap.product_name}
                    </div>
                    {snap.category_path && (
                        <div className="text-[11px] text-slate-500 truncate mt-0.5">{snap.category_path}</div>
                    )}
                    <div className="flex flex-wrap gap-1.5 mt-2 text-[11px] tabular-nums">
                        <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 font-semibold text-slate-700 dark:text-zinc-200">
                            Cost: Rs. {snap.purchasing_price}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/50 font-semibold text-indigo-700 dark:text-indigo-300">
                            Comm: {snap.commission_percent}%
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/40 font-semibold text-amber-800 dark:text-amber-300">
                            BE: Rs. {snap.breakeven_price}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-blue-50 dark:bg-blue-950/40 font-semibold text-blue-700 dark:text-blue-300">
                            Regular 20%: Rs. {snap.regular_20_price}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 font-semibold text-emerald-700 dark:text-emerald-300">
                            ERP Stock: {snap.ledger_stock ?? '—'}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-purple-50 dark:bg-purple-950/40 font-semibold text-purple-700 dark:text-purple-300">
                            Sold 30d/60d: {snap.sold_30d}/{snap.sold_60d}
                        </span>
                    </div>
                </div>
            </div>

            {/* Per-store live rows with Daraz link */}
            {snap.slots.length > 0 && (
                <div className="divide-y divide-slate-100 dark:divide-zinc-800">
                    {snap.slots.map((s) => (
                        <div key={`${s.slot}-${s.seller_sku}`} className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="min-w-0">
                                <span className="font-bold text-slate-800 dark:text-zinc-200">{s.store_name}</span>
                                <span className="ml-2 font-mono text-[11px] text-slate-500">{s.seller_sku}</span>
                            </div>
                            <div className="flex items-center gap-2.5 tabular-nums">
                                <span className="font-bold text-slate-900 dark:text-white">
                                    {s.live_price ? `Rs. ${s.live_price.toLocaleString()}` : 'No live price'}
                                </span>
                                {s.profit_rs !== null && (
                                    <span
                                        className={`font-bold text-[11px] ${
                                            s.profit_rs >= 0 ? 'text-emerald-600' : 'text-rose-600'
                                        }`}
                                    >
                                        {s.profit_rs >= 0 ? '+' : ''}Rs.{s.profit_rs} ({s.profit_pct}%)
                                    </span>
                                )}
                                <span
                                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                        s.live_stock === 0
                                            ? 'bg-rose-100 text-rose-700'
                                            : s.live_stock != null && s.live_stock < 15
                                                ? 'bg-amber-100 text-amber-800'
                                                : 'bg-emerald-100 text-emerald-700'
                                    }`}
                                >
                                    Stock: {s.live_stock ?? '—'}
                                </span>
                                {s.daraz_url && (
                                    <a
                                        href={s.daraz_url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold text-[11px]"
                                    >
                                        Daraz <ExternalLink size={10} />
                                    </a>
                                )}
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {/* One-click quick action bar */}
            <div className="px-3.5 py-2.5 bg-slate-50/70 dark:bg-zinc-800/40 border-t border-slate-100 dark:border-zinc-800 flex flex-wrap items-center gap-2">
                <button
                    type="button"
                    onClick={() => onQuickAction(`/stockout ${snap.product_name}`, snap.product_id)}
                    className="h-7 px-2.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-semibold inline-flex items-center gap-1"
                >
                    <PackageX size={11} /> Stock Out (0)
                </button>
                <button
                    type="button"
                    onClick={() => onQuickAction(`/restock ${snap.product_name} 50`, snap.product_id)}
                    className="h-7 px-2.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-[11px] font-semibold inline-flex items-center gap-1"
                >
                    <Package size={11} /> Restock 50
                </button>
                <div className="inline-flex items-center gap-1 ml-auto">
                    <input
                        type="number"
                        placeholder="New cost Rs."
                        value={costInput}
                        onChange={(e) => setCostInput(e.target.value)}
                        className="w-28 h-7 px-2 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px]"
                    />
                    <button
                        type="button"
                        onClick={() =>
                            onQuickAction(
                                `/priceincrease ${snap.product_name}${costInput ? ` ${costInput}` : ''}`,
                                snap.product_id
                            )
                        }
                        className="h-7 px-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                    >
                        <TrendingUp size={11} /> Calc &amp; Push Price
                    </button>
                </div>
            </div>
        </div>
    )
}

export default function AiSupportPage() {
    const [messages, setMessages] = useState<SupportChatMessage[]>([])
    const [commands, setCommands] = useState<CommandDef[]>([])
    const [telegram, setTelegram] = useState<TelegramStatus | null>(null)
    const [loading, setLoading] = useState(true)
    const [sending, setSending] = useState(false)
    const [confirmBusyId, setConfirmBusyId] = useState<string | null>(null)

    const [input, setInput] = useState('')
    const [selectedProduct, setSelectedProduct] = useState<SupportProductHit | null>(null)

    // Autocomplete states (/ commands & @ live product picker)
    const [slashMatches, setSlashMatches] = useState<CommandDef[]>([])
    const [atQuery, setAtQuery] = useState<string | null>(null)
    const [atProducts, setAtProducts] = useState<SupportProductHit[]>([])
    const [atLoading, setAtLoading] = useState(false)

    // Sales Entry Loss Order Alerts state (Pending / Packed / Ready to Ship with profit < 0)
    const [lossAlerts, setLossAlerts] = useState<LossOrderAlertRecord[]>([])
    const [lossLastChecked, setLossLastChecked] = useState<string | null>(null)
    const [lossOpen, setLossOpen] = useState(false)
    const [lossChecking, setLossChecking] = useState(false)
    const [lossBusyOrderId, setLossBusyOrderId] = useState<string | null>(null)
    const [lossBannerMsg, setLossBannerMsg] = useState<string | null>(null)

    // Telegram setup modal
    const [tgOpen, setTgOpen] = useState(false)
    const [tgToken, setTgToken] = useState('')
    const [tgChatIds, setTgChatIds] = useState('')
    const [tgEnabled, setTgEnabled] = useState(true)
    const [tgSaving, setTgSaving] = useState(false)
    const [tgTesting, setTgTesting] = useState(false)
    const [tgMsg, setTgMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

    const bottomRef = useRef<HTMLDivElement>(null)
    const inputRef = useRef<HTMLInputElement>(null)
    const atTimerRef = useRef<any>(null)

    const loadInitial = useCallback(async () => {
        setLoading(true)
        try {
            const res = await fetch('/api/daraz/ai-support', { cache: 'no-store' })
            const json = await res.json()
            if (res.ok && json.success) {
                setMessages(json.data.messages || [])
                setCommands(json.data.commands || [])
                setTelegram(json.data.telegram || null)
                setTgChatIds((json.data.telegram?.allowed_chat_ids || []).join(', '))
                setTgEnabled(json.data.telegram?.enabled !== false)
                if (json.data.loss_alerts) {
                    setLossAlerts(json.data.loss_alerts.alerts || [])
                    setLossLastChecked(json.data.loss_alerts.last_checked_at || null)
                }
            }
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        loadInitial()
    }, [loadInitial])

    useEffect(() => {
        bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
    }, [messages.length, sending])

    // Watch input for "/" command menu or "@..." live product search
    const handleInputChange = (val: string) => {
        setInput(val)

        // 1. Slash command autocomplete at start of message
        if (val.startsWith('/') && !val.includes(' ')) {
            const q = val.toLowerCase()
            setSlashMatches(commands.filter((c) => c.command.startsWith(q) || c.label.toLowerCase().includes(q.slice(1))))
        } else {
            setSlashMatches([])
        }

        // 2. Live "@" product autocomplete anywhere in message ("@p" -> "@pa")
        const atMatch = val.match(/(?:^|\s)@([^\s@]{0,40})$/)
        if (atMatch) {
            const q = atMatch[1]
            setAtQuery(q)
            clearTimeout(atTimerRef.current)
            atTimerRef.current = setTimeout(async () => {
                setAtLoading(true)
                try {
                    const res = await fetch(`/api/daraz/ai-support?q=${encodeURIComponent(q)}`, { cache: 'no-store' })
                    const json = await res.json()
                    if (json.success) setAtProducts(json.products || [])
                } finally {
                    setAtLoading(false)
                }
            }, 160)
        } else {
            setAtQuery(null)
            setAtProducts([])
        }
    }

    const pickSlashCommand = (cmd: CommandDef) => {
        setInput(`${cmd.command} `)
        setSlashMatches([])
        inputRef.current?.focus()
    }

    const pickAtProduct = (hit: SupportProductHit) => {
        setSelectedProduct(hit)
        setInput((prev) => prev.replace(/(?:^|\s)@[^\s@]*$/, (m) => (m.startsWith(' ') ? ' ' : '') + hit.product_name + ' '))
        setAtQuery(null)
        setAtProducts([])
        inputRef.current?.focus()
    }

    const sendMessage = async (overrideText?: string, overrideProductId?: string | null) => {
        const text = (overrideText ?? input).trim()
        if (!text || sending) return
        const prodId = overrideProductId !== undefined ? overrideProductId : selectedProduct?.product_id || null

        setSending(true)
        setSlashMatches([])
        setAtQuery(null)
        setAtProducts([])
        if (!overrideText) {
            setInput('')
            setSelectedProduct(null)
        }

        // Optimistic user bubble
        const tempId = `tmp-${Date.now()}`
        setMessages((prev) => [
            ...prev,
            { id: tempId, role: 'user', text, created_at: new Date().toISOString() },
        ])

        try {
            const res = await fetch('/api/daraz/ai-support', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'chat', message: text, productId: prodId }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Failed to send')
            setMessages(json.data.messages || [])
        } catch (err: any) {
            setMessages((prev) => [
                ...prev,
                {
                    id: `err-${Date.now()}`,
                    role: 'assistant',
                    text: `Error: ${err?.message || 'Could not process request.'}`,
                    created_at: new Date().toISOString(),
                },
            ])
        } finally {
            setSending(false)
        }
    }

    const handleConfirmAction = async (opts: {
        actionId: string
        updateErpCost: boolean
        selectedStoreIds: string[]
        overrides: Record<string, { price?: number; stock?: number }>
    }) => {
        setConfirmBusyId(opts.actionId)
        try {
            const res = await fetch('/api/daraz/ai-support', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'confirm', ...opts }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Confirmation failed')
            setMessages(json.data.messages || [])
            if (json.data.loss_alerts) {
                setLossAlerts(json.data.loss_alerts.alerts || [])
                setLossLastChecked(json.data.loss_alerts.last_checked_at || null)
            }
        } catch (err: any) {
            alert(err?.message || 'Action failed')
        } finally {
            setConfirmBusyId(null)
        }
    }

    const handleCancelAction = async (actionId: string) => {
        setConfirmBusyId(actionId)
        try {
            const res = await fetch('/api/daraz/ai-support', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'cancel', actionId }),
            })
            const json = await res.json()
            if (res.ok && json.success) setMessages(json.data.messages || [])
        } finally {
            setConfirmBusyId(null)
        }
    }

    const checkLossOrders = async (sendTelegram = false) => {
        setLossChecking(true)
        setLossBannerMsg(null)
        try {
            const res = await fetch('/api/daraz/ai-support', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'check_loss_orders', sendTelegram }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Loss order check failed')
            if (json.data?.loss_alerts) {
                setLossAlerts(json.data.loss_alerts.alerts || [])
                setLossLastChecked(json.data.loss_alerts.last_checked_at || null)
            }
            const m = json.data?.monitor
            if (m) {
                setLossBannerMsg(
                    `Checked ${m.checked_active_orders} Pending/Packed/RTS orders: ${m.active_loss_orders_count} in loss` +
                        (sendTelegram ? ` (${m.telegram_sent_count} sent to Telegram)` : '')
                )
            }
            setLossOpen(true)
        } catch (err: any) {
            setLossBannerMsg(`Error: ${err?.message || 'Check failed'}`)
        } finally {
            setLossChecking(false)
        }
    }

    const handleLossAlertAction = async (orderId: string, kind: 'skip' | 'stock_out' | 'increase_price') => {
        setLossBusyOrderId(orderId)
        try {
            const res = await fetch('/api/daraz/ai-support', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'loss_alert_action', orderId, kind }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Failed to run action')
            if (json.data?.loss_alerts) {
                setLossAlerts(json.data.loss_alerts.alerts || [])
                setLossLastChecked(json.data.loss_alerts.last_checked_at || null)
            }
            if (json.data?.messages) {
                setMessages(json.data.messages)
                setLossOpen(false)
            }
        } catch (err: any) {
            alert(err?.message || 'Action failed')
        } finally {
            setLossBusyOrderId(null)
        }
    }

    const unresolvedLossAlerts = lossAlerts.filter(
        (a) => a.status === 'pending_alert' || a.status === 'alerted'
    )

    const clearChat = async () => {
        if (!window.confirm('Clear your AI Support chat history?')) return
        await fetch('/api/daraz/ai-support', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'clear' }),
        })
        setMessages([])
    }

    const saveTelegram = async () => {
        setTgSaving(true)
        setTgMsg(null)
        try {
            const res = await fetch('/api/daraz/ai-support/telegram', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'save',
                    bot_token: tgToken || undefined,
                    allowed_chat_ids: tgChatIds,
                    enabled: tgEnabled,
                }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Failed to save Telegram settings')
            setTelegram(json.telegram)
            setTgToken('')
            setTgMsg({ type: 'ok', text: json.message || 'Telegram Bot connected!' })
        } catch (err: any) {
            setTgMsg({ type: 'err', text: err?.message || 'Failed to connect Telegram Bot' })
        } finally {
            setTgSaving(false)
        }
    }

    const testTelegram = async () => {
        setTgTesting(true)
        setTgMsg(null)
        try {
            const res = await fetch('/api/daraz/ai-support/telegram', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'test' }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Test message failed')
            setTgMsg({ type: 'ok', text: json.message })
        } catch (err: any) {
            setTgMsg({ type: 'err', text: err?.message || 'Test failed' })
        } finally {
            setTgTesting(false)
        }
    }

    return (
        <div className="flex flex-col h-[calc(100vh-1rem)] md:h-[calc(100vh-2rem)] max-w-[1250px] mx-auto px-3 md:px-6 pt-3 pb-3">
            {/* ── Header ── */}
            <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-slate-900 via-indigo-950 to-violet-900 text-white shadow-xl p-4 md:p-5 shrink-0">
                <div className="absolute -right-12 -top-16 w-60 h-60 rounded-full bg-fuchsia-500/25 blur-3xl" />
                <div className="relative flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <Link
                            href="/dashboard/daraz-analysis"
                            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white/80 hover:text-white transition-colors"
                            title="Back to Daraz Analysis"
                        >
                            <ArrowLeft size={16} />
                        </Link>
                        <div className="w-10 h-10 rounded-2xl bg-gradient-to-br from-fuchsia-500 to-indigo-500 flex items-center justify-center shadow-md shrink-0">
                            <Bot size={20} />
                        </div>
                        <div className="min-w-0">
                            <h1 className="text-lg md:text-xl font-extrabold tracking-tight flex flex-wrap items-center gap-2">
                                AI Support
                                <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-fuchsia-400/20 text-fuchsia-200 ring-1 ring-fuchsia-400/40">
                                    AI Intelligence · Muse AI
                                </span>
                                <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-emerald-400/20 text-emerald-200 ring-1 ring-emerald-400/40">
                                    Live Daraz API
                                </span>
                            </h1>
                            <p className="text-xs text-white/70 truncate">
                                Control products via ERP chat, Muse AI &amp; Telegram, plus automatic Sales Entry loss-order alerts (Pending / Packed / Ready to Ship).
                            </p>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            onClick={() => setLossOpen((v) => !v)}
                            className={`h-9 px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 ring-1 transition-all ${
                                unresolvedLossAlerts.length > 0
                                    ? 'bg-rose-500/25 text-rose-100 ring-rose-400/60 hover:bg-rose-500/35'
                                    : 'bg-white/10 text-white ring-white/20 hover:bg-white/20'
                            }`}
                            title="Sales Entry loss order monitor (Pending, Packed, Ready to Ship)"
                        >
                            <AlertTriangle size={14} />
                            Loss Alerts
                            {unresolvedLossAlerts.length > 0 && (
                                <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                                    {unresolvedLossAlerts.length}
                                </span>
                            )}
                            {lossOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </button>

                        <button
                            type="button"
                            onClick={() => {
                                setTgMsg(null)
                                setTgOpen(true)
                            }}
                            className={`h-9 px-3.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 ring-1 transition-all ${
                                telegram?.connected && telegram.enabled
                                    ? 'bg-emerald-500/20 text-emerald-100 ring-emerald-400/50 hover:bg-emerald-500/30'
                                    : 'bg-white/10 text-white ring-white/20 hover:bg-white/20'
                            }`}
                        >
                            <MessageSquareText size={14} />
                            {telegram?.connected && telegram.enabled
                                ? `Telegram: @${telegram.bot_username}`
                                : 'Connect Telegram Bot'}
                        </button>

                        <button
                            type="button"
                            onClick={clearChat}
                            disabled={messages.length === 0}
                            className="h-9 px-3 rounded-xl bg-white/10 hover:bg-white/15 ring-1 ring-white/20 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40"
                            title="Clear chat history"
                        >
                            <Trash2 size={13} /> Clear
                        </button>
                    </div>
                </div>
            </div>

            {/* ── Quick Command Chips ── */}
            <div className="flex items-center gap-1.5 overflow-x-auto py-2.5 shrink-0 scrollbar-none">
                {commands.map((c) => (
                    <button
                        key={c.command}
                        type="button"
                        onClick={() => {
                            if (['/deadstock', '/summary', '/lossorders', '/lowstock', '/variance'].includes(c.command)) {
                                sendMessage(c.command)
                            } else {
                                setInput(`${c.command} @`)
                                handleInputChange(`${c.command} @`)
                                inputRef.current?.focus()
                            }
                        }}
                        className="px-3 py-1.5 rounded-full bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-indigo-400 hover:bg-indigo-50/50 dark:hover:bg-zinc-800 text-xs font-semibold text-slate-700 dark:text-zinc-200 whitespace-nowrap shadow-2xs transition-all"
                        title={c.description}
                    >
                        <span className="text-indigo-600 dark:text-indigo-400 font-mono mr-1">{c.command}</span>
                        {c.label}
                    </button>
                ))}
            </div>

            {/* ── Collapsible Sales Entry Loss Order Alerts Panel ── */}
            {lossOpen && (
                <div className="mb-2.5 rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-white dark:bg-zinc-900 shadow-sm overflow-hidden shrink-0">
                    <div className="px-4 py-2.5 bg-rose-50/80 dark:bg-rose-950/30 border-b border-rose-100 dark:border-rose-900/40 flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <div className="text-xs font-extrabold text-rose-800 dark:text-rose-200 flex items-center gap-1.5">
                                <AlertTriangle size={14} /> Sales Entry Loss Order Monitor (Pending · Packed · Ready to Ship · Profit &lt; Rs. 0)
                            </div>
                            <div className="text-[11px] text-rose-700/80 dark:text-rose-300/80">
                                {lossBannerMsg ||
                                    (lossLastChecked
                                        ? `Last checked: ${new Date(lossLastChecked).toLocaleString()}`
                                        : 'Click Check Now to scan active pre-dispatch orders or let Muse AI / cron run every 30–60 min.')}
                            </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                            <button
                                type="button"
                                disabled={lossChecking}
                                onClick={() => checkLossOrders(false)}
                                className="h-7 px-2.5 rounded-lg bg-white dark:bg-zinc-800 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 hover:bg-rose-100/60 text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                            >
                                {lossChecking ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
                                Check Now
                            </button>
                            <button
                                type="button"
                                disabled={lossChecking}
                                onClick={() => checkLossOrders(true)}
                                className="h-7 px-2.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                            >
                                <Send size={11} /> Check &amp; Alert Telegram
                            </button>
                        </div>
                    </div>

                    <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800">
                        {lossAlerts.length === 0 ? (
                            <div className="px-4 py-5 text-center text-xs text-slate-500">
                                No loss orders detected yet. Click <strong>Check Now</strong> to scan active Pending / Packed / Ready to Ship orders.
                            </div>
                        ) : (
                            lossAlerts.slice(0, 20).map((a) => {
                                const busy = lossBusyOrderId === a.order_id
                                const isResolved = a.status === 'skipped' || a.status === 'stock_out' || a.status === 'price_updated'
                                return (
                                    <div key={a.order_id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="font-mono font-bold text-slate-900 dark:text-zinc-100">
                                                    #{a.order_number}
                                                </span>
                                                <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 text-[10px] font-bold">
                                                    {a.order_status}
                                                </span>
                                                <span className="text-[11px] text-slate-500">{a.seller_account}</span>
                                                {isResolved && (
                                                    <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[10px] font-semibold uppercase">
                                                        {a.status.replace('_', ' ')}
                                                    </span>
                                                )}
                                            </div>
                                            <div className="font-semibold text-slate-800 dark:text-zinc-200 truncate mt-0.5">
                                                {a.primary_product_name}
                                            </div>
                                            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                                                Sales: <strong>Rs. {Math.round(a.total_sales).toLocaleString()}</strong> · Loss:{' '}
                                                <strong className="text-rose-600">-Rs. {Math.abs(a.profit_amount).toFixed(2).replace(/\.00$/, '')}</strong>
                                                {a.recommended_20_price ? (
                                                    <>
                                                        {' '}· 20% Target: <strong className="text-indigo-600">Rs. {a.recommended_20_price}</strong>
                                                    </>
                                                ) : null}
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-1.5 shrink-0">
                                            {a.primary_product_id && (
                                                <>
                                                    <button
                                                        type="button"
                                                        disabled={busy}
                                                        onClick={() => handleLossAlertAction(a.order_id, 'stock_out')}
                                                        className="h-7 px-2.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-40"
                                                    >
                                                        <PackageX size={11} /> Stock Out
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={busy}
                                                        onClick={() => handleLossAlertAction(a.order_id, 'increase_price')}
                                                        className="h-7 px-2.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-40"
                                                    >
                                                        <TrendingUp size={11} /> Increase Price
                                                    </button>
                                                </>
                                            )}
                                            {!isResolved && (
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() => handleLossAlertAction(a.order_id, 'skip')}
                                                    className="h-7 px-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300 text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-40"
                                                >
                                                    <SkipForward size={11} /> Skip
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                )
                            })
                        )}
                    </div>
                </div>
            )}

            {/* ── Messages Area ── */}
            <div className="flex-1 overflow-y-auto rounded-2xl bg-white/80 dark:bg-zinc-900/80 border border-slate-200/80 dark:border-zinc-800 shadow-sm p-4 space-y-4">
                {loading ? (
                    <div className="h-full flex flex-col items-center justify-center text-slate-400">
                        <Loader2 size={24} className="animate-spin text-indigo-600 mb-2" />
                        <span className="text-xs font-medium">Loading AI Support...</span>
                    </div>
                ) : messages.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center text-center max-w-lg mx-auto py-10">
                        <div className="w-16 h-16 rounded-3xl bg-gradient-to-br from-indigo-500 to-fuchsia-600 text-white flex items-center justify-center shadow-lg mb-4">
                            <Sparkles size={28} />
                        </div>
                        <h2 className="text-base font-extrabold text-slate-900 dark:text-zinc-100">
                            Ask your Daraz AI Support Agent anything
                        </h2>
                        <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1.5 leading-relaxed">
                            Type <strong>@</strong> to autocomplete long product names live, or tap a shortcut below. Every Daraz stock or price update asks for your confirmation first and verifies live via Daraz API.
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full mt-5 text-left">
                            {[
                                { label: 'Check a product & Daraz links', fill: '/checkproduct @' },
                                { label: 'Mark a product Stock Out (0)', fill: '/stockout @' },
                                { label: 'Cost increased → calc 20% price', fill: '/priceincrease @' },
                                { label: 'Show today’s AI Analysis summary', run: '/summary' },
                            ].map((ex, i) => (
                                <button
                                    key={i}
                                    type="button"
                                    onClick={() => {
                                        if (ex.run) sendMessage(ex.run)
                                        else {
                                            handleInputChange(ex.fill!)
                                            inputRef.current?.focus()
                                        }
                                    }}
                                    className="p-3 rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-800/50 hover:border-indigo-300 hover:bg-indigo-50/40 text-xs font-semibold text-slate-700 dark:text-zinc-200 transition-colors"
                                >
                                    {ex.label} →
                                </button>
                            ))}
                        </div>
                    </div>
                ) : (
                    messages.map((m) => {
                        const isUser = m.role === 'user'
                        return (
                            <div key={m.id} className={`flex gap-3 ${isUser ? 'justify-end' : 'justify-start'}`}>
                                {!isUser && (
                                    <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-600 to-fuchsia-600 text-white flex items-center justify-center shrink-0 mt-0.5 shadow-sm">
                                        <Bot size={16} />
                                    </div>
                                )}
                                <div
                                    className={`max-w-[92%] md:max-w-[82%] rounded-2xl px-4 py-3 ${
                                        isUser
                                            ? 'bg-gradient-to-br from-indigo-600 to-violet-600 text-white shadow-sm'
                                            : 'bg-slate-50 dark:bg-zinc-800/80 text-slate-900 dark:text-zinc-100 border border-slate-200/80 dark:border-zinc-700/80'
                                    }`}
                                >
                                    <RichText text={m.text} />

                                    {/* Product Choices Picker */}
                                    {m.product_choices && m.product_choices.items.length > 0 && (
                                        <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
                                            {m.product_choices.items.map((item) => (
                                                <button
                                                    key={item.product_id}
                                                    type="button"
                                                    onClick={() =>
                                                        sendMessage(
                                                            `${m.product_choices!.command} ${item.product_name}${
                                                                m.product_choices!.extra_arg
                                                                    ? ` ${m.product_choices!.extra_arg}`
                                                                    : ''
                                                            }`,
                                                            item.product_id
                                                        )
                                                    }
                                                    className="flex items-center gap-2.5 p-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 hover:border-indigo-400 hover:bg-indigo-50/40 text-left transition-all"
                                                >
                                                    {item.image_url ? (
                                                        // eslint-disable-next-line @next/next/no-img-element
                                                        <img
                                                            src={item.image_url}
                                                            alt=""
                                                            className="w-10 h-10 rounded-lg object-cover border shrink-0"
                                                        />
                                                    ) : (
                                                        <div className="w-10 h-10 rounded-lg bg-slate-100 dark:bg-zinc-800 flex items-center justify-center text-slate-400 shrink-0">
                                                            <Package size={15} />
                                                        </div>
                                                    )}
                                                    <div className="min-w-0">
                                                        <div className="text-xs font-bold text-slate-900 dark:text-zinc-100 line-clamp-1">
                                                            {item.product_name}
                                                        </div>
                                                        <div className="text-[10px] text-slate-500 truncate">
                                                            {item.skus[0]
                                                                ? `${item.skus[0].store_name} · ${
                                                                      item.skus[0].live_price
                                                                          ? `Rs.${item.skus[0].live_price}`
                                                                          : 'No price'
                                                                  } · Qty ${item.skus[0].live_stock ?? '-'}`
                                                                : 'No Daraz SKU'}
                                                        </div>
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    )}

                                    {/* Product 360 Snapshot */}
                                    {m.product_snapshot && (
                                        <ProductSnapshotCard
                                            snap={m.product_snapshot}
                                            onQuickAction={(cmd, pid) => sendMessage(cmd, pid)}
                                        />
                                    )}

                                    {/* Pending Confirmation Card */}
                                    {m.pending_action && (
                                        <ActionConfirmCard
                                            action={m.pending_action}
                                            busy={confirmBusyId === m.pending_action.id}
                                            onConfirm={handleConfirmAction}
                                            onCancel={handleCancelAction}
                                        />
                                    )}

                                    {/* Live Verification Result Card */}
                                    {m.verification && (
                                        <div className="mt-3 rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-white dark:bg-zinc-900 overflow-hidden shadow-sm">
                                            <div className="px-3.5 py-2 bg-emerald-50 dark:bg-emerald-950/30 border-b border-emerald-100 dark:border-emerald-900/50 text-xs font-bold text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-2">
                                                <span className="flex items-center gap-1.5">
                                                    <CheckCircle2 size={14} /> Live Daraz Verification
                                                </span>
                                                {m.verification.erp_cost_updated && (
                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-600 text-white">
                                                        ERP Cost → Rs. {m.verification.erp_cost_updated}
                                                    </span>
                                                )}
                                            </div>
                                            <div className="divide-y divide-slate-100 dark:divide-zinc-800">
                                                {m.verification.results.map((r, idx) => (
                                                    <div
                                                        key={idx}
                                                        className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                                                    >
                                                        <div className="flex items-center gap-2 min-w-0">
                                                            {r.success ? (
                                                                <CheckCircle2 size={14} className="text-emerald-600 shrink-0" />
                                                            ) : (
                                                                <XCircle size={14} className="text-rose-600 shrink-0" />
                                                            )}
                                                            <div className="min-w-0">
                                                                <span className="font-bold text-slate-900 dark:text-zinc-100">
                                                                    {r.store_name}
                                                                </span>
                                                                <span className="ml-1.5 font-mono text-[10px] text-slate-500">
                                                                    {r.seller_sku}
                                                                </span>
                                                                <div
                                                                    className={`text-[11px] ${
                                                                        r.success ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-600'
                                                                    }`}
                                                                >
                                                                    {r.success ? r.note : r.error}
                                                                </div>
                                                            </div>
                                                        </div>
                                                        <div className="flex items-center gap-2">
                                                            {r.success && (
                                                                <span className="text-[11px] font-semibold text-slate-600 dark:text-zinc-300 tabular-nums">
                                                                    {r.live_price != null ? `Rs.${r.live_price}` : ''}
                                                                    {r.live_price != null && r.live_stock != null ? ' · ' : ''}
                                                                    {r.live_stock != null ? `Qty: ${r.live_stock}` : ''}
                                                                </span>
                                                            )}
                                                            {r.daraz_url && (
                                                                <a
                                                                    href={r.daraz_url}
                                                                    target="_blank"
                                                                    rel="noopener noreferrer"
                                                                    className="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold text-[11px] inline-flex items-center gap-1"
                                                                >
                                                                    Verify Page <ExternalLink size={11} />
                                                                </a>
                                                            )}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                                {isUser && (
                                    <div className="w-8 h-8 rounded-xl bg-slate-200 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 flex items-center justify-center shrink-0 mt-0.5">
                                        <User size={16} />
                                    </div>
                                )}
                            </div>
                        )
                    })
                )}

                {sending && (
                    <div className="flex items-center gap-3">
                        <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-600 to-fuchsia-600 text-white flex items-center justify-center shrink-0">
                            <Loader2 size={15} className="animate-spin" />
                        </div>
                        <div className="px-4 py-2.5 rounded-2xl bg-slate-100 dark:bg-zinc-800 text-xs text-slate-500 font-medium">
                            Checking live ERP &amp; Daraz data...
                        </div>
                    </div>
                )}
                <div ref={bottomRef} />
            </div>

            {/* ── Smart Input Bar with Live "/" & "@" Autocomplete Popups ── */}
            <div className="relative mt-2.5 shrink-0">
                {/* "/" Command Autocomplete */}
                {slashMatches.length > 0 && (
                    <div className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 shadow-2xl overflow-hidden z-30">
                        <div className="px-3.5 py-2 bg-slate-50 dark:bg-zinc-800 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                            Commands
                        </div>
                        <div className="divide-y divide-slate-100 dark:divide-zinc-800 max-h-64 overflow-y-auto">
                            {slashMatches.map((c) => (
                                <button
                                    key={c.command}
                                    type="button"
                                    onClick={() => pickSlashCommand(c)}
                                    className="w-full px-3.5 py-2.5 text-left hover:bg-indigo-50/70 dark:hover:bg-zinc-800 flex items-center justify-between gap-3"
                                >
                                    <div>
                                        <span className="font-mono font-bold text-xs text-indigo-600 dark:text-indigo-400">
                                            {c.command}
                                        </span>
                                        <span className="ml-2 text-xs text-slate-600 dark:text-zinc-300">
                                            {c.description}
                                        </span>
                                    </div>
                                    <span className="text-[10px] font-mono text-slate-400 hidden sm:inline">
                                        {c.example}
                                    </span>
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                {/* "@" Live Product Autocomplete (@P -> @Pa) */}
                {atQuery !== null && (
                    <div className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl bg-white dark:bg-zinc-900 border border-indigo-200 dark:border-indigo-800 shadow-2xl overflow-hidden z-30">
                        <div className="px-3.5 py-2 bg-indigo-50/80 dark:bg-indigo-950/40 text-[11px] font-bold text-indigo-700 dark:text-indigo-300 flex items-center justify-between">
                            <span className="flex items-center gap-1.5">
                                <AtSign size={12} /> Live Product Search {atQuery ? `— "${atQuery}"` : '(type letters like @p or @pa)'}
                            </span>
                            {atLoading && <Loader2 size={12} className="animate-spin" />}
                        </div>
                        <div className="divide-y divide-slate-100 dark:divide-zinc-800 max-h-72 overflow-y-auto">
                            {!atLoading && atProducts.length === 0 ? (
                                <div className="p-4 text-xs text-slate-400 text-center">
                                    No products matching &ldquo;{atQuery}&rdquo;
                                </div>
                            ) : (
                                atProducts.map((hit) => (
                                    <button
                                        key={hit.product_id}
                                        type="button"
                                        onClick={() => pickAtProduct(hit)}
                                        className="w-full px-3.5 py-2.5 text-left hover:bg-indigo-50/60 dark:hover:bg-zinc-800 flex items-center gap-3"
                                    >
                                        {hit.image_url ? (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img
                                                src={hit.image_url}
                                                alt=""
                                                className="w-9 h-9 rounded-lg object-cover border shrink-0"
                                            />
                                        ) : (
                                            <div className="w-9 h-9 rounded-lg bg-slate-100 dark:bg-zinc-800 flex items-center justify-center text-slate-400 shrink-0">
                                                <Package size={14} />
                                            </div>
                                        )}
                                        <div className="min-w-0 flex-1">
                                            <div className="text-xs font-bold text-slate-900 dark:text-zinc-100 truncate">
                                                {hit.product_name}
                                            </div>
                                            <div className="text-[11px] text-slate-500 truncate">
                                                {hit.skus.length > 0
                                                    ? hit.skus
                                                          .map(
                                                              (s) =>
                                                                  `${s.store_name}: ${
                                                                      s.live_price ? `Rs.${s.live_price}` : '-'
                                                                  } (Qty ${s.live_stock ?? '-'})`
                                                          )
                                                          .join(' · ')
                                                    : 'No Daraz SKU'}
                                            </div>
                                        </div>
                                    </button>
                                ))
                            )}
                        </div>
                    </div>
                )}

                {selectedProduct && (
                    <div className="mb-1.5 flex items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300">
                            <Package size={11} /> Selected: {selectedProduct.product_name.slice(0, 50)}
                            <button
                                type="button"
                                onClick={() => setSelectedProduct(null)}
                                className="hover:text-rose-600"
                            >
                                <X size={11} />
                            </button>
                        </span>
                    </div>
                )}

                <form
                    onSubmit={(e) => {
                        e.preventDefault()
                        sendMessage()
                    }}
                    className="flex items-center gap-2 p-2 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-md"
                >
                    <input
                        ref={inputRef}
                        type="text"
                        value={input}
                        onChange={(e) => handleInputChange(e.target.value)}
                        placeholder='Type "/" for commands, "@" to search products live, or ask naturally (e.g. "stockout @flask")...'
                        className="flex-1 h-10 px-3 bg-transparent text-sm text-slate-900 dark:text-zinc-100 outline-none placeholder:text-slate-400"
                    />
                    <button
                        type="submit"
                        disabled={sending || !input.trim()}
                        className="h-10 px-5 rounded-xl bg-gradient-to-r from-indigo-600 to-fuchsia-600 hover:from-indigo-700 hover:to-fuchsia-700 text-white text-sm font-bold inline-flex items-center gap-1.5 shadow-sm disabled:opacity-40 transition-all"
                    >
                        {sending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
                        Send
                    </button>
                </form>
            </div>

            {/* ── Telegram Bot Setup Modal ── */}
            {tgOpen && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
                    onClick={() => !tgSaving && setTgOpen(false)}
                >
                    <div
                        className="bg-white dark:bg-zinc-900 rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-4 bg-gradient-to-r from-sky-600 to-indigo-600 text-white flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-bold flex items-center gap-2">
                                    <Settings size={15} /> Connect Free Telegram Bot (AI Support)
                                </h3>
                                <p className="text-[11px] text-white/80">
                                    Same AI brain, slash commands (/stockout, /priceincrease) &amp; @BotName live product search on your phone.
                                </p>
                            </div>
                            <button type="button" onClick={() => setTgOpen(false)}>
                                <X size={16} />
                            </button>
                        </div>

                        <div className="p-5 space-y-4 text-xs max-h-[75vh] overflow-y-auto">
                            <div className="p-3 rounded-xl bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-900 text-sky-900 dark:text-sky-200 space-y-1">
                                <div className="font-bold">Quick 3-step setup (100% Free):</div>
                                <div>1. Open Telegram → message <strong>@BotFather</strong> → send <code>/newbot</code> → copy your Bot Token.</div>
                                <div>2. In <strong>@BotFather</strong>, send <code>/setinline</code> → choose your bot → type <code>Search product...</code> (enables <strong>@BotName p → @BotName pa</strong> live autocomplete!).</div>
                                <div>3. Paste your token below &amp; click <strong>Save &amp; Connect</strong>, then send <code>/myid</code> to your bot to get your Telegram User ID and paste it in Authorized IDs.</div>
                            </div>

                            {telegram?.connected && telegram.supports_inline_queries === false && (
                                <div className="p-3 rounded-xl border bg-amber-50 border-amber-200 text-amber-900 font-medium flex items-start gap-2">
                                    <AlertTriangle size={14} className="shrink-0 mt-0.5 text-amber-600" />
                                    <span>
                                        Live <code>@{telegram.bot_username}</code> product autocomplete is currently <strong>OFF</strong> in <strong>@BotFather</strong>. Send <code>/setinline</code> to @BotFather → pick your bot → enter <code>Search product...</code>, then click Save &amp; Connect again.
                                    </span>
                                </div>
                            )}

                            {tgMsg && (
                                <div
                                    className={`p-3 rounded-xl border font-medium flex items-start gap-2 ${
                                        tgMsg.type === 'ok'
                                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                            : 'bg-rose-50 border-rose-200 text-rose-800'
                                    }`}
                                >
                                    {tgMsg.type === 'ok' ? (
                                        <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
                                    ) : (
                                        <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                                    )}
                                    <span>{tgMsg.text}</span>
                                </div>
                            )}

                            <label className="block">
                                <span className="font-bold text-slate-700 dark:text-zinc-200">
                                    Telegram Bot Token (from @BotFather)
                                </span>
                                <input
                                    type="password"
                                    value={tgToken}
                                    onChange={(e) => setTgToken(e.target.value)}
                                    placeholder={
                                        telegram?.masked_token
                                            ? `Saved (${telegram.masked_token}) — leave blank to keep`
                                            : '123456789:ABCdefGHIjklMNOpqrsTUVwxyz'
                                    }
                                    className="mt-1 w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-mono"
                                />
                            </label>

                            <label className="block">
                                <span className="font-bold text-slate-700 dark:text-zinc-200">
                                    Authorized Telegram User / Group IDs (comma-separated)
                                </span>
                                <input
                                    type="text"
                                    value={tgChatIds}
                                    onChange={(e) => setTgChatIds(e.target.value)}
                                    placeholder="e.g. 987654321, 123456789, -1001234567890 (send /myid in DM or group)"
                                    className="mt-1 w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-mono"
                                />
                                <span className="text-[10px] text-slate-500">
                                    Works in both private chat and team groups! In groups, the bot stays silent on casual chatter and only replies to <code>/</code> commands, <code>@bot</code> mentions, or direct replies.
                                </span>
                            </label>

                            <label className="flex items-center justify-between p-3 rounded-xl bg-slate-50 dark:bg-zinc-800 cursor-pointer">
                                <span>
                                    <span className="block font-bold text-slate-800 dark:text-zinc-200">Enable Telegram Bot Webhook</span>
                                    <span className="text-[10px] text-slate-500">
                                        {telegram?.bot_username
                                            ? `Bot: @${telegram.bot_username} · Webhook: ${telegram.webhook_url}`
                                            : 'Automatically registers /api/telegram/webhook and slash commands.'}
                                    </span>
                                </span>
                                <input
                                    type="checkbox"
                                    checked={tgEnabled}
                                    onChange={(e) => setTgEnabled(e.target.checked)}
                                    className="w-4 h-4"
                                />
                            </label>
                        </div>

                        <div className="px-5 py-3 bg-slate-50 dark:bg-zinc-900 border-t border-slate-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                            <button
                                type="button"
                                disabled={tgTesting || !telegram?.connected}
                                onClick={testTelegram}
                                className="h-9 px-3 rounded-lg border border-sky-200 bg-sky-50 hover:bg-sky-100 text-sky-700 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40"
                            >
                                {tgTesting ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                                Send Test Message
                            </button>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => setTgOpen(false)}
                                    className="h-9 px-3.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-200"
                                >
                                    Close
                                </button>
                                <button
                                    type="button"
                                    disabled={tgSaving}
                                    onClick={saveTelegram}
                                    className="h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
                                >
                                    {tgSaving ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
                                    Save &amp; Connect Bot
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
