'use client'

import React from 'react'
import { Loader2, PackageSearch } from 'lucide-react'

export const fmtNum = (n: any) => (n === null || n === undefined || n === '' ? '-' : Number(n).toLocaleString())
export const fmtRs = (n: any) =>
    n === null || n === undefined || n === '' || Number.isNaN(Number(n)) ? '-' : `Rs. ${Math.round(Number(n)).toLocaleString()}`

export function timeAgo(iso?: string | null): string {
    if (!iso) return 'never'
    const ms = Date.now() - new Date(iso).getTime()
    if (!Number.isFinite(ms)) return 'never'
    const m = Math.floor(ms / 60000)
    if (m < 1) return 'just now'
    if (m < 60) return `${m} min ago`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h} hr ago`
    const d = Math.floor(h / 24)
    return `${d} day${d > 1 ? 's' : ''} ago`
}

export function fmtDateTime(iso?: string | null): string {
    if (!iso) return '-'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '-'
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })
}

type Tone = 'slate' | 'red' | 'amber' | 'green' | 'blue' | 'violet' | 'orange' | 'rose'

const TONES: Record<Tone, string> = {
    slate: 'bg-slate-100 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300 ring-slate-200 dark:ring-zinc-700',
    red: 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300 ring-red-200 dark:ring-red-900',
    rose: 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300 ring-rose-200 dark:ring-rose-900',
    amber: 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 ring-amber-200 dark:ring-amber-900',
    green: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 ring-emerald-200 dark:ring-emerald-900',
    blue: 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300 ring-sky-200 dark:ring-sky-900',
    violet: 'bg-violet-50 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300 ring-violet-200 dark:ring-violet-900',
    orange: 'bg-orange-50 text-orange-700 dark:bg-orange-950/40 dark:text-orange-300 ring-orange-200 dark:ring-orange-900',
}

export function Chip({ tone = 'slate', children, title }: { tone?: Tone; children: React.ReactNode; title?: string }) {
    return (
        <span
            title={title}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ring-1 ring-inset whitespace-nowrap ${TONES[tone]}`}
        >
            {children}
        </span>
    )
}

export function Thumb({ src, alt = '' }: { src?: string | null; alt?: string }) {
    // eslint-disable-next-line @next/next/no-img-element
    return src ? (
        <img src={src} alt={alt} className="w-11 h-11 rounded-lg object-cover border border-slate-200 dark:border-zinc-700 bg-white shrink-0" />
    ) : (
        <div className="w-11 h-11 rounded-lg bg-slate-100 dark:bg-zinc-800 border border-dashed border-slate-300 dark:border-zinc-700 flex items-center justify-center text-slate-400 shrink-0">
            <PackageSearch size={16} />
        </div>
    )
}

export function ScoreRing({ score, size = 112, light = false }: { score: number | null | undefined; size?: number; light?: boolean }) {
    const value = Math.max(0, Math.min(100, Number(score ?? 0)))
    const r = (size - 14) / 2
    const c = 2 * Math.PI * r
    const color = value >= 80 ? '#34d399' : value >= 60 ? '#fbbf24' : value >= 40 ? '#fb923c' : '#f87171'
    return (
        <div className="relative shrink-0" style={{ width: size, height: size }}>
            <svg width={size} height={size} className="-rotate-90">
                <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={light ? 'rgba(255,255,255,0.18)' : '#e2e8f0'} strokeWidth={10} />
                <circle
                    cx={size / 2}
                    cy={size / 2}
                    r={r}
                    fill="none"
                    stroke={color}
                    strokeWidth={10}
                    strokeLinecap="round"
                    strokeDasharray={c}
                    strokeDashoffset={c - (c * value) / 100}
                    style={{ transition: 'stroke-dashoffset 900ms ease' }}
                />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
                <span className={`text-3xl font-extrabold leading-none ${light ? 'text-white' : 'text-slate-900 dark:text-white'}`}>
                    {score === null || score === undefined ? '-' : value}
                </span>
                <span className={`text-[10px] font-semibold uppercase tracking-wider mt-1 ${light ? 'text-white/70' : 'text-slate-500'}`}>
                    Health
                </span>
            </div>
        </div>
    )
}

