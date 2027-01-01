'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { BarChart2, Bot, BrainCircuit, CalendarCheck2, Layers, Menu, Sparkles, TrendingUp } from 'lucide-react'
import { Card } from '@/components/ui-shim'
import { useDashboard } from '../context'
import { usePermissions } from '@/lib/permissions/PermissionContext'

const ALL_DARAZ_ANALYSIS_MODULES = [
    {
        name: 'Daily Business Summary',
        description: 'Live daily report of Daraz orders, returns, new listings, Buy/Sell purchases, delivered profit & 9 PM Telegram report.',
        icon: CalendarCheck2,
        href: '/dashboard/daraz-analysis/daily-summary',
        color: 'bg-gradient-to-br from-blue-600 to-cyan-500',
        check: (hasPermission: (m: string, s?: string) => boolean) =>
            hasPermission('Daraz Listing') || hasPermission('Daraz', 'Average Sales Price') || hasPermission('Daraz', 'Profit Tracker'),
    },
    {
        name: 'AI Product Analysis',
        description: 'AI health report: stock, product content, price variance, dead stock, with saved history and push to Daraz.',
        icon: BrainCircuit,
        href: '/dashboard/daraz-analysis/ai-product-analysis',
        color: 'bg-gradient-to-br from-violet-600 to-fuchsia-600',
        check: (hasPermission: (m: string, s?: string) => boolean) =>
            hasPermission('Daraz Listing') || hasPermission('Daraz', 'Average Sales Price'),
    },
    {
        name: 'AI Support',
        description: 'Chat with your Daraz AI agent (Webapp + Telegram Bot) to check products, stock out, update 20% prices & verify live.',
        icon: Bot,
        href: '/dashboard/daraz-analysis/ai-support',
        color: 'bg-gradient-to-br from-sky-500 to-indigo-600',
        check: (hasPermission: (m: string, s?: string) => boolean) =>
            hasPermission('Daraz Listing') || hasPermission('Daraz', 'Average Sales Price'),
    },
    {
        name: 'Daraz Product Management',
        description: 'Manage new listings, Daraz products, live stock & prices, AI content, and publishing.',
        icon: Sparkles,
        href: '/dashboard/inventory/daraz-product-management',
        color: 'bg-orange-500',
        check: (hasPermission: (m: string, s?: string) => boolean) =>
            hasPermission('Daraz Listing') || hasPermission('Inventory', 'Inventory List'),
    },
    {
        name: 'Master Products',
        description: 'Central master product catalog with AI titles, descriptions, pricing & API for Facebook Marketplace and your website.',
        icon: Layers,
        href: '/dashboard/daraz-analysis/master-products',
        color: 'bg-gradient-to-br from-emerald-500 to-teal-600',
        check: (hasPermission: (m: string, s?: string) => boolean) =>
            hasPermission('Daraz Listing') || hasPermission('Inventory', 'Inventory List'),
    },
    {
        name: 'Average Sales Price',
        description: 'Track purchasing cost, breakeven, live Daraz/Campaign/M-Campaign prices, and profit.',
        icon: TrendingUp,
        href: '/dashboard/sales/daraz/average-sales-price',
        color: 'bg-purple-500',
        check: (hasPermission: (m: string, s?: string) => boolean) =>
            hasPermission('Daraz', 'Average Sales Price'),
    },
]

export default function DarazAnalysisPage() {
    const router = useRouter()
    const { setIsMobileMenuOpen } = useDashboard()
    const { userRole, hasPermission, isLoading } = usePermissions()

    const visibleModules = ALL_DARAZ_ANALYSIS_MODULES.filter((module) => {
        if (userRole === 'admin') return true
        return module.check(hasPermission)
    })

    return (
        <div className="flex flex-col h-full bg-gray-50 dark:bg-zinc-900 space-y-4">
            {/* Top Bar */}
            <div className="bg-white dark:bg-zinc-900 border-b dark:border-zinc-800 px-4 py-3 shadow-md fixed md:sticky top-0 left-0 right-0 z-50 flex items-center justify-between md:justify-start gap-4">
                <button
                    onClick={() => setIsMobileMenuOpen(true)}
                    className="md:hidden p-2 -ml-2 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md relative z-20"
                >
                    <Menu size={24} />
                </button>
                <h1 className="text-xl font-bold w-full text-center md:text-left md:w-auto -ml-10 md:ml-0">
                    Daraz Analysis
                </h1>
                <div className="w-8 md:hidden"></div>
            </div>

            <div className="px-4 space-y-4 pt-3 md:pt-0">
                {isLoading ? (
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                        {[...Array(2)].map((_, i) => (
                            <div key={i} className="h-28 rounded-lg bg-gray-200 dark:bg-zinc-700 animate-pulse" />
                        ))}
                    </div>
                ) : visibleModules.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-20 text-gray-400 dark:text-gray-500">
                        <BarChart2 size={48} className="mb-3 opacity-30" />
                        <p className="text-lg font-semibold">No Access</p>
                        <p className="text-sm mt-1">You don&apos;t have permission to view Daraz Analysis pages.</p>
                    </div>
                ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                        {visibleModules.map((module) => {
                            const Icon = module.icon
                            return (
                                <Link
                                    key={module.name}
                                    href={module.href}
                                    prefetch={true}
                                    onMouseEnter={() => router.prefetch(module.href)}
                                >
                                    <Card className="p-4 hover:shadow-lg transition-all cursor-pointer h-full border border-gray-400 dark:border-zinc-600 bg-gray-200 dark:bg-zinc-800 flex flex-col items-center justify-center gap-2 text-center">
                                        <div className={`${module.color} p-2.5 rounded-md shadow-sm`}>
                                            <Icon size={20} className="text-white" />
                                        </div>
                                        <h3 className="font-semibold text-[15px] text-gray-800 dark:text-gray-100">
                                            {module.name}
                                        </h3>
                                        <p className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2">
                                            {module.description}
                                        </p>
                                    </Card>
                                </Link>
                            )
                        })}
                    </div>
                )}
            </div>
        </div>
    )
}