export function EmptyState({ icon, title, hint }: { icon: React.ReactNode; title: string; hint?: string }) {
    return (
        <div className="flex flex-col items-center justify-center text-center py-16 px-6">
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-indigo-50 to-violet-100 dark:from-zinc-800 dark:to-zinc-800 text-indigo-500 flex items-center justify-center mb-3">
                {icon}
            </div>
            <p className="text-sm font-semibold text-slate-800 dark:text-zinc-100">{title}</p>
            {hint && <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 max-w-sm">{hint}</p>}
        </div>
    )
}

export function PillTabs<T extends string>({
    value,
    onChange,
    items,
}: {
    value: T
    onChange: (v: T) => void
    items: Array<{ key: T; label: string; count?: number }>
}) {
    return (
        <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-zinc-800">
            {items.map((it) => (
                <button
                    key={it.key}
                    type="button"
                    onClick={() => onChange(it.key)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all inline-flex items-center gap-1.5 ${
                        value === it.key
                            ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-sm'
                            : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100'
                    }`}
                >
                    {it.label}
                    {it.count !== undefined && (
                        <span className="px-1.5 rounded-full bg-slate-200/80 dark:bg-zinc-700 text-[10px] tabular-nums">{it.count}</span>
                    )}
                </button>
            ))}
        </div>
    )
}

export function PrimaryButton({
    children,
    onClick,
    disabled,
    loading,
    tone = 'indigo',
}: {
    children: React.ReactNode
    onClick?: () => void
    disabled?: boolean
    loading?: boolean
    tone?: 'indigo' | 'orange' | 'emerald'
}) {
    const toneCls =
        tone === 'orange'
            ? 'bg-orange-500 hover:bg-orange-600'
            : tone === 'emerald'
                ? 'bg-emerald-600 hover:bg-emerald-700'
                : 'bg-indigo-600 hover:bg-indigo-700'
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled || loading}
            className={`h-9 px-4 rounded-lg text-white text-xs font-semibold inline-flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${toneCls}`}
        >
            {loading && <Loader2 size={13} className="animate-spin" />}
            {children}
        </button>
    )
}

export function ShowMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
    if (shown >= total) return null
    return (
        <div className="flex justify-center py-3 border-t border-slate-100 dark:border-zinc-800">
            <button
                type="button"
                onClick={onMore}
                className="px-4 py-1.5 rounded-lg text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/40 dark:text-indigo-300"
            >
                Show more ({total - shown} remaining)
            </button>
        </div>
    )
}

export function PaginationBar({
    page,
    pageSize,
    total,
    onPageChange,
}: {
    page: number
    pageSize: number
    total: number
    onPageChange: (nextPage: number) => void
}) {
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    if (total <= 0) return null
    const start = (page - 1) * pageSize + 1
    const end = Math.min(total, page * pageSize)

    const pageNumbers: Array<number | 'ellipsis'> = []
    if (totalPages <= 7) {
        for (let i = 1; i <= totalPages; i++) pageNumbers.push(i)
    } else {
        pageNumbers.push(1)
        if (page > 3) pageNumbers.push('ellipsis')
        const from = Math.max(2, page - 1)
        const to = Math.min(totalPages - 1, page + 1)
        for (let i = from; i <= to; i++) pageNumbers.push(i)
        if (page < totalPages - 2) pageNumbers.push('ellipsis')
        pageNumbers.push(totalPages)
    }

    return (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-t border-slate-100 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-900/60 text-xs">
            <div className="text-slate-500 dark:text-zinc-400 tabular-nums">
                Showing <strong className="text-slate-800 dark:text-zinc-200">{start}–{end}</strong> of{' '}
                <strong className="text-slate-800 dark:text-zinc-200">{total}</strong> products
            </div>
            {totalPages > 1 && (
                <div className="flex items-center gap-1">
                    <button
                        type="button"
                        disabled={page <= 1}
                        onClick={() => onPageChange(page - 1)}
                        className="h-8 px-3 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 font-semibold text-slate-700 dark:text-zinc-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        Previous
                    </button>
                    {pageNumbers.map((p, idx) =>
                        p === 'ellipsis' ? (
                            <span key={`e-${idx}`} className="px-1.5 text-slate-400">
                                …
                            </span>
                        ) : (
                            <button
                                key={p}
                                type="button"
                                onClick={() => onPageChange(p)}
                                className={`h-8 min-w-[32px] px-2 rounded-lg font-bold tabular-nums transition-colors ${
                                    p === page
                                        ? 'bg-indigo-600 text-white shadow-sm'
                                        : 'border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 hover:bg-slate-50'
                                }`}
                            >
                                {p}
                            </button>
                        )
                    )}
                    <button
                        type="button"
                        disabled={page >= totalPages}
                        onClick={() => onPageChange(page + 1)}
                        className="h-8 px-3 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 font-semibold text-slate-700 dark:text-zinc-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        Next
                    </button>
                </div>
            )}
        </div>
    )
}
