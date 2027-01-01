'use client'

import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
    Sparkles, Copy, Check, Pencil, X, Trash2, Plus, Upload, Loader2, Info, CheckCircle2,
    RefreshCw, ChevronDown, ArrowLeft, Edit3, Send, Calendar, MoreVertical, Store,
    AlignLeft, AlignCenter, AlignRight, List, ListOrdered, Image as ImageIcon, Maximize2,
    Search, Zap, Camera, Link as LinkIcon, ExternalLink, FileText, Clock, Download, Eye, ShieldCheck, Settings, Flag, AlertTriangle
} from 'lucide-react'
import { supabase } from '@/lib/supabase/client'
import { getCachedImageUrl } from '@/lib/utils/cached-image'
import { compressImageForUpload } from '@/lib/utils/compress-image'
import { calculateDarazFeeBreakdown, calculateExactTargetProfitPrice, DEFAULT_OTHER_FEES, type OtherFeeItem } from '@/features/sales/utils/daraz-fee-calculator'
import CategoryPicker from './CategoryPicker'
import DynamicAttributesForm from './DynamicAttributesForm'
import SearchableSupplierSelect from './SearchableSupplierSelect'
import DarazAiStudioModal from './DarazAiStudioModal'
import { usePermissions } from '@/lib/permissions/PermissionContext'

interface NewListingTabProps {
    prefilledData?: any
    onClearPrefilled?: () => void
}

interface SkuRow {
    colorFamily?: string
    size?: string
    price: number
    specialPrice?: number
    specialPriceFrom?: string
    specialPriceTo?: string
    quantity: number
    sellerSku: string
    freeItems?: string
    available?: boolean
    images: string[]
}

interface DraftListing {
    id: string
    raw_name: string
    title?: string
    titles_per_store?: Record<string, string>
    description?: string
    highlights?: string[]
    category_id?: number
    category_path?: string
    images: string[]
    attributes?: Record<string, any>
    target_stores: string[]
    price?: number
    special_price?: number
    special_price_from?: string
    special_price_to?: string
    weight?: number
    pkg_length?: number
    pkg_width?: number
    pkg_height?: number
    supplier_id?: string
    wholesale_price?: number
    campaign_price?: number
    mega_campaign_price?: number
    mrp_price?: number
    category_commission_rate?: number
    product_link?: string
    draft_type?: 'image_only' | 'link_only' | 'name_only' | 'pending' | 'ready' | 'pushed'
    status: 'draft' | 'generating' | 'generated' | 'pushing' | 'pushed' | 'failed'
    error?: string
    created_at?: string
    auto_ai_scheduled_at?: string | null
    auto_ai_attempts?: number
}

interface BulkAddRow {
    id: string
    rawName: string
    productLink?: string
    isExtracting?: boolean
    images: string[]
    targetStores: string[]
    price?: number
    special_price?: number
    campaign_price?: number
    mega_campaign_price?: number
    mrp_price?: number
    supplier_id?: string
    wholesale_price?: number
    extractedCategory?: { id: number; path: string }
    description?: string
    highlights?: string[]
}

// Formats today's date as YYYY-MM-DD
const today = () => new Date().toISOString().split('T')[0]
// Default special price end date: 5 years from today
const fiveYearsFromNow = () => {
    const d = new Date()
    d.setFullYear(d.getFullYear() + 5)
    return d.toISOString().split('T')[0]
}

const COMMON_COLORS = [
    'Not Specified',
    'Multicolor',
    'Black',
    'White',
    'Red',
    'Blue',
    'Green',
    'Yellow',
    'Pink',
    'Purple',
    'Orange',
    'Grey',
    'Gold',
    'Silver',
    'Brown',
    'Beige',
    'Bronze',
    'Copper',
    'Olive',
    'Navy Blue',
    'Maroon',
    'Teal'
]

const normalizeCommissionPath = (path?: string | null): string =>
    (path || '')
        .trim()
        .toLowerCase()
        .replace(/\s*>\s*/g, ' > ')
        .replace(/\s+/g, ' ')

// Round to nearest multiple of 5 (exact .5 midpoints like 142.5 -> 140, 133 -> 135)
const roundToFive = (val: number): number => {
    const q = Number((val / 5).toFixed(6))
    return Math.max(5, Math.ceil(q - 0.5) * 5)
}

// Round UP to next multiple of 5 so net profit always meets or exceeds the target profit %
const ceilToFive = (val: number): number => {
    const q = Number((val / 5).toFixed(6))
    return Math.max(5, Math.ceil(q) * 5)
}

interface ListingPriceSettings {
    salesProfitPercent: number
    campaignDiscountPercent: number
    megaCampaignDiscountPercent: number
}

const DEFAULT_LISTING_PRICE_SETTINGS: ListingPriceSettings = {
    salesProfitPercent: 20,
    campaignDiscountPercent: 5,
    megaCampaignDiscountPercent: 5,
}

const PRICE_SETTINGS_STORAGE_KEY = 'daraz_listing_price_settings_v1'

export default function NewListingTab({ prefilledData, onClearPrefilled }: NewListingTabProps) {
    const { userRole, hasPermission } = usePermissions()
    const isStoreRestricted = userRole !== 'admin' && hasPermission('Daraz Listing') && !hasPermission('Daraz Listing', 'All')

    // ── View mode ───────────────────────────────────────────────────────────
    const [viewMode, setViewMode] = useState<'list' | 'add-single' | 'add-bulk' | 'edit-single'>('list')
    const [isAddMenuOpen, setIsAddMenuOpen] = useState(false)
    const [editingDraftId, setEditingDraftId] = useState<string | null>(null)
    const [activeDropdownId, setActiveDropdownId] = useState<string | null>(null)
    const [singleColorFamily, setSingleColorFamily] = useState('Not Specified')
    const [singleSize, setSingleSize] = useState('')

    // ── Drafts (from Supabase) ──────────────────────────────────────────────
    const [drafts, setDrafts] = useState<DraftListing[]>([])
    const [draftsLoading, setDraftsLoading] = useState(true)
    const [currentPage, setCurrentPage] = useState(1)
    const ITEMS_PER_PAGE = 25
    const [generatingId, setGeneratingId] = useState<string | null>(null)
    const [selectedDraftIds, setSelectedDraftIds] = useState<Set<string>>(new Set())
    const handleSelectDraft = (id: string) => {
        setSelectedDraftIds(prev => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }
    const [bulkGenerating, setBulkGenerating] = useState(false)
    const [bulkPushing, setBulkPushing] = useState(false)

    // ── AI Product Image Studio State ───────────────────────────────────────
    const [aiStudioDraft, setAiStudioDraft] = useState<DraftListing | null>(null)
    const [isAiStudioOpen, setIsAiStudioOpen] = useState(false)
    const [aiStudioContext, setAiStudioContext] = useState<'draft-row' | 'gallery-modal' | 'edit-form'>('draft-row')

    // ── View Details Modal & QC Pass Verification State ────────────────────
    const [viewModalDraft, setViewModalDraft] = useState<DraftListing | null>(null)
    const [viewActiveImageIdx, setViewActiveImageIdx] = useState<number>(0)
    const [qcPassSavingId, setQcPassSavingId] = useState<string | null>(null)

    // ── Flagged / Needs Verification State ──────────────────────────────────
    const [flagModalDraft, setFlagModalDraft] = useState<DraftListing | null>(null)
    const [flagReasonInput, setFlagReasonInput] = useState<string>('')
    const [flagSavingId, setFlagSavingId] = useState<string | null>(null)

    const FLAG_REASON_PRESETS = [
        'Unreadable specs / blurry box text',
        'Photos do not match title',
        'Missing wholesale price',
        'Missing seller store',
        'Wrong category / needs check',
    ]

    const isQcPassed = useCallback((draft?: DraftListing | null): boolean => {
        return Boolean(draft?.attributes?.qc_passed)
    }, [])

    const isFlagged = useCallback((draft?: DraftListing | null): boolean => {
        if (!draft || draft.status === 'pushed') return false
        return Boolean(draft.attributes?.flagged)
    }, [])

    const getFlagReason = useCallback((draft?: DraftListing | null): string => {
        return String(draft?.attributes?.flag_reason || '').trim()
    }, [])

    const handleOpenFlagModal = (draft: DraftListing) => {
        setFlagModalDraft(draft)
        setFlagReasonInput(getFlagReason(draft))
    }

    const handleSaveFlag = async () => {
        if (!flagModalDraft) return
        const reason = flagReasonInput.trim() || 'Needs manual verification'
        setFlagSavingId(flagModalDraft.id)
        try {
            const nextAttributes = {
                ...(flagModalDraft.attributes || {}),
                flagged: true,
                flag_reason: reason,
                flagged_at: new Date().toISOString()
            }
            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: flagModalDraft.id,
                    auto_ai_scheduled_at: null,
                    attributes: nextAttributes
                })
            })
            const json = await res.json().catch(() => null)
            if (!res.ok || !json?.success) {
                throw new Error(json?.error || 'Failed to flag listing')
            }
            const savedAttrs = json.data?.attributes || nextAttributes
            setDrafts(prev => prev.map(d => d.id === flagModalDraft.id ? {
                ...d,
                auto_ai_scheduled_at: null,
                attributes: savedAttrs
            } : d))
            if (viewModalDraft?.id === flagModalDraft.id) {
                setViewModalDraft(prev => prev ? { ...prev, auto_ai_scheduled_at: null, attributes: savedAttrs } : null)
            }
            setFlagModalDraft(null)
            setFlagReasonInput('')
        } catch (err: any) {
            alert('Failed to flag product: ' + (err.message || 'Unknown error'))
        } finally {
            setFlagSavingId(null)
        }
    }

    const handleResolveFlag = async (draft: DraftListing) => {
        setFlagSavingId(draft.id)
        try {
            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: draft.id,
                    deleted_attribute_keys: ['flagged', 'flag_reason', 'flag_reason_code', 'flagged_at']
                })
            })
            const json = await res.json().catch(() => null)
            if (!res.ok || !json?.success) {
                throw new Error(json?.error || 'Failed to resolve flag')
            }
            const fallbackAttrs = { ...(draft.attributes || {}) }
            delete fallbackAttrs.flagged
            delete fallbackAttrs.flag_reason
            delete fallbackAttrs.flagged_at
            const savedAttrs = json.data?.attributes || fallbackAttrs

            setDrafts(prev => prev.map(d => d.id === draft.id ? {
                ...d,
                attributes: savedAttrs
            } : d))
            if (viewModalDraft?.id === draft.id) {
                setViewModalDraft(prev => prev ? { ...prev, attributes: savedAttrs } : null)
            }
        } catch (err: any) {
            alert('Failed to resolve flag: ' + (err.message || 'Unknown error'))
        } finally {
            setFlagSavingId(null)
        }
    }

    const canViewListing = useCallback((draft?: DraftListing | null): boolean => {
        if (!draft) return false
        if (draft.status === 'pushed' || draft.status === 'pushing' || draft.draft_type === 'pushed') return false
        const hasDesc = Boolean(draft.description && draft.description.replace(/<[^>]+>/g, '').trim().length > 0)
        const hasHighlights = Boolean(Array.isArray(draft.highlights) && draft.highlights.some(h => h && h.trim().length > 0))
        const hasCategory = Boolean(draft.category_id || (draft.category_path && draft.category_path.trim().length > 0))
        return hasDesc && hasHighlights && hasCategory
    }, [])

    const formatPlainTextFromHtml = useCallback((html?: string | null): string => {
        if (!html) return ''
        return html
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/p>/gi, '\n\n')
            .replace(/<\/div>/gi, '\n')
            .replace(/<\/h[1-6]>/gi, '\n\n')
            .replace(/<li[^>]*>/gi, '• ')
            .replace(/<\/li>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;/gi, "'")
            .replace(/\n{3,}/g, '\n\n')
            .trim()
    }, [])

    const extractEmbeddedImagesFromHtml = useCallback((html?: string | null): string[] => {
        if (!html) return []
        const urls: string[] = []
        const regex = /<img[^>]+src=["']([^"']+)["']/gi
        let match: RegExpExecArray | null
        while ((match = regex.exec(html)) !== null) {
            if (match[1] && !urls.includes(match[1])) {
                urls.push(match[1])
            }
        }
        return urls
    }, [])

    const handleToggleQcPass = async (draft: DraftListing, passState: boolean = true) => {
        setQcPassSavingId(draft.id)
        try {
            const nextAttributes = {
                ...(draft.attributes || {}),
                qc_passed: passState,
                qc_passed_at: passState ? new Date().toISOString() : null
            }
            const nextStatus = passState && (draft.status === 'draft' || draft.status === 'failed')
                ? 'generated'
                : draft.status

            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: draft.id,
                    status: nextStatus,
                    attributes: nextAttributes
                })
            })

            const json = await res.json().catch(() => null)
            if (!res.ok || !json?.success) {
                throw new Error(json?.error || 'Failed to update QC Pass status')
            }

            setDrafts(prev => prev.map(d => d.id === draft.id ? {
                ...d,
                status: nextStatus,
                attributes: nextAttributes
            } : d))

            if (viewModalDraft?.id === draft.id) {
                if (passState) {
                    setViewModalDraft(null)
                } else {
                    setViewModalDraft(prev => prev ? { ...prev, status: nextStatus, attributes: nextAttributes } : null)
                }
            }
        } catch (err: any) {
            alert('Failed to update QC Pass: ' + (err.message || 'Unknown error'))
        } finally {
            setQcPassSavingId(null)
        }
    }

    // ── Helper: Draft Classification ───────────────────────────────────────
    const getDraftClassification = useCallback((draft: DraftListing): 'image_only' | 'link_only' | 'name_only' | 'pending' | 'ready' | 'pushed' => {
        if (draft.status === 'pushed') return 'pushed'
        if (draft.draft_type) return draft.draft_type
        const link = draft.product_link || draft.attributes?.product_link
        const hasImages = Array.isArray(draft.images) && draft.images.length > 0
        const hasLink = Boolean(link && String(link).trim().length > 0)
        const isAutoName = !draft.raw_name || draft.raw_name.startsWith('[Image Only]') || draft.raw_name.startsWith('[Link]') || draft.raw_name.startsWith('Raw Product')
        const hasRealName = Boolean(draft.raw_name && !isAutoName && draft.raw_name.trim().length > 0)

        if (hasImages && !hasLink && !hasRealName) return 'image_only'
        if (hasLink && !hasImages && !hasRealName) return 'link_only'
        if (hasRealName && !hasImages && !hasLink) return 'name_only'

        const hasTitle = Boolean(draft.title && draft.title.trim().length > 0)
        const hasCategory = Boolean(draft.category_id)
        const hasHighlights = Boolean(draft.highlights && draft.highlights.length > 0 && draft.highlights.some(h => h.trim().length > 0))
        const hasDesc = Boolean(draft.description && draft.description.trim().length > 0)

        if ((hasTitle || hasRealName) && hasCategory && hasHighlights && hasDesc && hasImages) {
            return 'ready'
        }
        return 'pending'
    }, [])

    // ── Filtering state ─────────────────────────────────────────────────────
    const [statusFilter, setStatusFilter] = useState<string>('all')
    const [storeFilter, setStoreFilter] = useState<string>('')
    const [searchQuery, setSearchQuery] = useState<string>('')

    // ── Stores & Suppliers ──────────────────────────────────────────────────
    const [stores, setStores] = useState<any[]>([])
    const [suppliers, setSuppliers] = useState<Array<{ id: string; supplier_name: string }>>([])

    // ── Tab counts based on current storeFilter ─────────────────────────────
    const tabCounts = useMemo(() => {
        const storeFiltered = drafts.filter(draft => {
            if (storeFilter) {
                const hasStore = draft.target_stores && draft.target_stores.some(st => 
                    st === storeFilter || 
                    stores.find(s => s.id === storeFilter)?.seller_account?.toLowerCase() === st?.toLowerCase()
                )
                if (!hasStore) return false
            }
            return true
        })

        const counts = {
            all: storeFiltered.length,
            image_only: 0,
            link_only: 0,
            flagged: 0,
            pending: 0,
            ready: 0,
            qc_pass: 0,
            pushed: 0
        }

        storeFiltered.forEach(d => {
            const type = getDraftClassification(d)
            if (type === 'pushed' || d.status === 'pushed') counts.pushed++
            else if (Boolean(d.attributes?.flagged)) counts.flagged++
            else if (Boolean(d.attributes?.qc_passed)) counts.qc_pass++
            else if (type === 'image_only') counts.image_only++
            else if (type === 'link_only') counts.link_only++
            else if (type === 'ready' || d.status === 'generated') counts.ready++
            else counts.pending++
        })

        return counts
    }, [drafts, storeFilter, stores, getDraftClassification])

    const statusTabs = [
        { label: 'All', value: 'all', count: tabCounts.all },
        { label: 'Image Only', value: 'image_only', count: tabCounts.image_only },
        { label: 'Link Only', value: 'link_only', count: tabCounts.link_only },
        { label: 'Flagged', value: 'flagged', count: tabCounts.flagged },
        { label: 'Pending', value: 'pending', count: tabCounts.pending },
        { label: 'Ready', value: 'ready', count: tabCounts.ready },
        { label: 'QC Pass', value: 'qc_pass', count: tabCounts.qc_pass },
        { label: 'Pushed', value: 'pushed', count: tabCounts.pushed },
    ]

    // ── Bulk add rows ───────────────────────────────────────────────────────
    const [bulkRows, setBulkRows] = useState<BulkAddRow[]>([])
    const [bulkUploadingId, setBulkUploadingId] = useState<string | null>(null)

    // ── Single / Edit form state ────────────────────────────────────────────
    const [rawName, setRawName] = useState('')
    const [singleProductLink, setSingleProductLink] = useState('')
    const [singleIsExtracting, setSingleIsExtracting] = useState(false)
    const [savingDraft, setSavingDraft] = useState(false)
    const [selectedStores, setSelectedStores] = useState<string[]>([])
    const [selectedSupplierId, setSelectedSupplierId] = useState<string>('')
    const [wholesalePrice, setWholesalePrice] = useState<number | undefined>(undefined)
    const [campaignPrice, setCampaignPrice] = useState<number | undefined>(undefined)
    const [megaCampaignPrice, setMegaCampaignPrice] = useState<number | undefined>(undefined)
    const [mrpPrice, setMrpPrice] = useState<number | undefined>(undefined)

    // ── Quick Edit Modals on Card (Desktop) ─────────────────────────────────
    const [imageModalDraft, setImageModalDraft] = useState<DraftListing | null>(null)
    const [modalImages, setModalImages] = useState<string[]>([])
    const [imageModalUploading, setImageModalUploading] = useState(false)
    const [imageModalSaving, setImageModalSaving] = useState(false)
    const [downloadingIndices, setDownloadingIndices] = useState<Set<number>>(new Set())
    const [isDownloadingAll, setIsDownloadingAll] = useState(false)

    const [copiedTitleId, setCopiedTitleId] = useState<string | null>(null)

    const [categoryModalDraft, setCategoryModalDraft] = useState<DraftListing | null>(null)
    const [editCatId, setEditCatId] = useState<number | null>(null)
    const [editCatPath, setEditCatPath] = useState<string>('')
    const [editAttributes, setEditAttributes] = useState<Record<string, any>>({})
    const [editDeletedAttrKeys, setEditDeletedAttrKeys] = useState<string[]>([])
    const [categoryModalSaving, setCategoryModalSaving] = useState(false)

    const [priceModalDraft, setPriceModalDraft] = useState<DraftListing | null>(null)
    const [editRegularPrice, setEditRegularPrice] = useState<string>('')
    const [editSpecialPrice, setEditSpecialPrice] = useState<string>('')
    const [priceModalSaving, setPriceModalSaving] = useState(false)
    const [storeModalDraft, setStoreModalDraft] = useState<DraftListing | null>(null)
    const [editSelectedStores, setEditSelectedStores] = useState<string[]>([])
    const [storeModalSaving, setStoreModalSaving] = useState(false)

    // ── Real-Time Profit & Margin Calculator State ───────────────────────────
    const [categoryCommissions, setCategoryCommissions] = useState<Record<string, number>>({})
    const categoryCommissionsRef = useRef<Record<string, number>>({})
    const [activeOtherFees, setActiveOtherFees] = useState<OtherFeeItem[]>(DEFAULT_OTHER_FEES)
    const [loadingCommissionKeys, setLoadingCommissionKeys] = useState<Set<string>>(new Set())
    const inFlightCommissionKeysRef = useRef<Set<string>>(new Set())

    // ── Listing Price Set Settings (Sales Profit %, Campaign Discount %, M Campaign Discount %) ──
    const [priceSettings, setPriceSettings] = useState<ListingPriceSettings>(() => {
        if (typeof window !== 'undefined') {
            try {
                const cached = window.localStorage.getItem(PRICE_SETTINGS_STORAGE_KEY)
                if (cached) {
                    const parsed = JSON.parse(cached)
                    if (parsed && typeof parsed === 'object') {
                        return {
                            salesProfitPercent: Number.isFinite(Number(parsed.salesProfitPercent)) ? Number(parsed.salesProfitPercent) : DEFAULT_LISTING_PRICE_SETTINGS.salesProfitPercent,
                            campaignDiscountPercent: Number.isFinite(Number(parsed.campaignDiscountPercent)) ? Number(parsed.campaignDiscountPercent) : DEFAULT_LISTING_PRICE_SETTINGS.campaignDiscountPercent,
                            megaCampaignDiscountPercent: Number.isFinite(Number(parsed.megaCampaignDiscountPercent)) ? Number(parsed.megaCampaignDiscountPercent) : DEFAULT_LISTING_PRICE_SETTINGS.megaCampaignDiscountPercent,
                        }
                    }
                }
            } catch {
                // Ignore localStorage parse errors
            }
        }
        return DEFAULT_LISTING_PRICE_SETTINGS
    })
    const [priceSettingsModalOpen, setPriceSettingsModalOpen] = useState(false)
    const [draftSalesProfitPct, setDraftSalesProfitPct] = useState<string>('20')
    const [draftCampaignDiscountPct, setDraftCampaignDiscountPct] = useState<string>('5')
    const [draftMegaCampaignDiscountPct, setDraftMegaCampaignDiscountPct] = useState<string>('5')
    const [savingPriceSettings, setSavingPriceSettings] = useState(false)

    // ── Storage Cleanup State (inside Settings Modal) ────────────────────────
    const [storageScanReport, setStorageScanReport] = useState<{
        totalFiles: number
        totalBytes: number
        inUseCount: number
        unusedCount: number
        unusedBytes: number
    } | null>(null)
    const [scanningStorage, setScanningStorage] = useState(false)
    const [cleaningStorage, setCleaningStorage] = useState(false)
    const [storageCleanupMsg, setStorageCleanupMsg] = useState<string | null>(null)

    const formatBytes = (bytes: number) => {
        if (!bytes || bytes <= 0) return '0 B'
        if (bytes < 1024) return `${bytes} B`
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    }

    const handleScanStorage = async () => {
        setScanningStorage(true)
        setStorageCleanupMsg(null)
        try {
            const res = await fetch('/api/daraz/storage/cleanup', { cache: 'no-store' })
            const json = await res.json().catch(() => null)
            if (!res.ok || !json?.success) throw new Error(json?.error || 'Failed to scan storage')
            setStorageScanReport({
                totalFiles: json.totalFiles,
                totalBytes: json.totalBytes,
                inUseCount: json.inUseCount,
                unusedCount: json.unusedCount,
                unusedBytes: json.unusedBytes,
            })
        } catch (err: any) {
            setStorageCleanupMsg(`Error: ${err?.message || 'Scan failed'}`)
        } finally {
            setScanningStorage(false)
        }
    }

    const handleRunStorageCleanup = async () => {
        if (!storageScanReport || storageScanReport.unusedCount === 0) return
        if (!confirm(`Safely delete ${storageScanReport.unusedCount} unused image file(s) (${formatBytes(storageScanReport.unusedBytes)}) from Supabase Storage?\n\nActive images used by any Draft, Product, Daraz Listing, or Mobile Capture will NOT be touched.`)) {
            return
        }
        setCleaningStorage(true)
        setStorageCleanupMsg(null)
        try {
            const res = await fetch('/api/daraz/storage/cleanup', { method: 'POST' })
            const json = await res.json().catch(() => null)
            if (!res.ok || !json?.success) throw new Error(json?.error || 'Cleanup failed')
            setStorageCleanupMsg(`Deleted ${json.deletedCount} unused file(s) and freed ${formatBytes(json.freedBytes)}.`)
            setStorageScanReport({
                totalFiles: json.remainingFiles,
                totalBytes: json.remainingBytes,
                inUseCount: json.remainingFiles,
                unusedCount: 0,
                unusedBytes: 0,
            })
        } catch (err: any) {
            setStorageCleanupMsg(`Error: ${err?.message || 'Cleanup failed'}`)
        } finally {
            setCleaningStorage(false)
        }
    }

    const handleOpenPriceSettingsModal = () => {
        setDraftSalesProfitPct(String(priceSettings.salesProfitPercent))
        setDraftCampaignDiscountPct(String(priceSettings.campaignDiscountPercent))
        setDraftMegaCampaignDiscountPct(String(priceSettings.megaCampaignDiscountPercent))
        setStorageCleanupMsg(null)
        setPriceSettingsModalOpen(true)
    }

    const handleSavePriceSettings = async () => {
        const salesProfit = Math.min(500, Math.max(0, Number(draftSalesProfitPct === '' ? DEFAULT_LISTING_PRICE_SETTINGS.salesProfitPercent : draftSalesProfitPct)))
        const campDisc = Math.min(95, Math.max(0, Number(draftCampaignDiscountPct === '' ? 0 : draftCampaignDiscountPct)))
        const megaDisc = Math.min(95, Math.max(0, Number(draftMegaCampaignDiscountPct === '' ? 0 : draftMegaCampaignDiscountPct)))

        if (!Number.isFinite(salesProfit) || !Number.isFinite(campDisc) || !Number.isFinite(megaDisc)) {
            alert('Please enter valid percentage numbers.')
            return
        }

        const nextSettings: ListingPriceSettings = {
            salesProfitPercent: Number(salesProfit.toFixed(2)),
            campaignDiscountPercent: Number(campDisc.toFixed(2)),
            megaCampaignDiscountPercent: Number(megaDisc.toFixed(2)),
        }

        const prevSettings = priceSettings
        setPriceSettings(nextSettings)
        try {
            window.localStorage.setItem(PRICE_SETTINGS_STORAGE_KEY, JSON.stringify(nextSettings))
        } catch {}

        setSavingPriceSettings(true)
        try {
            const res = await fetch('/api/daraz/listing-price-settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(nextSettings),
            })
            const json = await res.json().catch(() => null)
            if (!res.ok || !json?.success) {
                throw new Error(json?.error || 'Failed to save price settings')
            }
            if (json.settings) {
                setPriceSettings(json.settings)
                try {
                    window.localStorage.setItem(PRICE_SETTINGS_STORAGE_KEY, JSON.stringify(json.settings))
                } catch {}
            }
            setPriceSettingsModalOpen(false)
        } catch (err: any) {
            setPriceSettings(prevSettings)
            try {
                window.localStorage.setItem(PRICE_SETTINGS_STORAGE_KEY, JSON.stringify(prevSettings))
            } catch {}
            alert('Failed to save Price Set settings: ' + (err?.message || 'Unknown error'))
        } finally {
            setSavingPriceSettings(false)
        }
    }

    useEffect(() => {
        categoryCommissionsRef.current = categoryCommissions
    }, [categoryCommissions])

    const getCachedCommissionRate = useCallback((path?: string | null): number | undefined => {
        if (!path || !path.trim()) return undefined
        const norm = normalizeCommissionPath(path)
        return categoryCommissions[norm]
            ?? categoryCommissions[path]
            ?? categoryCommissions[path.trim()]
            ?? categoryCommissions[path.toLowerCase().trim()]
    }, [categoryCommissions])

    const ensureCategoryCommission = useCallback(async (path?: string | null) => {
        const cleanPath = (path || '').trim()
        if (!cleanPath) return
        const norm = normalizeCommissionPath(cleanPath)
        if (
            categoryCommissionsRef.current[norm] !== undefined ||
            categoryCommissionsRef.current[cleanPath] !== undefined ||
            inFlightCommissionKeysRef.current.has(norm)
        ) {
            return
        }

        inFlightCommissionKeysRef.current.add(norm)
        setLoadingCommissionKeys(prev => {
            const next = new Set(prev)
            next.add(norm)
            return next
        })

        try {
            const res = await fetch(`/api/daraz/profit/category-commission?path=${encodeURIComponent(cleanPath)}`)
            const json = await res.json()
            if (json.success && json.commissionRate !== undefined) {
                const rate = Number(json.commissionRate)
                categoryCommissionsRef.current = {
                    ...categoryCommissionsRef.current,
                    [cleanPath]: rate,
                    [norm]: rate
                }
                setCategoryCommissions(prev => ({
                    ...prev,
                    [cleanPath]: rate,
                    [norm]: rate
                }))
                if (json.otherFees) {
                    setActiveOtherFees(json.otherFees)
                }
            }
        } catch {
            // Ignore transient fetch failures
        } finally {
            inFlightCommissionKeysRef.current.delete(norm)
            setLoadingCommissionKeys(prev => {
                if (!prev.has(norm)) return prev
                const next = new Set(prev)
                next.delete(norm)
                return next
            })
        }
    }, [])

    const isDraftReadyToPublish = useCallback((draft?: DraftListing | null): boolean => {
        if (!draft) return false
        if (draft.status === 'pushed' || draft.status === 'pushing' || draft.draft_type === 'pushed') {
            return false
        }
        return (
            draft.status === 'generated' ||
            isQcPassed(draft) ||
            getDraftClassification(draft) === 'ready'
        )
    }, [isQcPassed, getDraftClassification])

    // ── Delete Confirmation Modal State ─────────────────────────────────────
    const [deleteConfirmDraft, setDeleteConfirmDraft] = useState<DraftListing | null>(null)
    const [isDeletingDraft, setIsDeletingDraft] = useState(false)

    // ── Auto Sales Price Helper (only during AI Generate / Generate Content) ─
    // Formula: Sales Price = (Wholesale Price * 1.2) / (1 - Total Commission %)
    const computeAutoSalesPriceForAi = useCallback(async (
        wholesale?: number | null,
        catPath?: string | null
    ): Promise<number | null> => {
        if (!wholesale || Number(wholesale) <= 0) return null
        const cleanPath = (catPath || '').trim()
        if (!cleanPath) return null

        try {
            const commRes = await fetch(`/api/daraz/profit/category-commission?path=${encodeURIComponent(cleanPath)}`)
            const commJson = await commRes.json()
            if (!commJson.success) return null

            const totalCommPct = Number(commJson.totalCommissionPercent)
            if (!Number.isFinite(totalCommPct) || totalCommPct < 0 || totalCommPct >= 95) return null

            if (commJson.commissionRate !== undefined) {
                const rate = Number(commJson.commissionRate)
                const norm = normalizeCommissionPath(cleanPath)
                categoryCommissionsRef.current = {
                    ...categoryCommissionsRef.current,
                    [cleanPath]: rate,
                    [norm]: rate
                }
                setCategoryCommissions(prev => ({ ...prev, [cleanPath]: rate, [norm]: rate }))
            }
            if (commJson.otherFees) {
                setActiveOtherFees(commJson.otherFees)
            }

            const effectiveOtherFees: OtherFeeItem[] = Array.isArray(commJson.otherFees) && commJson.otherFees.length > 0
                ? commJson.otherFees
                : (activeOtherFees.length > 0 ? activeOtherFees : DEFAULT_OTHER_FEES)
            const rawCommRate = commJson.commissionRate !== undefined ? Number(commJson.commissionRate) : 12.0

            const targetResult = calculateExactTargetProfitPrice({
                purchasingPrice: Number(wholesale),
                targetProfitPercent: priceSettings.salesProfitPercent,
                categoryCommissionRate: rawCommRate,
                otherFees: effectiveOtherFees
            })
            if (!targetResult) return null

            const calculated = ceilToFive(targetResult.exactPrice)
            return calculated > 0 ? calculated : null
        } catch {
            return null
        }
    }, [priceSettings.salesProfitPercent, activeOtherFees])

    // ── Compute Real-time Suggested Prices Helper (True Net Profit % After Handling & Fixed Fees, Round Figure of 5) ──
    // Sales Price:      ceil5((Wholesale * (1 + salesProfit%) + Tiered Handling + Fixed Fees) / (1 - Total % Comm))
    // Campaign Price:   round5(Suggested Sales Price * (1 - campaignDiscount%))
    // M Campaign Price: round5(Suggested Campaign Price * (1 - megaCampaignDiscount%))
    const computeSuggestedPriceInfo = useCallback((
        path?: string | null,
        wholesale?: number | null
    ): {
        suggestedPrice: number
        exactPrice: number
        suggestedCampaignPrice: number
        exactCampaignPrice: number
        suggestedMegaCampaignPrice: number
        exactMegaCampaignPrice: number
        salesProfitPercent: number
        campaignDiscountPercent: number
        megaCampaignDiscountPercent: number
        handlingFeeAmount: number
        fixedOtherFeesAmount: number
        totalFixedFeesAmount: number
        commRate: number
        totalCommRate: number
        isLoading: boolean
    } | null => {
        const wholesaleNum = Number(wholesale)
        if (!Number.isFinite(wholesaleNum) || wholesaleNum <= 0) return null
        if (!path || !path.trim()) return null

        const norm = normalizeCommissionPath(path)
        const isLoading = loadingCommissionKeys.has(norm)
        const commRate = getCachedCommissionRate(path) ?? 12.0

        const effectiveOtherFees = activeOtherFees.length > 0 ? activeOtherFees : DEFAULT_OTHER_FEES
        const { salesProfitPercent, campaignDiscountPercent, megaCampaignDiscountPercent } = priceSettings

        const targetResult = calculateExactTargetProfitPrice({
            purchasingPrice: wholesaleNum,
            targetProfitPercent: salesProfitPercent,
            categoryCommissionRate: commRate,
            otherFees: effectiveOtherFees
        })
        if (!targetResult || !Number.isFinite(targetResult.exactPrice) || targetResult.exactPrice <= 0) return null

        const suggestedPrice = ceilToFive(targetResult.exactPrice)
        const exactCampaignPrice = suggestedPrice * (1 - campaignDiscountPercent / 100)
        const suggestedCampaignPrice = roundToFive(exactCampaignPrice)
        const exactMegaCampaignPrice = suggestedCampaignPrice * (1 - megaCampaignDiscountPercent / 100)
        const suggestedMegaCampaignPrice = roundToFive(exactMegaCampaignPrice)

        return {
            suggestedPrice,
            exactPrice: targetResult.exactPrice,
            suggestedCampaignPrice,
            exactCampaignPrice: parseFloat(exactCampaignPrice.toFixed(2)),
            suggestedMegaCampaignPrice,
            exactMegaCampaignPrice: parseFloat(exactMegaCampaignPrice.toFixed(2)),
            salesProfitPercent,
            campaignDiscountPercent,
            megaCampaignDiscountPercent,
            handlingFeeAmount: targetResult.handlingFeeAmount,
            fixedOtherFeesAmount: targetResult.fixedOtherFeesAmount,
            totalFixedFeesAmount: targetResult.totalFixedFeesAmount,
            commRate,
            totalCommRate: targetResult.variableFeePercent,
            isLoading
        }
    }, [getCachedCommissionRate, activeOtherFees, loadingCommissionKeys, priceSettings])

    // ── Compute Real-time Profit / Receivable Helper ────────────────────────
    const computeProfitInfo = useCallback((
        path?: string | null,
        selling?: number | null,
        wholesale?: number | null
    ) => {
        if (!path || !path.trim() || !selling || selling <= 0) return null

        const commRate = getCachedCommissionRate(path) ?? 12.0 // average Daraz commission rate fallback

        const effectiveOtherFees = activeOtherFees.length > 0 ? activeOtherFees : DEFAULT_OTHER_FEES
        const breakdown = calculateDarazFeeBreakdown({
            salesPrice: Number(selling),
            categoryCommissionRate: commRate,
            otherFees: effectiveOtherFees
        })

        // Exact Total Commission (%) matching /dashboard/settings/daraz-commission
        const commWithVat = commRate * 1.13
        const otherFeesPct = effectiveOtherFees
            .filter(f => f.is_active && f.type === 'percentage')
            .reduce((sum, f) => sum + (f.apply_vat ? f.rate * 1.13 : f.rate), 0)
        const totalCommRate = parseFloat((commWithVat + otherFeesPct).toFixed(2))
        const totalFixedFees = parseFloat(
            breakdown.otherFeeDetails
                .filter(f => f.type !== 'percentage')
                .reduce((sum, f) => sum + f.deductionAmount, 0)
                .toFixed(2)
        )

        const netPayout = breakdown.netPayout

        if (wholesale !== undefined && wholesale !== null && Number(wholesale) > 0) {
            const wholesaleNum = Number(wholesale)
            const profit = netPayout - wholesaleNum
            const profitPercent = (profit / wholesaleNum) * 100
            return {
                hasWholesale: true,
                profit: parseFloat(profit.toFixed(2)),
                profitPercent: parseFloat(profitPercent.toFixed(1)),
                isPositive: profit >= 0,
                receivableAmount: parseFloat(netPayout.toFixed(2)),
                commRate,
                totalCommRate,
                totalFixedFees,
                breakdown
            }
        }

        return {
            hasWholesale: false,
            profit: null,
            profitPercent: null,
            isPositive: true,
            receivableAmount: parseFloat(netPayout.toFixed(2)),
            commRate,
            totalCommRate,
            totalFixedFees,
            breakdown
        }
    }, [getCachedCommissionRate, activeOtherFees])

    // Publish dropdown & Already Pushed modal states
    const [publishDropdownId, setPublishDropdownId] = useState<string | null>(null)
    const [alreadyPushedModalDraft, setAlreadyPushedModalDraft] = useState<DraftListing | null>(null)
    const [alreadyPushedRawName, setAlreadyPushedRawName] = useState<string>('')
    const [alreadyPushedMappings, setAlreadyPushedMappings] = useState<Array<{ sellerAccount: string; sellerSku: string }>>([])
    const [alreadyPushedSubmitting, setAlreadyPushedSubmitting] = useState<boolean>(false)

    // Per-store titles, descriptions & highlights: { storeId: value }
    const [titlesPerStore, setTitlesPerStore] = useState<Record<string, string>>({})
    const [descriptionsPerStore, setDescriptionsPerStore] = useState<Record<string, string>>({})
    const [highlightsPerStore, setHighlightsPerStore] = useState<Record<string, string[]>>({})
    const [isAiGeneratedTitle, setIsAiGeneratedTitle] = useState<boolean>(false)
    // Which store tab is active in the title / description / highlights editor
    const [activeTitleStoreId, setActiveTitleStoreId] = useState<string>('')

    const mapAiPerStoreFields = useCallback((data: any, targetStoreIds: string[], fallbackTitle: string) => {
        const newTitles: Record<string, string> = {}
        const newDescriptions: Record<string, string> = {}
        const newHighlights: Record<string, string[]> = {}
        targetStoreIds.forEach(storeId => {
            const storeName = stores.find(s => s.id === storeId)?.seller_account || storeId
            newTitles[storeId] = data.titles?.[storeName] || fallbackTitle
            const storeDesc = data.descriptions?.[storeName] || data.description || ''
            if (storeDesc) newDescriptions[storeId] = storeDesc
            const storeHl = data.highlights_per_store?.[storeName] || data.highlights || []
            if (Array.isArray(storeHl) && storeHl.length > 0) newHighlights[storeId] = storeHl
        })
        return { newTitles, newDescriptions, newHighlights }
    }, [stores])

    const [categoryId, setCategoryId] = useState<number | null>(null)
    const [categoryPath, setCategoryPath] = useState('')
    const [aiCategorySuggestion, setAiCategorySuggestion] = useState<string | null>(null)
    const [dynamicAttributes, setDynamicAttributes] = useState<Record<string, any>>({})
    const [deletedAttrKeys, setDeletedAttrKeys] = useState<string[]>([])
    const [attributesSchema, setAttributesSchema] = useState<any[]>([])
    const [saleProps, setSaleProps] = useState<any[]>([])

     const [images, setImages] = useState<string[]>([])
    const [uploadingImage, setUploadingImage] = useState(false)
    const [previewLargeImage, setPreviewLargeImage] = useState<{ url: string; index: number; bulkRowIndex?: number } | null>(null)
    const [dragImageIdx, setDragImageIdx] = useState<number | null>(null)
    const [dragOverIdx, setDragOverIdx] = useState<number | null>(null)
    const [bulkDragSourceRowId, setBulkDragSourceRowId] = useState<string | null>(null)
    const [bulkDragImageIdx, setBulkDragImageIdx] = useState<number | null>(null)
    const [bulkDragOverIdx, setBulkDragOverIdx] = useState<number | null>(null)

    useEffect(() => {
        if (!previewLargeImage) return
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setPreviewLargeImage(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [previewLargeImage])

    const [description, setDescription] = useState('')
    const [highlights, setHighlights] = useState<string[]>([''])
    const [previewDesc, setPreviewDesc] = useState(false)
    const [descAlign, setDescAlign] = useState<'left' | 'center' | 'right'>('left')
    const [isAdvancedMode, setIsAdvancedMode] = useState(false)

    const [sellingPrice, setSellingPrice] = useState<number>(0)
    const [specialPrice, setSpecialPrice] = useState<number | undefined>(undefined)
    const [specialPriceFrom, setSpecialPriceFrom] = useState(today())
    const [specialPriceTo, setSpecialPriceTo] = useState(fiveYearsFromNow())
    const [stock, setStock] = useState(100)

    const [hasVariants, setHasVariants] = useState(false)
    const [variant1Values, setVariant1Values] = useState<string[]>([])
    const [variant2Values, setVariant2Values] = useState<string[]>([])
    const [skuRows, setSkuRows] = useState<SkuRow[]>([])

    // Daraz Variant UI states
    const [addVariantImages, setAddVariantImages] = useState(false)
    const [variantImages, setVariantImages] = useState<Record<string, string[]>>({})
    const [variant1Name, setVariant1Name] = useState('Color Family')
    const [variant2Name, setVariant2Name] = useState('Size')
    const [showVariant2, setShowVariant2] = useState(false)
    const [batchPrice, setBatchPrice] = useState<string>('')
    const [batchSpecialPrice, setBatchSpecialPrice] = useState<string>('')
    const [batchStock, setBatchStock] = useState<string>('')
    const [variantInputText, setVariantInputText] = useState('')
    const [variant2InputText, setVariant2InputText] = useState('')
    const [singleSellerSku, setSingleSellerSku] = useState('')
    const [singleFreeItems, setSingleFreeItems] = useState('')
    const [singleAvailable, setSingleAvailable] = useState(true)
    const variant1InputRef = useRef<HTMLInputElement>(null)
    const variant2InputRef = useRef<HTMLInputElement>(null)

    const [weight, setWeight] = useState(0.2)
    const [length, setLength] = useState(10)
    const [width, setWidth] = useState(10)
    const [height, setHeight] = useState(10)
    const [dangerousGoods, setDangerousGoods] = useState('None')

    const [aiModel, setAiModel] = useState('gemini-3.6-flash')
    const [generating, setGenerating] = useState(false)
    const [submitting, setSubmitting] = useState(false)
    const [autoAiEnabled, setAutoAiEnabled] = useState(true)
    const [autoAiToggling, setAutoAiToggling] = useState(false)
    const [countdownNow, setCountdownNow] = useState(() => Date.now())

    const hasQueuedAutoAiDrafts = useMemo(
        () => autoAiEnabled && drafts.some(d => d.status === 'draft' && !isFlagged(d) && Boolean(d.auto_ai_scheduled_at)),
        [autoAiEnabled, drafts, isFlagged]
    )

    useEffect(() => {
        if (viewMode !== 'list' || !hasQueuedAutoAiDrafts) return
        const interval = setInterval(() => setCountdownNow(Date.now()), 1000)
        return () => clearInterval(interval)
    }, [viewMode, hasQueuedAutoAiDrafts])

    const handleToggleAutoAi = async () => {
        const nextVal = !autoAiEnabled
        setAutoAiToggling(true)
        setAutoAiEnabled(nextVal)
        try {
            const res = await fetch('/api/settings/ai-integration', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ autoAiEnabled: nextVal }),
            })
            if (!res.ok) throw new Error('Failed to update Auto-AI setting')
        } catch {
            setAutoAiEnabled(!nextVal)
        } finally {
            setAutoAiToggling(false)
        }
    }

    const handleCancelAutoAi = async (draftId: string) => {
        setDrafts(prev => prev.map(d => d.id === draftId ? { ...d, auto_ai_scheduled_at: null } : d))
        try {
            await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: draftId, auto_ai_scheduled_at: null }),
            })
        } catch {
            fetchDrafts()
        }
    }

    const formatAutoAiCountdown = (scheduledIso?: string | null): string | null => {
        if (!scheduledIso) return null
        const targetMs = new Date(scheduledIso).getTime()
        if (!Number.isFinite(targetMs)) return null
        const diffSec = Math.ceil((targetMs - countdownNow) / 1000)
        if (diffSec <= 0) return 'Queued...'
        const mins = Math.floor(diffSec / 60)
        const secs = diffSec % 60
        return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    }

    // ── Load stores + drafts + suppliers + AI settings on mount ─────────────
    useEffect(() => {
        fetchStores()
        fetchDrafts()
        fetchSuppliers()
        // Auto-load configured model & Auto-AI toggle from settings
        fetch('/api/settings/ai-integration')
            .then(res => res.json())
            .then(data => {
                if (data.model) {
                    const normalized = ['gemini-1.5-flash', 'gemini-2.0-flash'].includes(data.model)
                        ? 'gemini-3.5-flash'
                        : data.model
                    setAiModel(normalized)
                }
                if (typeof data.autoAiEnabled === 'boolean') {
                    setAutoAiEnabled(data.autoAiEnabled)
                }
            })
            .catch(() => {})

        // Auto-load persisted Price Set settings (Sales profit %, Campaign & M Campaign discount %)
        fetch('/api/daraz/listing-price-settings', { cache: 'no-store' })
            .then(res => res.json())
            .then(json => {
                if (json?.success && json.settings) {
                    setPriceSettings(json.settings)
                    try {
                        window.localStorage.setItem(PRICE_SETTINGS_STORAGE_KEY, JSON.stringify(json.settings))
                    } catch {}
                }
            })
            .catch(() => {})
    }, [])

    // Batch load commissions for drafts to calculate profit & suggested price in real time
    const loadCommissionsForDrafts = useCallback((items: DraftListing[]) => {
        const paths = Array.from(new Set(items.map(d => d.category_path?.trim()).filter(Boolean) as string[]))
        const uncachedPaths = paths.filter(p => {
            const norm = normalizeCommissionPath(p)
            return (
                categoryCommissionsRef.current[norm] === undefined &&
                categoryCommissionsRef.current[p] === undefined &&
                !inFlightCommissionKeysRef.current.has(norm)
            )
        })
        if (uncachedPaths.length === 0) return

        const normKeys = uncachedPaths.map(p => normalizeCommissionPath(p))
        normKeys.forEach(k => inFlightCommissionKeysRef.current.add(k))
        setLoadingCommissionKeys(prev => {
            const next = new Set(prev)
            normKeys.forEach(k => next.add(k))
            return next
        })

        fetch('/api/daraz/profit/category-commission', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paths: uncachedPaths })
        })
        .then(r => r.json())
        .then(json => {
            if (json.success) {
                if (json.commissions) {
                    const merged: Record<string, number> = {}
                    for (const [k, v] of Object.entries(json.commissions)) {
                        const rate = Number(v)
                        if (!Number.isNaN(rate)) {
                            merged[k] = rate
                            merged[normalizeCommissionPath(k)] = rate
                        }
                    }
                    categoryCommissionsRef.current = { ...categoryCommissionsRef.current, ...merged }
                    setCategoryCommissions(prev => ({ ...prev, ...merged }))
                }
                if (json.otherFees) setActiveOtherFees(json.otherFees)
            }
        })
        .catch(() => {})
        .finally(() => {
            normKeys.forEach(k => inFlightCommissionKeysRef.current.delete(k))
            setLoadingCommissionKeys(prev => {
                const next = new Set(prev)
                normKeys.forEach(k => next.delete(k))
                return next
            })
        })
    }, [])

    // ── Real-time Auto-Refresh when AI Connector (Claude / ChatGPT / Gemini) updates drafts ──
    useEffect(() => {
        const channel = supabase
            .channel('daraz-drafts-live-sync')
            .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'daraz_draft_listings' },
                (payload) => {
                    if (payload.eventType === 'DELETE' && payload.old?.id) {
                        setDrafts(prev => prev.filter(d => d.id !== payload.old.id))
                        return
                    }
                    // For INSERT or UPDATE from external AI connector, refresh draft list silently
                    fetch('/api/daraz/drafts', { cache: 'no-store' })
                        .then(r => r.ok ? r.json() : null)
                        .then(json => {
                            if (json?.success && Array.isArray(json.data)) {
                                setDrafts(json.data)
                                loadCommissionsForDrafts(json.data)
                            }
                        })
                        .catch(() => {})
                }
            )
            .subscribe()

        const handleWindowFocus = () => {
            if (viewMode === 'list') {
                fetch('/api/daraz/drafts', { cache: 'no-store' })
                    .then(r => r.ok ? r.json() : null)
                    .then(json => {
                        if (json?.success && Array.isArray(json.data)) {
                            setDrafts(json.data)
                            loadCommissionsForDrafts(json.data)
                        }
                    })
                    .catch(() => {})
            }
        }
        window.addEventListener('focus', handleWindowFocus)

        return () => {
            supabase.removeChannel(channel)
            window.removeEventListener('focus', handleWindowFocus)
        }
    }, [viewMode, loadCommissionsForDrafts])

    const fetchSuppliers = async () => {
        try {
            const { data, error } = await supabase
                .from('suppliers')
                .select('id, supplier_name')
                .eq('is_deleted', false)
                .order('supplier_name', { ascending: true })
            if (data) setSuppliers(data)
        } catch (err) {
            console.error('Failed to load suppliers:', err)
        }
    }

    const fetchStores = async () => {
        try {
            const res = await fetch('/api/daraz/stores', { cache: 'no-store' })
            if (!res.ok) return
            const json = await res.json().catch(() => null)
            if (json?.success && json.data) {
                setStores(json.data)
                // Only auto-select a seller store when the user is restricted to a single store.
                // Never silently default multi-store users to stores[0] (e.g. Cosmetic Shop).
                if (isStoreRestricted && json.data.length === 1) {
                    setSelectedStores([json.data[0].id])
                    setStoreFilter(json.data[0].id)
                }
            }
        } catch (err) {
            console.error('Failed to load stores:', err)
        }
    }

    useEffect(() => {
        if (isStoreRestricted && stores.length === 1) {
            setStoreFilter(stores[0].id)
            if (selectedStores.length === 0) {
                setSelectedStores([stores[0].id])
            }
        }
    }, [isStoreRestricted, stores])

    const fetchDrafts = async (retryArg?: any) => {
        const retryCount = typeof retryArg === 'number' ? retryArg : 0
        setDraftsLoading(true)
        try {
            const res = await fetch('/api/daraz/drafts', { cache: 'no-store' })
            if (res.ok) {
                const json = await res.json().catch(() => null)
                if (json?.success && Array.isArray(json.data)) {
                    setDrafts(json.data)
                    setCurrentPage(1)
                    loadCommissionsForDrafts(json.data)
                    return
                }
            }
            throw new Error('Drafts API response not OK')
        } catch (err: any) {
            // Direct client fallback to Supabase if Next API route is compiling, offline or aborted
            try {
                const { data, error } = await supabase
                    .from('daraz_draft_listings')
                    .select('*')
                    .order('created_at', { ascending: false })
                if (!error && Array.isArray(data)) {
                    setDrafts(data as DraftListing[])
                    setCurrentPage(1)
                    loadCommissionsForDrafts(data as DraftListing[])
                    return
                }
            } catch (fallbackErr) {
                // Ignore fallback error
            }

            if (retryCount < 1) {
                setTimeout(() => fetchDrafts(retryCount + 1), 600)
            } else {
                console.warn('[NewListingTab] Failed to load drafts after fallback:', err?.message || err)
            }
        } finally {
            setDraftsLoading(false)
        }
    }

    // Reactive watcher: automatically fetch category commission when category changes in edit/single form
    useEffect(() => {
        if (!categoryPath || !categoryPath.trim()) return
        ensureCategoryCommission(categoryPath)
    }, [categoryPath, ensureCategoryCommission])

    // Reactive watcher: automatically fetch category commission when category changes in Quick Category Modal
    useEffect(() => {
        if (!categoryModalDraft || !editCatPath || !editCatPath.trim()) return
        ensureCategoryCommission(editCatPath)
    }, [categoryModalDraft, editCatPath, ensureCategoryCommission])

    // ── Prefilled data from Products Tab ─────────────────────────────────────
    useEffect(() => {
        if (prefilledData) {
            setRawName(prefilledData.name || '')
            setCategoryId(prefilledData.primaryCategory || null)
            setImages(prefilledData.images || [])
            setDescription(prefilledData.attributes?.description || '')
            setHighlights(
                prefilledData.attributes?.short_description
                    ? prefilledData.attributes.short_description.replace(/<\/?[^>]+(>|$)/g, '').split('\n').filter(Boolean)
                    : ['']
            )
            const mainSku = prefilledData.skus?.[0] || {}
            const prefilledSpecialPrice = mainSku.special_price || (mainSku.price && mainSku.price > 200 ? mainSku.price - 200 : undefined)
            setSellingPrice(mainSku.price || 0)
            setSpecialPrice(prefilledSpecialPrice)
            setWeight(mainSku.package_weight || 0.2)
            setLength(mainSku.package_length || 10)
            setWidth(mainSku.package_width || 10)
            setHeight(mainSku.package_height || 10)
            setViewMode('add-single')
        }
    }, [prefilledData])

    // ── Variant SKU grid generation (preserves individual edits) ─────────────
    useEffect(() => {
        if (!hasVariants && variant1Values.length === 0 && variant2Values.length === 0) {
            setSkuRows([])
            return
        }

        const v1List = variant1Values.length > 0 ? variant1Values : ['']
        const v2List = variant2Values.length > 0 ? variant2Values : ['']

        if (variant1Values.length === 0 && variant2Values.length === 0) {
            setSkuRows([])
            return
        }

        setSkuRows(prevRows => {
            const existingMap = new Map<string, SkuRow>()
            prevRows.forEach(r => {
                const key = `${r.colorFamily || ''}__${r.size || ''}`
                existingMap.set(key, r)
            })

            const newRows: SkuRow[] = []
            const rawPrefix = (rawName || 'SKU').replace(/[^a-zA-Z0-9]/g, '-').substring(0, 10).toUpperCase()

            v1List.forEach(v1 => {
                v2List.forEach(v2 => {
                    if (v1 || v2) {
                        const key = `${v1}__${v2}`
                        const existing = existingMap.get(key)
                        const vImages = (v1 && variantImages[v1]?.length) ? variantImages[v1] : []
                        if (existing) {
                            newRows.push({
                                ...existing,
                                images: vImages
                            })
                        } else {
                            const skuParts = [rawPrefix, v1, v2].filter(Boolean)
                            newRows.push({
                                colorFamily: v1 || undefined,
                                size: v2 || undefined,
                                price: sellingPrice || 0,
                                specialPrice: specialPrice,
                                specialPriceFrom: specialPriceFrom,
                                specialPriceTo: specialPriceTo,
                                quantity: stock || 100,
                                sellerSku: skuParts.join('-'),
                                freeItems: '',
                                available: true,
                                images: vImages
                            })
                        }
                    }
                })
            })
            return newRows
        })
    }, [hasVariants, variant1Values, variant2Values, variantImages])

    // Update variant names when category saleProps change
    useEffect(() => {
        if (saleProps && saleProps.length > 0) {
            if (saleProps[0]?.label || saleProps[0]?.name) {
                setVariant1Name(saleProps[0].label || saleProps[0].name)
            }
            if (saleProps.length > 1 && (saleProps[1]?.label || saleProps[1]?.name)) {
                setVariant2Name(saleProps[1].label || saleProps[1].name)
            }
        }
    }, [saleProps])

    const DARAZ_STANDARD_COLORS = [
        'Black', 'White', 'Red', 'Blue', 'Green', 'Yellow', 'Pink', 'Purple',
        'Orange', 'Brown', 'Grey', 'Gold', 'Silver', 'Multicolor', 'Beige',
        'Navy Blue', 'Maroon', 'Teal', 'Bronze', 'Copper', 'Rose Gold', 'Khaki'
    ]

    const DARAZ_STANDARD_SIZES = [
        'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', 'Free Size', 'One Size',
        '28', '30', '32', '34', '36', '38', '40', '42', '44'
    ]

    const availableV1Options = useMemo(() => {
        if (saleProps && saleProps[0]?.options && saleProps[0].options.length > 0) {
            return saleProps[0].options.map((o: any) => o.name)
        }
        return DARAZ_STANDARD_COLORS
    }, [saleProps])

    const availableV2Options = useMemo(() => {
        if (saleProps && saleProps.length > 1 && saleProps[1]?.options && saleProps[1].options.length > 0) {
            return saleProps[1].options.map((o: any) => o.name)
        }
        return DARAZ_STANDARD_SIZES
    }, [saleProps])

    const handleBatchApply = () => {
        setSkuRows(prev => prev.map(row => ({
            ...row,
            price: batchPrice ? Number(batchPrice) : row.price,
            specialPrice: batchSpecialPrice !== '' ? Number(batchSpecialPrice) : row.specialPrice,
            quantity: batchStock ? Number(batchStock) : row.quantity
        })))
    }

    const handleVariantImageUpload = async (variantVal: string, file: File) => {
        try {
            const url = await uploadImageToSupabase(file)
            const currentImages = variantImages[variantVal] || []
            const next = { ...variantImages, [variantVal]: [...currentImages, url] }
            setVariantImages(next)
            setSkuRows(prev => prev.map(row => {
                if (row.colorFamily === variantVal) {
                    return { ...row, images: [...(row.images || []), url] }
                }
                return row
            }))
        } catch (err: any) {
            alert('Failed to upload variant image: ' + err.message)
        }
    }

    const handleRemoveVariantImage = (variantVal: string, imgIdx: number) => {
        const current = variantImages[variantVal] || []
        const updated = current.filter((_, i) => i !== imgIdx)
        const next = { ...variantImages, [variantVal]: updated }
        setVariantImages(next)
        setSkuRows(prev => prev.map(row => {
            if (row.colorFamily === variantVal) {
                return { ...row, images: updated }
            }
            return row
        }))
    }

    // Ensure brand always defaults to "No Brand" without wiping saved optional specs (like Model)
    // or extra/legacy attributes that the user needs to view, edit, or delete.
    useEffect(() => {
        if (attributesSchema.length === 0) return

        setDynamicAttributes(prev => {
            if (prev.brand && String(prev.brand).trim()) {
                return prev
            }
            return { ...prev, brand: 'No Brand' }
        })
    }, [attributesSchema])

    // ── Quick Modal Handlers (Desktop Card Improvements) ───────────────────
    const handleModalDesktopUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        if (!e.target.files || e.target.files.length === 0) return
        const files = Array.from(e.target.files)
        setImageModalUploading(true)
        try {
            const remaining = 8 - modalImages.length
            if (remaining <= 0) {
                alert('Maximum 8 photos allowed per product.')
                return
            }
            const filesToUpload = files.slice(0, remaining)
            const urls = await Promise.all(filesToUpload.map(f => uploadImageToSupabase(f)))
            setModalImages(prev => [...prev, ...urls].slice(0, 8))
        } catch (err: any) {
            alert('Upload failed: ' + err.message)
        } finally {
            setImageModalUploading(false)
            e.target.value = ''
        }
    }

    const handleSaveModalImages = async () => {
        if (!imageModalDraft) return
        setImageModalSaving(true)
        try {
            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: imageModalDraft.id,
                    images: modalImages
                })
            })
            const json = await res.json()
            if (!res.ok || json.error) throw new Error(json.error || 'Failed to update images')

            setDrafts(prev => prev.map(d => d.id === imageModalDraft.id
                ? { ...d, images: modalImages, ...(json.data?.attributes ? { attributes: json.data.attributes } : {}) }
                : d
            ))
            setImageModalDraft(null)
        } catch (err: any) {
            alert('Failed to save photos: ' + err.message)
        } finally {
            setImageModalSaving(false)
        }
    }

    const handleDownloadModalImage = async (url: string, index: number) => {
        setDownloadingIndices(prev => new Set(prev).add(index))
        try {
            let blob: Blob | null = null

            // 1. Try direct CORS fetch
            try {
                const res = await fetch(url, { mode: 'cors' })
                if (res.ok) {
                    blob = await res.blob()
                }
            } catch (fetchErr) {
                console.warn('[ImageDownload] Direct fetch failed, trying proxy fallback:', fetchErr)
            }

            // 2. Fallback to image-proxy if direct fetch failed
            if (!blob) {
                try {
                    const proxyUrl = `/api/daraz/image-proxy?url=${encodeURIComponent(url)}`
                    const res = await fetch(proxyUrl)
                    if (res.ok) {
                        blob = await res.blob()
                    }
                } catch (proxyErr) {
                    console.warn('[ImageDownload] Proxy fetch failed:', proxyErr)
                }
            }

            // Determine file extension and sanitize filename
            let ext = 'jpg'
            if (blob) {
                if (blob.type.includes('png')) ext = 'png'
                else if (blob.type.includes('webp')) ext = 'webp'
                else if (blob.type.includes('gif')) ext = 'gif'
                else if (blob.type.includes('jpeg')) ext = 'jpg'
            } else {
                const cleanUrl = url.split('?')[0].split('#')[0]
                const match = cleanUrl.match(/\.([a-zA-Z0-9]+)$/)
                if (match && match[1]) ext = match[1].toLowerCase()
            }

            const rawTitle = imageModalDraft?.title || imageModalDraft?.raw_name || 'daraz_product'
            const safeTitle = rawTitle.replace(/[/\\?%*:|"<>]/g, '_').trim().slice(0, 50) || 'product'
            const filename = `${safeTitle}-photo-${index + 1}.${ext}`

            if (blob) {
                const objectUrl = window.URL.createObjectURL(blob)
                const a = document.createElement('a')
                a.href = objectUrl
                a.download = filename
                document.body.appendChild(a)
                a.click()
                document.body.removeChild(a)
                setTimeout(() => window.URL.revokeObjectURL(objectUrl), 1500)
            } else {
                // 3. Fallback: direct anchor download or open
                const a = document.createElement('a')
                a.href = url
                a.target = '_blank'
                a.rel = 'noopener noreferrer'
                a.download = filename
                document.body.appendChild(a)
                a.click()
                document.body.removeChild(a)
            }
        } catch (err: any) {
            console.error('Failed to download image:', err)
            alert('Failed to download image: ' + (err.message || 'Unknown error'))
        } finally {
            setDownloadingIndices(prev => {
                const next = new Set(prev)
                next.delete(index)
                return next
            })
        }
    }

    const handleDownloadAllImages = async () => {
        if (!modalImages || modalImages.length === 0) return
        setIsDownloadingAll(true)
        for (let i = 0; i < modalImages.length; i++) {
            await handleDownloadModalImage(modalImages[i], i)
            if (i < modalImages.length - 1) {
                await new Promise(r => setTimeout(r, 350))
            }
        }
        setIsDownloadingAll(false)
    }

    const handleOpenCategoryModal = (draft: DraftListing) => {
        setCategoryModalDraft(draft)
        setEditCatId(draft.category_id || null)
        setEditCatPath(draft.category_path || '')
        setEditAttributes({ ...(draft.attributes || {}) })
        setEditDeletedAttrKeys([])
    }

    const handleSaveCategoryModal = async () => {
        if (!categoryModalDraft) return
        setCategoryModalSaving(true)
        try {
            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: categoryModalDraft.id,
                    category_id: editCatId,
                    category_path: editCatPath,
                    attributes: editAttributes,
                    ...(editDeletedAttrKeys.length > 0 ? { deleted_attribute_keys: editDeletedAttrKeys } : {})
                })
            })
            const json = await res.json()
            if (!res.ok || json.error) throw new Error(json.error || 'Failed to update category')

            const fallbackAttrs: Record<string, any> = { ...(categoryModalDraft.attributes || {}), ...editAttributes }
            editDeletedAttrKeys.forEach(k => { delete fallbackAttrs[k] })
            const savedAttrs = json.data?.attributes || fallbackAttrs

            setDrafts(prev => prev.map(d => d.id === categoryModalDraft.id ? {
                ...d,
                category_id: editCatId || undefined,
                category_path: editCatPath,
                attributes: savedAttrs
            } : d))
            if (viewModalDraft?.id === categoryModalDraft.id) {
                setViewModalDraft(prev => prev ? {
                    ...prev,
                    category_id: editCatId || undefined,
                    category_path: editCatPath,
                    attributes: savedAttrs
                } : null)
            }
            ensureCategoryCommission(editCatPath)
            setCategoryModalDraft(null)
            setEditDeletedAttrKeys([])
        } catch (err: any) {
            alert('Failed to save category & specifications: ' + err.message)
        } finally {
            setCategoryModalSaving(false)
        }
    }

    const handleOpenPriceModal = (draft: DraftListing) => {
        setPriceModalDraft(draft)
        setEditRegularPrice(draft.price !== undefined && draft.price !== null ? String(draft.price) : '')
        setEditSpecialPrice(draft.special_price !== undefined && draft.special_price !== null ? String(draft.special_price) : '')
        ensureCategoryCommission(draft.category_path)
    }

    const handleSavePriceModal = async () => {
        if (!priceModalDraft) return
        const regPrice = editRegularPrice.trim() ? Number(editRegularPrice) : null
        const specPrice = editSpecialPrice.trim() ? Number(editSpecialPrice) : null

        setPriceModalSaving(true)
        try {
            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: priceModalDraft.id,
                    price: regPrice,
                    special_price: specPrice
                })
            })
            const json = await res.json()
            if (!res.ok || json.error) throw new Error(json.error || 'Failed to update price')

            setDrafts(prev => prev.map(d => d.id === priceModalDraft.id ? {
                ...d,
                price: regPrice !== null ? regPrice : undefined,
                special_price: specPrice !== null ? specPrice : undefined
            } : d))
            setPriceModalDraft(null)
        } catch (err: any) {
            alert('Failed to save price: ' + err.message)
        } finally {
            setPriceModalSaving(false)
        }
    }

    const handleOpenStoreModal = (draft: DraftListing) => {
        setStoreModalDraft(draft)
        setEditSelectedStores(Array.isArray(draft.target_stores) ? [...draft.target_stores] : [])
    }

    const handleSaveStoreModal = async () => {
        if (!storeModalDraft) return
        setStoreModalSaving(true)
        try {
            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: storeModalDraft.id,
                    target_stores: editSelectedStores
                })
            })
            const json = await res.json()
            if (!res.ok || json.error) throw new Error(json.error || 'Failed to update seller accounts')

            setDrafts(prev => prev.map(d => d.id === storeModalDraft.id ? {
                ...d,
                target_stores: editSelectedStores
            } : d))
            setStoreModalDraft(null)
        } catch (err: any) {
            alert('Failed to save seller accounts: ' + err.message)
        } finally {
            setStoreModalSaving(false)
        }
    }

    // Close publish & action dropdowns on outside click
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            const target = e.target as HTMLElement
            if (!target.closest('[data-dropdown-container]')) {
                setPublishDropdownId(null)
                setActiveDropdownId(null)
            }
        }
        document.addEventListener('mousedown', handleClickOutside)
        return () => document.removeEventListener('mousedown', handleClickOutside)
    }, [])

    // ── Already Pushed Modal Handlers ───────────────────────────────────────
    const openAlreadyPushedModal = (draft: DraftListing) => {
        setAlreadyPushedModalDraft(draft)
        setAlreadyPushedRawName(draft.raw_name || draft.title || '')
        
        let initialMappings: Array<{ sellerAccount: string; sellerSku: string }> = []
        if (Array.isArray(draft.target_stores) && draft.target_stores.length > 0) {
            initialMappings = draft.target_stores.map(stId => {
                const stObj = stores.find(s => s.id === stId || s.seller_account?.toLowerCase() === stId.toLowerCase())
                return {
                    sellerAccount: stObj ? stObj.seller_account : (stores[0]?.seller_account || ''),
                    sellerSku: ''
                }
            })
        }
        if (initialMappings.length === 0) {
            initialMappings = [{ sellerAccount: stores[0]?.seller_account || '', sellerSku: '' }]
        }
        setAlreadyPushedMappings(initialMappings.slice(0, 4))
    }

    const handleAddMappingRow = () => {
        if (alreadyPushedMappings.length >= 4) return
        const usedAccounts = new Set(alreadyPushedMappings.map(m => m.sellerAccount))
        const nextStore = stores.find(s => !usedAccounts.has(s.seller_account)) || stores[0]
        setAlreadyPushedMappings(prev => [...prev, { sellerAccount: nextStore?.seller_account || '', sellerSku: '' }])
    }

    const handleRemoveMappingRow = (idx: number) => {
        if (alreadyPushedMappings.length <= 1) return
        setAlreadyPushedMappings(prev => prev.filter((_, i) => i !== idx))
    }

    const handleMappingAccountChange = (idx: number, newAccount: string) => {
        setAlreadyPushedMappings(prev => prev.map((m, i) => i === idx ? { ...m, sellerAccount: newAccount } : m))
    }

    const handleMappingSkuChange = (idx: number, newSku: string) => {
        setAlreadyPushedMappings(prev => prev.map((m, i) => i === idx ? { ...m, sellerSku: newSku } : m))
    }

    const handleSaveAlreadyPushed = async (skipInventory: boolean) => {
        if (!alreadyPushedModalDraft) return

        if (!skipInventory) {
            if (!alreadyPushedRawName.trim()) {
                return alert('Please provide the Product Raw Name to add to inventory')
            }
            const valid = alreadyPushedMappings.filter(m => m.sellerAccount && m.sellerSku.trim())
            if (valid.length === 0) {
                return alert('Please enter at least one Seller SKU, or click "Skip (Don\'t Add to Inventory)" if you do not want to add it to inventory.')
            }
        }

        setAlreadyPushedSubmitting(true)
        try {
            const res = await fetch('/api/daraz/products/already-pushed', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    draftId: alreadyPushedModalDraft.id,
                    skipInventory,
                    rawName: alreadyPushedRawName.trim(),
                    mappings: alreadyPushedMappings.filter(m => m.sellerAccount && m.sellerSku.trim())
                })
            })
            const result = await res.json()
            if (!res.ok || !result.success) {
                throw new Error(result.error || 'Failed to update listing')
            }

            // Update local state: mark status as 'pushed'
            setDrafts(prev => prev.map(d => d.id === alreadyPushedModalDraft.id ? {
                ...d,
                status: 'pushed',
                error: undefined
            } : d))

            setAlreadyPushedModalDraft(null)

            alert(skipInventory
                ? 'Listing marked as Pushed (skipped adding to inventory list).'
                : `Success! Product "${alreadyPushedRawName.trim()}" has been saved to your inventory list and marked as Pushed.`
            )
        } catch (err: any) {
            alert('Error: ' + err.message)
        } finally {
            setAlreadyPushedSubmitting(false)
        }
    }

    // ── Compress (1200px max, 82% JPEG) & upload to Supabase Storage ─────────
    const uploadImageToSupabase = async (file: File): Promise<string> => {
        const compressedBlob = await compressImageForUpload(file, { maxDimension: 1200, quality: 0.82 })
        const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.jpg`
        const { error } = await supabase.storage
            .from('mobile-captures')
            .upload(fileName, compressedBlob, { contentType: 'image/jpeg', upsert: false })
        if (error) throw new Error(error.message)
        const { data: { publicUrl } } = supabase.storage.from('mobile-captures').getPublicUrl(fileName)
        return publicUrl
    }

    const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        if (!e.target.files || e.target.files.length === 0) return
        const files = Array.from(e.target.files)
        setUploadingImage(true)
        try {
            const remaining = 8 - images.length
            if (remaining <= 0) {
                alert('Maximum 8 photos allowed per product.')
                return
            }
            const filesToUpload = files.slice(0, remaining)
            const urls = await Promise.all(filesToUpload.map(f => uploadImageToSupabase(f)))
            const updated = [...images, ...urls].slice(0, 8)
            setImages(updated)
            // If editing a draft, patch images
            if (editingDraftId) {
                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: editingDraftId, images: updated })
                })
            }
        } catch (err: any) {
            alert('Upload failed: ' + err.message)
        } finally {
            setUploadingImage(false)
            e.target.value = ''
        }
    }

    const removeImage = (idx: number) => {
        const updated = images.filter((_, i) => i !== idx)
        setImages(updated)
        if (editingDraftId) {
            patchDraft({ images: updated })
        }
    }

    // ── Clipboard Copy & Paste Image Support (Ctrl+V & 1-Click Paste Buttons) ──
    const [pastingDraftId, setPastingDraftId] = useState<string | null>(null)
    const [pastedSuccessId, setPastedSuccessId] = useState<string | null>(null)
    const [hoveredDraftId, setHoveredDraftId] = useState<string | null>(null)

    const extractImageFilesFromClipboardApi = async (): Promise<File[]> => {
        if (!navigator.clipboard || !navigator.clipboard.read) {
            throw new Error('Clipboard read API not available. Press Ctrl+V directly instead.')
        }
        const clipboardItems = await navigator.clipboard.read()
        const files: File[] = []
        for (const item of clipboardItems) {
            const imgType = item.types.find(t => t.startsWith('image/'))
            if (imgType) {
                const blob = await item.getType(imgType)
                const ext = imgType.split('/')[1] || 'png'
                files.push(new File([blob], `pasted-image-${Date.now()}.${ext}`, { type: imgType }))
            }
        }
        return files
    }

    const handlePasteToDraftRow = async (draft: DraftListing, replaceOld: boolean = false, explicitFiles?: File[]) => {
        setPastingDraftId(draft.id)
        try {
            const files = explicitFiles && explicitFiles.length > 0
                ? explicitFiles
                : await extractImageFilesFromClipboardApi()

            if (files.length === 0) {
                alert('No image found in clipboard! Right-click an image in Gemini or ChatGPT and click "Copy image" first.')
                return
            }

            const urls = await Promise.all(files.slice(0, 8).map(f => uploadImageToSupabase(f)))
            const existing = Array.isArray(draft.images) ? draft.images : []
            // If replaceOld is true, or if the draft only has 1 raw mobile_capture image, replace it or put new image first as Primary Cover
            const updatedImages = replaceOld
                ? urls.slice(0, 8)
                : [...urls, ...existing].slice(0, 8)

            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: draft.id, images: updatedImages })
            })
            if (!res.ok) throw new Error('Failed to save pasted image to draft')

            setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, images: updatedImages } : d))
            setPastedSuccessId(draft.id)
            setTimeout(() => setPastedSuccessId(null), 2200)
        } catch (err: any) {
            alert('Paste image failed: ' + (err.message || 'Copy an image to your clipboard first.'))
        } finally {
            setPastingDraftId(null)
        }
    }

    const handlePasteToImageModal = async (replaceOld: boolean = false, explicitFiles?: File[]) => {
        if (!imageModalDraft) return
        setImageModalUploading(true)
        try {
            const files = explicitFiles && explicitFiles.length > 0
                ? explicitFiles
                : await extractImageFilesFromClipboardApi()

            if (files.length === 0) {
                alert('No image found in clipboard! Right-click an image in Gemini or ChatGPT and click "Copy image" first.')
                return
            }

            const urls = await Promise.all(files.slice(0, 8).map(f => uploadImageToSupabase(f)))
            setModalImages(prev => replaceOld ? urls.slice(0, 8) : [...urls, ...prev].slice(0, 8))
        } catch (err: any) {
            alert('Paste image failed: ' + (err.message || 'Copy an image to your clipboard first.'))
        } finally {
            setImageModalUploading(false)
        }
    }

    const handlePasteToEditForm = async (replaceOld: boolean = false, explicitFiles?: File[]) => {
        setUploadingImage(true)
        try {
            const files = explicitFiles && explicitFiles.length > 0
                ? explicitFiles
                : await extractImageFilesFromClipboardApi()

            if (files.length === 0) {
                alert('No image found in clipboard! Right-click an image in Gemini or ChatGPT and click "Copy image" first.')
                return
            }

            const urls = await Promise.all(files.slice(0, 8).map(f => uploadImageToSupabase(f)))
            const updated = replaceOld ? urls.slice(0, 8) : [...urls, ...images].slice(0, 8)
            setImages(updated)
            if (editingDraftId) {
                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: editingDraftId, images: updated })
                })
                setDrafts(prev => prev.map(d => d.id === editingDraftId ? { ...d, images: updated } : d))
            }
        } catch (err: any) {
            alert('Paste image failed: ' + (err.message || 'Copy an image to your clipboard first.'))
        } finally {
            setUploadingImage(false)
        }
    }

    // Global Ctrl+V listener for pasting copied images anywhere in NewListingTab
    useEffect(() => {
        const handleGlobalPaste = (e: ClipboardEvent) => {
            const items = e.clipboardData?.items
            if (!items) return

            const imageFiles: File[] = []
            for (let i = 0; i < items.length; i++) {
                const item = items[i]
                if (item.type.startsWith('image/')) {
                    const file = item.getAsFile()
                    if (file) imageFiles.push(file)
                }
            }

            if (imageFiles.length === 0) return // Normal text paste — let browser handle it

            e.preventDefault()

            if (imageModalDraft) {
                handlePasteToImageModal(false, imageFiles)
            } else if (viewMode === 'add-single' || viewMode === 'edit-single') {
                handlePasteToEditForm(false, imageFiles)
            } else if (viewMode === 'list' && hoveredDraftId) {
                const targetDraft = drafts.find(d => d.id === hoveredDraftId)
                if (targetDraft) {
                    handlePasteToDraftRow(targetDraft, false, imageFiles)
                }
            }
        }

        window.addEventListener('paste', handleGlobalPaste)
        return () => window.removeEventListener('paste', handleGlobalPaste)
    }, [imageModalDraft, viewMode, hoveredDraftId, drafts, images, editingDraftId])

    // ── Auto-save draft on raw name blur ─────────────────────────────────────
    const handleRawNameBlur = async () => {
        if (!rawName.trim() || editingDraftId) return
        setSavingDraft(true)
        try {
            const res = await fetch('/api/daraz/drafts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    raw_name: rawName.trim(),
                    product_link: singleProductLink.trim() || undefined,
                    target_stores: selectedStores,
                    images,
                    category_id: categoryId || null,
                    category_path: categoryPath || '',
                    attributes: dynamicAttributes || {},
                    price: sellingPrice || null,
                    supplier_id: selectedSupplierId || null,
                    wholesale_price: wholesalePrice || null,
                    campaign_price: campaignPrice || null,
                    mega_campaign_price: megaCampaignPrice || null,
                    mrp_price: mrpPrice || null,
                    status: 'draft'
                })
            })
            const json = await res.json()
            if (json.success && json.data?.id) {
                setEditingDraftId(json.data.id)
                // Refresh draft list in background
                fetchDrafts()
            }
        } catch (err) {
            console.error('Auto-save failed:', err)
        } finally {
            setSavingDraft(false)
        }
    }

    // ── Save/patch draft field ────────────────────────────────────────────────
    const patchDraft = useCallback(async (fields: Partial<DraftListing> & { deleted_attribute_keys?: string[] }) => {
        if (!editingDraftId) return
        try {
            const res = await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: editingDraftId, ...fields })
            })
            const json = await res.json().catch(() => null)
            if (res.ok && json?.success && json.data) {
                setDrafts(prev => prev.map(d => d.id === editingDraftId ? { ...d, ...json.data } : d))
            }
        } catch (err) {
            console.error('Patch draft failed:', err)
        }
    }, [editingDraftId])

    // ── AI Studio Handlers ──────────────────────────────────────────────────
    const handleOpenAiStudioForDraft = (draft: DraftListing) => {
        setAiStudioDraft(draft)
        setAiStudioContext('draft-row')
        setIsAiStudioOpen(true)
    }

    const handleOpenAiStudioFromGallery = () => {
        if (!imageModalDraft) return
        setAiStudioDraft(imageModalDraft)
        setAiStudioContext('gallery-modal')
        setIsAiStudioOpen(true)
    }

    const handleOpenAiStudioFromEditForm = () => {
        const primaryTitle = Object.values(titlesPerStore)[0] || titlesPerStore['__manual__'] || rawName || 'Product'
        const virtualDraft: DraftListing = {
            id: editingDraftId || 'edit-form-current',
            raw_name: rawName || 'Product',
            title: primaryTitle,
            images: images || [],
            target_stores: selectedStores || [],
            status: 'draft',
            category_path: categoryPath || '',
            price: sellingPrice || undefined
        }
        setAiStudioDraft(virtualDraft)
        setAiStudioContext('edit-form')
        setIsAiStudioOpen(true)
    }

    const handleApplyStudioImages = async (appliedUrls: string[], mode: 'replace' | 'append') => {
        if (!appliedUrls || appliedUrls.length === 0) return

        if (aiStudioContext === 'draft-row') {
            const targetDraft = aiStudioDraft
            if (!targetDraft) return
            const currentImgs = targetDraft.images || []
            const newImages = mode === 'replace'
                ? appliedUrls
                : [...appliedUrls, ...currentImgs].slice(0, 8)

            try {
                const res = await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: targetDraft.id, images: newImages })
                })
                const json = await res.json()
                if (!res.ok || json.error) throw new Error(json.error || 'Failed to update draft images')

                setDrafts(prev => prev.map(d => d.id === targetDraft.id ? { ...d, images: newImages } : d))
            } catch (err: any) {
                console.error('[AIStudio] Failed to save draft images:', err)
                alert('Failed to save images: ' + err.message)
            }
        } else if (aiStudioContext === 'gallery-modal') {
            const currentModalImgs = modalImages || []
            const newImages = mode === 'replace'
                ? appliedUrls
                : [...appliedUrls, ...currentModalImgs].slice(0, 8)

            setModalImages(newImages)
            if (imageModalDraft) {
                try {
                    const res = await fetch('/api/daraz/drafts', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ id: imageModalDraft.id, images: newImages })
                    })
                    const json = await res.json()
                    if (!res.ok || json.error) throw new Error(json.error || 'Failed to update draft images')

                    setDrafts(prev => prev.map(d => d.id === imageModalDraft.id ? { ...d, images: newImages } : d))
                } catch (err: any) {
                    console.error('[AIStudio] Failed to save gallery modal images:', err)
                    alert('Failed to save images: ' + err.message)
                }
            }
        } else if (aiStudioContext === 'edit-form') {
            const currentImgs = images || []
            const newImages = mode === 'replace'
                ? appliedUrls
                : [...appliedUrls, ...currentImgs].slice(0, 8)

            setImages(newImages)
            if (editingDraftId) {
                patchDraft({ images: newImages })
            }
        }
    }

    const [draftSavedSuccess, setDraftSavedSuccess] = useState(false)

    // ── Save full form as draft ──────────────────────────────────────────────
    const handleSaveAsDraft = async () => {
        const effectiveRawName = rawName.trim() || (singleProductLink.trim() ? `[Link] ${singleProductLink.trim().slice(0, 40)}` : (images.length > 0 ? `[Image Only] ${new Date().toLocaleDateString()}` : ''))
        if (!effectiveRawName) {
            return alert('Please enter a Product Name, paste a Competitor Link, or upload an Image to save as draft')
        }
        setSavingDraft(true)
        try {
            const primaryTitle = Object.values(titlesPerStore)[0] || titlesPerStore['__manual__'] || (rawName.trim() || effectiveRawName)
            const primaryDesc = Object.values(descriptionsPerStore)[0] || description || ''
            const primaryHighlightsRaw = Object.values(highlightsPerStore)[0] || highlights
            const cleanHighlights = (Array.isArray(primaryHighlightsRaw) ? primaryHighlightsRaw : highlights)
                .filter(h => h.trim().length > 0)
                .map(h => h.replace(/^[•\-\*\s]+/, '').trim())
                .filter(Boolean)

            const cleanedHighlightsPerStore: Record<string, string[]> = {}
            Object.entries(highlightsPerStore).forEach(([sid, arr]) => {
                if (Array.isArray(arr)) {
                    const cleaned = arr.map(h => h.replace(/^[•\-\*\s]+/, '').trim()).filter(Boolean)
                    if (cleaned.length > 0) cleanedHighlightsPerStore[sid] = cleaned
                }
            })

            const existingDraftObj = editingDraftId ? drafts.find(d => d.id === editingDraftId) : null
            const isReadyNow = Boolean(categoryId && primaryDesc?.trim() && cleanHighlights.length > 0 && (images?.length || 0) > 0)
            const nextStatus = existingDraftObj?.status === 'pushed'
                ? 'pushed'
                : (isReadyNow ? 'generated' : (existingDraftObj?.status || 'draft'))

            const mergedDraftAttributes: Record<string, any> = {
                ...(existingDraftObj?.attributes || {}),
                ...(dynamicAttributes || {}),
                descriptions_per_store: descriptionsPerStore,
                highlights_per_store: cleanedHighlightsPerStore,
                ...(hasVariants ? {
                    has_variants: true,
                    variant1_name: variant1Name,
                    variant1_values: variant1Values,
                    variant2_name: variant2Name,
                    variant2_values: variant2Values,
                    sku_rows: skuRows,
                    variant_images: variantImages,
                    add_variant_images: addVariantImages
                } : {
                    has_variants: false,
                    color_family: singleColorFamily,
                    size: singleSize,
                    stock: stock
                })
            }
            if (deletedAttrKeys.length > 0) {
                deletedAttrKeys.forEach(k => { delete mergedDraftAttributes[k] })
            }

            const draftPayload: any = {
                raw_name: effectiveRawName,
                product_link: singleProductLink.trim() || undefined,
                title: primaryTitle,
                titles_per_store: titlesPerStore,
                description: primaryDesc,
                highlights: cleanHighlights,
                category_id: categoryId || null,
                category_path: categoryPath || '',
                images: images || [],
                attributes: mergedDraftAttributes,
                ...(deletedAttrKeys.length > 0 ? { deleted_attribute_keys: deletedAttrKeys } : {}),
                target_stores: selectedStores || [],
                price: (hasVariants && skuRows.length > 0) ? (Number(skuRows[0]?.price) || sellingPrice || null) : (sellingPrice || null),
                special_price: (hasVariants && skuRows.length > 0) ? (Number(skuRows[0]?.specialPrice) || specialPrice || null) : (specialPrice || null),
                special_price_from: specialPriceFrom || null,
                special_price_to: specialPriceTo || null,
                weight: weight || 0.2,
                pkg_length: length || 10,
                pkg_width: width || 10,
                pkg_height: height || 10,
                supplier_id: selectedSupplierId || null,
                wholesale_price: wholesalePrice || null,
                campaign_price: campaignPrice || null,
                mega_campaign_price: megaCampaignPrice || null,
                mrp_price: mrpPrice || null,
                status: nextStatus
            }

            if (editingDraftId) {
                const res = await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: editingDraftId, ...draftPayload })
                })
                const json = await res.json()
                if (!json.success) throw new Error(json.error || 'Failed to update draft')
            } else {
                const res = await fetch('/api/daraz/drafts', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(draftPayload)
                })
                const json = await res.json()
                if (!json.success) throw new Error(json.error || 'Failed to create draft')
                if (json.data?.id) {
                    setEditingDraftId(json.data.id)
                }
            }

            setDraftSavedSuccess(true)
            await fetchDrafts()
            setTimeout(() => {
                handleBackToList()
            }, 600)
            setTimeout(() => setDraftSavedSuccess(false), 3200)
        } catch (err: any) {
            console.error('Save as draft failed:', err)
            alert('Failed to save draft: ' + err.message)
        } finally {
            setSavingDraft(false)
        }
    }

    // ── Single AI Generation ──────────────────────────────────────────────────
    const handleAIGenerate = async () => {
        const hasImage = images.length > 0
        if (!rawName.trim() && !hasImage) return alert('Please enter a product name or upload an image first')
        setGenerating(true)

        // Mark draft as generating
        if (editingDraftId) {
            await patchDraft({ status: 'generating' })
        }

        try {
            // Get store names for per-store title generation (keep stores unassigned if none selected yet)
            const storeNames = selectedStores.length > 0
                ? selectedStores.map(id => stores.find(s => s.id === id)?.seller_account || id)
                : ['Default Store']

            const effectiveName = rawName.trim() || 'Product from uploaded image'

            const res = await fetch('/api/daraz/products/ai-generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    productName: effectiveName,
                    price: sellingPrice || 500,
                    imageUrl: images[0] || null,
                    imageUrls: images,
                    storeNames,
                    categoryPath: categoryPath || 'General',
                    attributesSchema,
                    model: aiModel
                })
            })
            const data = await res.json()

            if (!data.success) {
                throw new Error(data.error || 'AI generation failed')
            }

            // ── Apply generated content ──────────────────────────────────────
            // 1. Per-store titles, descriptions & highlights
            const { newTitles: newTitlesPerStore, newDescriptions: newDescriptionsPerStore, newHighlights: newHighlightsPerStore } =
                mapAiPerStoreFields(data, selectedStores, rawName)
            const aiFallbackTitle = (data.titles && typeof data.titles === 'object'
                ? Object.values(data.titles).find(v => typeof v === 'string' && v.trim())
                : null) as string | null
            const resolvedPrimaryTitle = Object.values(newTitlesPerStore)[0] || aiFallbackTitle || rawName
            if (selectedStores.length === 0 && resolvedPrimaryTitle) {
                newTitlesPerStore['__manual__'] = resolvedPrimaryTitle
            }
            setTitlesPerStore(newTitlesPerStore)
            setDescriptionsPerStore(newDescriptionsPerStore)
            setHighlightsPerStore(newHighlightsPerStore)
            setIsAiGeneratedTitle(true)
            if (selectedStores.length > 0) {
                setActiveTitleStoreId(selectedStores[0])
            }

            // 2. Description (fallback / primary)
            if (data.description) setDescription(data.description)

            // 3. Highlights (8-10 points)
            if (data.highlights && data.highlights.length > 0) {
                setHighlights(data.highlights)
            }

            // 4. Attributes (with brand forced to No Brand)
            if (data.attributes) {
                data.attributes.brand = 'No Brand'
                setDynamicAttributes(prev => ({ ...prev, ...data.attributes }))
            }

            // 5. Auto-select category from AI suggestion
            const resolvedCatPath = data.category_suggestion || categoryPath
            if (data.category_suggestion) {
                setAiCategorySuggestion(data.category_suggestion)
                setCategoryPath(data.category_suggestion)
            }
            if (data.category_id) {
                setCategoryId(data.category_id)
            }

            // 6. Auto-calculate Sales Price if wholesale price & category exist
            // Formula: (Wholesale * 1.2) / (1 - Total Commission %)
            const autoSalesPrice = await computeAutoSalesPriceForAi(wholesalePrice, resolvedCatPath)
            const nextListedPrice = autoSalesPrice
                ? ((!sellingPrice || sellingPrice < autoSalesPrice) ? Math.round(autoSalesPrice * 1.25) : sellingPrice)
                : sellingPrice
            if (autoSalesPrice) {
                setSpecialPrice(autoSalesPrice)
                if (nextListedPrice && nextListedPrice !== sellingPrice) {
                    setSellingPrice(nextListedPrice)
                }
            }

            // ── Save generated content to DB ──────────────────────────────────
            if (editingDraftId) {
                await patchDraft({
                    title: resolvedPrimaryTitle,
                    titles_per_store: newTitlesPerStore as any,
                    description: data.description || '',
                    highlights: data.highlights || [],
                    attributes: {
                        ...(data.attributes || {}),
                        brand: 'No Brand',
                        descriptions_per_store: newDescriptionsPerStore,
                        highlights_per_store: newHighlightsPerStore
                    },
                    category_id: data.category_id || null,
                    category_path: resolvedCatPath,
                    ...(autoSalesPrice ? { special_price: autoSalesPrice, price: nextListedPrice } : {}),
                    status: 'generated'
                })
                fetchDrafts()
            }

        } catch (err: any) {
            alert('AI Generation error: ' + err.message)
            if (editingDraftId) {
                await patchDraft({ status: 'failed', error: err.message })
            }
        } finally {
            setGenerating(false)
        }
    }

    const handleSingleGenerate = async (draft: DraftListing) => {
        const hasImage = draft.images && draft.images.length > 0
        const isImageOnly = !draft.raw_name?.trim() || draft.raw_name.startsWith('[Image Only]')
        const effectiveName = !isImageOnly ? draft.raw_name!.trim() : (hasImage ? 'Product from uploaded image' : '')
        if (!effectiveName && !hasImage) return alert('Product name or image is required')

        // Preserve existing target_stores — never silently default to stores[0] (e.g. Cosmetic Shop)
        const targetStores = (draft.target_stores && draft.target_stores.length > 0)
            ? draft.target_stores
            : (isStoreRestricted && stores.length === 1 ? [stores[0].id] : [])

        setGeneratingId(draft.id)
        
        // Mark as generating
        await fetch('/api/daraz/drafts', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: draft.id, status: 'generating' })
        })
        
        // Update local state status to generating
        setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, status: 'generating' } : d))

        try {
            const storeNames = targetStores.length > 0
                ? targetStores.map(id => stores.find(s => s.id === id)?.seller_account || id)
                : ['Default Store']

            let targetCategoryPath = draft.category_path || ''
            if (!targetCategoryPath && effectiveName && !isImageOnly) {
                try {
                    const catRes = await fetch(`/api/daraz/categories/suggestion?productName=${encodeURIComponent(effectiveName)}`)
                    const catJson = await catRes.json()
                    if (catJson.success && catJson.suggestions?.length > 0) {
                        targetCategoryPath = catJson.suggestions[0].path
                    }
                } catch {}
            }

            const res = await fetch('/api/daraz/products/ai-generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    productName: effectiveName,
                    price: draft.price || 500,
                    imageUrl: draft.images?.[0] || null,
                    imageUrls: draft.images || [],
                    storeNames,
                    categoryPath: targetCategoryPath || 'General',
                    model: aiModel
                })
            })
            const data = await res.json()

            if (data.success) {
                const { newTitles: newTitlesPerStore, newDescriptions: newDescriptionsPerStore, newHighlights: newHighlightsPerStore } =
                    mapAiPerStoreFields(data, targetStores, effectiveName)

                const aiFallbackTitle = (data.titles && typeof data.titles === 'object'
                    ? Object.values(data.titles).find(v => typeof v === 'string' && v.trim())
                    : null) as string | null
                const finalTitle = Object.values(newTitlesPerStore)[0] || aiFallbackTitle || effectiveName
                if (targetStores.length === 0 && finalTitle) {
                    newTitlesPerStore['__manual__'] = finalTitle
                }

                let resolvedCatId = data.category_id || null
                let resolvedCatPath = data.category_suggestion || ''

                if ((!resolvedCatId || !resolvedCatPath) && finalTitle) {
                    try {
                        const catRes = await fetch(`/api/daraz/categories/suggestion?productName=${encodeURIComponent(finalTitle)}`)
                        const catJson = await catRes.json()
                        if (catJson.success && catJson.suggestions?.length > 0) {
                            resolvedCatId = catJson.suggestions[0].id
                            resolvedCatPath = catJson.suggestions[0].path
                        }
                    } catch (e) {
                        console.warn('Fallback category fetch failed:', e)
                    }
                }

                const finalCatPath = resolvedCatPath || draft.category_path || ''
                const autoSalesPrice = await computeAutoSalesPriceForAi(draft.wholesale_price, finalCatPath)
                const nextListedPrice = autoSalesPrice
                    ? ((!draft.price || draft.price < autoSalesPrice) ? Math.round(autoSalesPrice * 1.25) : draft.price)
                    : draft.price

                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        id: draft.id,
                        title: finalTitle,
                        raw_name: isImageOnly ? finalTitle : draft.raw_name,
                        target_stores: targetStores,
                        titles_per_store: newTitlesPerStore,
                        description: data.description || '',
                        highlights: data.highlights || [],
                        attributes: {
                            ...(data.attributes || {}),
                            brand: 'No Brand',
                            descriptions_per_store: newDescriptionsPerStore,
                            highlights_per_store: newHighlightsPerStore
                        },
                        category_id: resolvedCatId,
                        category_path: finalCatPath,
                        ...(autoSalesPrice ? { special_price: autoSalesPrice, price: nextListedPrice } : {}),
                        status: 'generated',
                        auto_ai_scheduled_at: null,
                        error: null
                    })
                })
                
                alert(`AI content generated successfully for "${finalTitle}"!`)
            } else {
                throw new Error(data.error || 'AI Generation failed')
            }
        } catch (err: any) {
            console.error('Single generation failed:', err)
            await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: draft.id, status: 'failed' })
            })
            alert(`Generation failed: ${err.message}`)
        } finally {
            setGeneratingId(null)
            fetchDrafts()
        }
    }

    // ── Bulk Add handlers ─────────────────────────────────────────────────────
    const handleStartBulkAdd = () => {
        setBulkRows([{
            id: crypto.randomUUID(),
            rawName: '',
            productLink: '',
            images: [],
            targetStores: (isStoreRestricted && stores.length === 1) ? [stores[0].id] : [],
            price: undefined,
            special_price: undefined,
            campaign_price: undefined,
            mega_campaign_price: undefined,
            supplier_id: undefined,
            wholesale_price: undefined
        }])
        setViewMode('add-bulk')
        setIsAddMenuOpen(false)
    }

    const handleExtractRowLink = async (idx: number) => {
        const row = bulkRows[idx]
        if (!row.productLink || !row.productLink.trim()) {
            return alert('Please enter a product URL first')
        }
        const updated = [...bulkRows]
        updated[idx].isExtracting = true
        setBulkRows(updated)

        try {
            const res = await fetch('/api/daraz/extract-link', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: row.productLink.trim() })
            })
            const json = await res.json()
            if (!res.ok || !json.success) {
                throw new Error(json.error || 'Failed to extract product link')
            }

            const data = json.data
            setBulkRows(prev => {
                const next = [...prev]
                const cur = next[idx]
                if (!cur) return prev

                if (!cur.rawName.trim() && data.raw_name) {
                    cur.rawName = data.raw_name
                }
                if (data.special_price) {
                    cur.special_price = data.special_price
                    cur.price = data.price || (data.special_price + 200)
                } else if (data.price) {
                    cur.price = data.price
                    cur.special_price = data.price > 200 ? data.price - 200 : data.price
                }
                if (data.images && data.images.length > 0) {
                    const existing = cur.images || []
                    const merged = Array.from(new Set([...existing, ...data.images])).slice(0, 8)
                    cur.images = merged
                }
                if (data.category_id) {
                    cur.extractedCategory = { id: data.category_id, path: data.category_path || '' }
                }
                if (data.description) {
                    cur.description = data.description
                }
                if (data.highlights) {
                    cur.highlights = data.highlights
                }
                return next
            })
        } catch (err: any) {
            alert('Extraction failed: ' + err.message)
        } finally {
            setBulkRows(prev => prev.map((r, i) => i === idx ? { ...r, isExtracting: false } : r))
        }
    }

    const handleSingleExtractLink = async () => {
        if (!singleProductLink.trim()) return alert('Please enter a competitor product URL')
        setSingleIsExtracting(true)
        try {
            const res = await fetch('/api/daraz/extract-link', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: singleProductLink.trim() })
            })
            const json = await res.json()
            if (!res.ok || !json.success) {
                throw new Error(json.error || 'Failed to extract product link')
            }
            const data = json.data
            if (data.raw_name && !rawName) setRawName(data.raw_name)
            if (data.title) {
                const initTitles: Record<string, string> = { ...titlesPerStore }
                selectedStores.forEach(sId => { if (!initTitles[sId]) initTitles[sId] = data.title })
                initTitles['__manual__'] = data.title
                setTitlesPerStore(initTitles)
            }
            if (data.special_price) {
                setSpecialPrice(data.special_price)
                setSellingPrice(data.price || data.special_price + 200)
            } else if (data.price) {
                setSellingPrice(data.price)
                setSpecialPrice(data.price > 200 ? data.price - 200 : data.price)
            }
            if (data.images && data.images.length > 0) {
                const merged = Array.from(new Set([...images, ...data.images])).slice(0, 8)
                setImages(merged)
            }
            if (data.category_id) {
                setCategoryId(data.category_id)
                setCategoryPath(data.category_path || '')
                setAiCategorySuggestion(data.category_path || null)
            }
            if (data.description) {
                setDescription(data.description)
            }
            if (data.highlights && data.highlights.length > 0) {
                setHighlights(data.highlights)
            }
            alert(`Extracted details successfully from ${data.platform || 'link'}!`)
        } catch (err: any) {
            alert('Extraction failed: ' + err.message)
        } finally {
            setSingleIsExtracting(false)
        }
    }

    const handleBulkImageUpload = async (rowId: string, e: React.ChangeEvent<HTMLInputElement>) => {
        if (!e.target.files || e.target.files.length === 0) return
        setBulkUploadingId(rowId)
        try {
            const files = Array.from(e.target.files)
            const urls = await Promise.all(files.map(file => uploadImageToSupabase(file)))
            setBulkRows(prev => prev.map(r => r.id === rowId ? { ...r, images: [...r.images, ...urls] } : r))
        } catch (err: any) {
            alert('Upload failed: ' + err.message)
        } finally {
            setBulkUploadingId(null)
        }
    }

    const handleSaveBulkDrafts = async () => {
        const valid = bulkRows.filter(r => 
            r.rawName.trim().length > 0 || 
            (r.productLink && r.productLink.trim().length > 0) || 
            (r.images && r.images.length > 0)
        )
        if (valid.length === 0) return alert('Please enter at least a product name, competitor link, or upload an image')

        // Save each bulk row to Supabase
        await Promise.all(valid.map(r =>
            fetch('/api/daraz/drafts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    raw_name: r.rawName.trim(),
                    product_link: r.productLink?.trim() || null,
                    category_id: r.extractedCategory?.id || null,
                    category_path: r.extractedCategory?.path || null,
                    description: r.description || null,
                    highlights: r.highlights || null,
                    images: r.images,
                    target_stores: r.targetStores,
                    price: r.price || null,
                    special_price: r.special_price || null,
                    campaign_price: r.campaign_price || null,
                    mega_campaign_price: r.mega_campaign_price || null,
                    mrp_price: r.mrp_price || null,
                    supplier_id: r.supplier_id || null,
                    wholesale_price: r.wholesale_price || null,
                    status: 'draft'
                })
            }).then(res => res.json())
        ))

        await fetchDrafts()
        setViewMode('list')
    }

    // ── Bulk AI generation ────────────────────────────────────────────────────
    const handleBulkGenerateContent = async () => {
        const toGen = drafts.filter(
            d => selectedDraftIds.has(d.id) && (d.status === 'draft' || d.status === 'failed') && !isFlagged(d)
        )
        if (toGen.length === 0) return alert('No selected drafts need AI generation (flagged, already ready, or pushed items are skipped)')
        setBulkGenerating(true)

        let successCount = 0
        let failCount = 0

        // Generate one by one (only mark current item as generating so others never get stuck)
        for (let idx = 0; idx < toGen.length; idx++) {
            const item = toGen[idx]
            try {
                const hasImage = item.images && item.images.length > 0
                const isImageOnly = !item.raw_name?.trim() || item.raw_name.startsWith('[Image Only]')
                const effectiveName = !isImageOnly ? item.raw_name!.trim() : (hasImage ? 'Product from uploaded image' : '')
                if (!effectiveName && !hasImage) continue

                // Mark ONLY this item as generating right before calling AI
                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: item.id, status: 'generating', error: null })
                })
                setDrafts(prev => prev.map(d => d.id === item.id ? { ...d, status: 'generating', error: undefined } : d))

                // Preserve existing target_stores — never silently default to stores[0] (e.g. Cosmetic Shop)
                const targetStores = (item.target_stores && item.target_stores.length > 0)
                    ? item.target_stores
                    : (isStoreRestricted && stores.length === 1 ? [stores[0].id] : [])

                const storeNames = targetStores.length > 0
                    ? targetStores.map(id => stores.find(s => s.id === id)?.seller_account || id)
                    : ['Default Store']

                let targetCategoryPath = item.category_path || ''
                if (!targetCategoryPath && effectiveName && !isImageOnly) {
                    try {
                        const catRes = await fetch(`/api/daraz/categories/suggestion?productName=${encodeURIComponent(effectiveName)}`)
                        const catJson = await catRes.json()
                        if (catJson.success && catJson.suggestions?.length > 0) {
                            targetCategoryPath = catJson.suggestions[0].path
                        }
                    } catch {}
                }

                const res = await fetch('/api/daraz/products/ai-generate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        productName: effectiveName,
                        price: item.price || 500,
                        imageUrl: item.images?.[0] || null,
                        imageUrls: item.images || [],
                        storeNames,
                        categoryPath: targetCategoryPath || 'General',
                        model: aiModel
                    })
                })
                const data = await res.json().catch(() => ({}))

                if (!res.ok || !data.success) {
                    throw new Error(data.error || `AI generation failed (${res.status})`)
                }

                const { newTitles: newTitlesPerStore, newDescriptions: newDescriptionsPerStore, newHighlights: newHighlightsPerStore } =
                    mapAiPerStoreFields(data, targetStores, effectiveName)

                const aiFallbackTitle = (data.titles && typeof data.titles === 'object'
                    ? Object.values(data.titles).find(v => typeof v === 'string' && v.trim())
                    : null) as string | null
                const finalTitle = Object.values(newTitlesPerStore)[0] || aiFallbackTitle || effectiveName
                if (targetStores.length === 0 && finalTitle) {
                    newTitlesPerStore['__manual__'] = finalTitle
                }

                let resolvedCatId = data.category_id || null
                let resolvedCatPath = data.category_suggestion || ''

                if ((!resolvedCatId || !resolvedCatPath) && finalTitle) {
                    try {
                        const catRes = await fetch(`/api/daraz/categories/suggestion?productName=${encodeURIComponent(finalTitle)}`)
                        const catJson = await catRes.json()
                        if (catJson.success && catJson.suggestions?.length > 0) {
                            resolvedCatId = catJson.suggestions[0].id
                            resolvedCatPath = catJson.suggestions[0].path
                        }
                    } catch (e) {
                        console.warn('Fallback category fetch failed in bulk generate:', e)
                    }
                }

                const finalCatPath = resolvedCatPath || item.category_path || ''
                const autoSalesPrice = await computeAutoSalesPriceForAi(item.wholesale_price, finalCatPath)
                const nextListedPrice = autoSalesPrice
                    ? ((!item.price || item.price < autoSalesPrice) ? Math.round(autoSalesPrice * 1.25) : item.price)
                    : item.price

                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        id: item.id,
                        title: finalTitle,
                        raw_name: isImageOnly ? finalTitle : item.raw_name,
                        target_stores: targetStores,
                        titles_per_store: newTitlesPerStore,
                        description: data.description || '',
                        highlights: data.highlights || [],
                        attributes: {
                            ...(data.attributes || {}),
                            brand: 'No Brand',
                            descriptions_per_store: newDescriptionsPerStore,
                            highlights_per_store: newHighlightsPerStore
                        },
                        category_id: resolvedCatId,
                        category_path: finalCatPath,
                        ...(autoSalesPrice ? { special_price: autoSalesPrice, price: nextListedPrice } : {}),
                        status: 'generated',
                        auto_ai_scheduled_at: null,
                        error: null
                    })
                })

                setDrafts(prev => prev.map(d => d.id === item.id ? {
                    ...d,
                    title: finalTitle,
                    titles_per_store: newTitlesPerStore,
                    category_id: resolvedCatId || undefined,
                    category_path: finalCatPath || undefined,
                    ...(autoSalesPrice ? { special_price: autoSalesPrice, price: nextListedPrice } : {}),
                    status: 'generated',
                    auto_ai_scheduled_at: null,
                    error: undefined
                } : d))
                successCount++
            } catch (err: any) {
                failCount++
                const errMsg = err?.message || 'AI generation failed'
                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: item.id, status: 'failed', error: errMsg })
                })
                setDrafts(prev => prev.map(d => d.id === item.id ? { ...d, status: 'failed', error: errMsg } : d))
            }

            // Small cooldown between bulk items to avoid free-tier Gemini RPM bursts
            if (idx < toGen.length - 1) {
                await new Promise(resolve => setTimeout(resolve, 4000))
            }
        }

        if (failCount > 0) {
            alert(`Bulk AI Generation finished: ${successCount} succeeded, ${failCount} failed.`)
        }

        setSelectedDraftIds(new Set())
        setBulkGenerating(false)
        fetchDrafts()
    }

    // ── Delete draft handlers (Safe with confirmation & DB sync) ───────────
    const handleDeleteDraft = (draftOrId: string | DraftListing) => {
        const draft = typeof draftOrId === 'string'
            ? drafts.find(d => d.id === draftOrId) || ({ id: draftOrId, raw_name: 'Product Draft' } as DraftListing)
            : draftOrId
        setDeleteConfirmDraft(draft)
    }

    const handleConfirmDeleteDraft = async () => {
        if (!deleteConfirmDraft) return
        setIsDeletingDraft(true)
        const id = deleteConfirmDraft.id
        try {
            const res = await fetch(`/api/daraz/drafts?id=${id}`, { method: 'DELETE' })
            if (!res.ok) {
                // Direct fallback to Supabase
                const { error } = await supabase.from('daraz_draft_listings').delete().eq('id', id)
                if (error) throw error
            }
            setDrafts(prev => prev.filter(d => d.id !== id))
            setDeleteConfirmDraft(null)
        } catch (err: any) {
            alert('Failed to delete draft: ' + (err.message || 'Unknown error'))
        } finally {
            setIsDeletingDraft(false)
        }
    }

    // ── Edit draft (open full form) ───────────────────────────────────────────
    const handleEditDraft = (draft: DraftListing) => {
        setEditingDraftId(draft.id)
        setRawName(draft.raw_name)
        setSingleProductLink(draft.product_link || draft.attributes?.product_link || '')
        setSelectedSupplierId(draft.supplier_id || '')
        setWholesalePrice(draft.wholesale_price || undefined)
        setCampaignPrice(draft.campaign_price || (draft as any).attributes?.campaign_price || undefined)
        setMegaCampaignPrice(draft.mega_campaign_price || (draft as any).attributes?.mega_campaign_price || undefined)
        setMrpPrice(draft.mrp_price || (draft as any).attributes?.mrp_price || undefined)
        
        // Helper to normalize per-store maps that may be keyed by store name instead of store UUID
        const normalizePerStoreMap = <T,>(rawMap?: Record<string, T> | null): Record<string, T> => {
            const out: Record<string, T> = {}
            if (!rawMap || typeof rawMap !== 'object') return out
            for (const [k, v] of Object.entries(rawMap)) {
                if (v === undefined || v === null) continue
                const byId = stores.find(s => s.id === k)
                if (byId) {
                    out[byId.id] = v
                    continue
                }
                const kLower = k.trim().toLowerCase()
                const byName = stores.find(s => (s.seller_account || '').trim().toLowerCase() === kLower)
                    || stores.find(s => (s.seller_account || '').trim().toLowerCase().includes(kLower) || kLower.includes((s.seller_account || '').trim().toLowerCase()))
                if (byName) {
                    if (out[byName.id] === undefined) out[byName.id] = v
                } else {
                    out[k] = v
                }
            }
            return out
        }

        // Populate titles per store from draft.titles_per_store and draft.title fallback
        // Never silently pre-assign stores[0] when draft has no target_stores yet.
        const initialTitles: Record<string, string> = normalizePerStoreMap(draft.titles_per_store)
        const targetStores = draft.target_stores && draft.target_stores.length > 0
            ? draft.target_stores
            : []

        if (draft.title) {
            targetStores.forEach(sId => {
                if (!initialTitles[sId]) initialTitles[sId] = draft.title!
            })
            if (!initialTitles['__manual__']) initialTitles['__manual__'] = draft.title
        }

        setTitlesPerStore(initialTitles)
        setDescriptionsPerStore(normalizePerStoreMap(draft.attributes?.descriptions_per_store))
        setHighlightsPerStore(normalizePerStoreMap(draft.attributes?.highlights_per_store))
        setActiveTitleStoreId(targetStores[0] || '')
        setSelectedStores(targetStores)
        setCategoryId(draft.category_id || null)
        setCategoryPath(draft.category_path || '')
        setAiCategorySuggestion(draft.category_path || null)
        setImages(draft.images || [])
        setDescription(draft.description || '')
        setHighlights(draft.highlights && draft.highlights.length > 0 ? draft.highlights : [''])
        setDynamicAttributes({ ...(draft.attributes || {}) })
        setDeletedAttrKeys([])
        const draftSpecialPrice = draft.special_price || (draft.price && draft.price > 200 ? draft.price - 200 : undefined)
        setSellingPrice(draft.price || 0)
        setSpecialPrice(draftSpecialPrice)
        setSpecialPriceFrom(draft.special_price_from || today())
        setSpecialPriceTo(draft.special_price_to || fiveYearsFromNow())
        setStock(
            draft.attributes?.stock !== undefined && draft.attributes?.stock !== null
                ? Number(draft.attributes.stock)
                : 100
        )
        setWeight(draft.weight || 0.2)
        setLength(draft.pkg_length || 10)
        setWidth(draft.pkg_width || 10)
        setHeight(draft.pkg_height || 10)
        setSingleColorFamily(draft.attributes?.color_family || 'Not Specified')
        setSingleSize(draft.attributes?.size || '')

        // Restore variants if present in draft.attributes
        const attr = draft.attributes || {}
        const hasVar = Boolean(attr.has_variants || (attr.sku_rows && attr.sku_rows.length > 0) || (attr.variant1_values && attr.variant1_values.length > 0))
        setHasVariants(hasVar)
        if (hasVar) {
            setVariant1Name(attr.variant1_name || 'Color Family')
            setVariant1Values(Array.isArray(attr.variant1_values) ? attr.variant1_values : [])
            setVariant2Name(attr.variant2_name || 'Size')
            setVariant2Values(Array.isArray(attr.variant2_values) ? attr.variant2_values : [])
            setShowVariant2(Boolean(attr.variant2_values && attr.variant2_values.length > 0))
            setSkuRows(Array.isArray(attr.sku_rows) ? attr.sku_rows : [])
            setVariantImages((typeof attr.variant_images === 'object' && attr.variant_images !== null && !Array.isArray(attr.variant_images)) ? (attr.variant_images as Record<string, string[]>) : {})
            setAddVariantImages(Boolean(attr.add_variant_images || (attr.variant_images && Object.keys(attr.variant_images).length > 0)))
        } else {
            setVariant1Values([])
            setVariant2Values([])
            setSkuRows([])
            setShowVariant2(false)
            setVariantImages({})
            setAddVariantImages(false)
        }

        setViewMode('edit-single')
    }

    const handleBackToList = () => {
        setViewMode('list')
        setEditingDraftId(null)
        setAiCategorySuggestion(null)
        setSelectedSupplierId('')
        setWholesalePrice(undefined)
        setCampaignPrice(undefined)
        setMegaCampaignPrice(undefined)
        setMrpPrice(undefined)
        setStock(100)
        setWeight(0.2)
        setLength(10)
        setWidth(10)
        setHeight(10)
        setDeletedAttrKeys([])
        if (onClearPrefilled) onClearPrefilled()
        fetchDrafts()
    }

    // Helper to resolve category suggestions using OpenAI + client-side categories tree matching
    const resolveCategoryForName = async (productName: string): Promise<{ id: number; path: string } | null> => {
        try {
            const res = await fetch(`/api/daraz/categories/suggestion?productName=${encodeURIComponent(productName)}`)
            const json = await res.json()
            if (json.success && json.paths && json.paths.length > 0) {
                const suggestedPath = json.paths[0]
                
                // Traverse local category tree cached in sessionStorage
                const cached = sessionStorage.getItem('daraz_categories_tree')
                if (cached) {
                    const treeData = JSON.parse(cached)
                    const segments = suggestedPath.toLowerCase().split('>').map((s: string) => s.trim())
                    const leafName = segments[segments.length - 1] || ''
                    const leafTokens = leafName.replace(/[^\w\s]/g, ' ').split(/\s+/).filter((t: string) => t.length > 2)

                    const candidates: Array<{ id: number; path: string; score: number }> = []

                    const traverse = (node: any, parentPath: string = '') => {
                        const currentPathName = parentPath ? `${parentPath} > ${node.name}` : node.name
                        if (node.leaf) {
                            const nodeLower = node.name.toLowerCase()
                            const nodePathLower = currentPathName.toLowerCase()
                            let score = 0

                            if (nodeLower === leafName) {
                                score = 200
                            } else if (leafName && (nodeLower.includes(leafName) || leafName.includes(nodeLower))) {
                                score = 100
                            } else {
                                leafTokens.forEach((token: string) => {
                                    try {
                                        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                                        const regex = new RegExp(`\\b${escaped}s?\\b`, 'i')
                                        if (regex.test(nodeLower)) score += 20
                                        else if (nodeLower.includes(token)) score += 8
                                    } catch {
                                        if (nodeLower.includes(token)) score += 8
                                    }
                                })
                            }

                            segments.slice(0, -1).forEach((seg: string, idx: number) => {
                                const segTokens = seg.replace(/[^\w\s]/g, ' ').split(/\s+/).filter((t: string) => t.length > 2)
                                segTokens.forEach((token: string) => {
                                    if (nodePathLower.includes(token)) {
                                        score += (idx === segments.length - 2) ? 15 : 5
                                    }
                                })
                            })

                            if (score > 0) {
                                candidates.push({ id: node.category_id, path: currentPathName, score })
                            }
                        } else if (node.children) {
                            node.children.forEach((child: any) => traverse(child, currentPathName))
                        }
                    }

                    treeData.forEach((root: any) => traverse(root))
                    candidates.sort((a, b) => b.score - a.score)
                    if (candidates.length > 0) {
                        return { id: candidates[0].id, path: candidates[0].path }
                    }
                }
            }
        } catch (err) {
            console.error('resolveCategoryForName error:', err)
        }
        return null
    }

    const pushSingleDraft = async (draft: DraftListing): Promise<{ success: boolean; summary?: string; error?: string }> => {
        if (!draft.target_stores || draft.target_stores.length === 0) {
            const errMsg = 'Please select at least one Seller Account before pushing to Daraz'
            await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: draft.id, status: 'failed', error: errMsg })
            })
            setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, status: 'failed', error: errMsg } : d))
            return { success: false, error: errMsg }
        }

        let categoryId = draft.category_id
        let categoryPath = draft.category_path
        const primaryTitle = Object.values(draft.titles_per_store || {})[0] || draft.title || draft.raw_name

        // Auto-resolve category if missing
        if (!categoryId) {
            setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, status: 'pushing' } : d))
            const resolved = await resolveCategoryForName(primaryTitle)
            if (resolved) {
                categoryId = resolved.id
                categoryPath = resolved.path
                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: draft.id, category_id: resolved.id, category_path: resolved.path })
                })
            } else {
                const errMsg = 'Missing category (Auto-resolution failed)'
                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: draft.id, status: 'failed', error: errMsg })
                })
                setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, status: 'failed', error: errMsg } : d))
                return { success: false, error: errMsg }
            }
        }

        if (!draft.images || draft.images.length === 0) {
            const errMsg = 'Please add at least one image before pushing'
            await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: draft.id, status: 'failed', error: errMsg })
            })
            setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, status: 'failed', error: errMsg } : d))
            return { success: false, error: errMsg }
        }

        setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, status: 'pushing' } : d))

        try {
            const response = await fetch('/api/daraz/products/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    draftId: draft.id,
                    storeIds: draft.target_stores,
                    titlesPerStore: draft.titles_per_store,
                    descriptionsPerStore: draft.attributes?.descriptions_per_store || {},
                    highlightsPerStore: draft.attributes?.highlights_per_store || {},
                    primaryCategory: categoryId,
                    name: primaryTitle,
                    rawName: draft.raw_name,
                    shortDescription: (draft.highlights || []).map(h => `• ${h}`).join('\n'),
                    description: draft.description || '',
                    brand: 'No Brand',
                    attributes: draft.attributes || {},
                    supplier_id: draft.supplier_id || undefined,
                    wholesale_price: draft.wholesale_price || undefined,
                    sales_price: draft.special_price || undefined,
                    campaign_price: draft.campaign_price || (draft as any).attributes?.campaign_price || undefined,
                    mega_campaign_price: draft.mega_campaign_price || (draft as any).attributes?.mega_campaign_price || undefined,
                    megaCampaignPrice: draft.mega_campaign_price || (draft as any).attributes?.mega_campaign_price || undefined,
                    mrp_price: draft.mrp_price || (draft as any).attributes?.mrp_price || mrpPrice || undefined,
                    mrpPrice: draft.mrp_price || (draft as any).attributes?.mrp_price || mrpPrice || undefined,
                    skus: (draft.attributes?.has_variants && Array.isArray(draft.attributes?.sku_rows) && draft.attributes.sku_rows.length > 0)
                        ? draft.attributes.sku_rows.filter((r: any) => r.available !== false).map((row: any, i: number) => ({
                            sellerSku: row.sellerSku || `${(draft.raw_name || 'PROD').replace(/[^a-zA-Z0-9]/g, '-').substring(0, 10).toUpperCase()}-${row.colorFamily || row.variant1 || 'VAR'}-${row.size || i + 1}`,
                            price: Number(row.price || draft.price || 100),
                            specialPrice: (row.specialPrice || draft.special_price) ? Number(row.specialPrice || draft.special_price) : undefined,
                            specialPriceFrom: row.specialPriceFrom || draft.special_price_from,
                            specialPriceTo: row.specialPriceTo || draft.special_price_to,
                            quantity: Number(row.quantity ?? 100),
                            packageWeight: draft.weight || 0.2,
                            packageLength: draft.pkg_length || 10,
                            packageWidth: draft.pkg_width || 10,
                            packageHeight: draft.pkg_height || 10,
                            images: (Array.isArray(row.images) && row.images.length > 0) ? row.images : draft.images.slice(0, 1),
                            color_family: row.colorFamily || row.variant1 || 'Not Specified',
                            size: row.size || undefined
                        }))
                        : [{
                            price: draft.price || 100,
                            specialPrice: draft.special_price || undefined,
                            specialPriceFrom: draft.special_price_from,
                            specialPriceTo: draft.special_price_to,
                            quantity: Number(draft.attributes?.stock ?? 100),
                            packageWeight: draft.weight || 0.2,
                            packageLength: draft.pkg_length || 10,
                            packageWidth: draft.pkg_width || 10,
                            packageHeight: draft.pkg_height || 10,
                            images: draft.images.slice(0, 1),
                            color_family: draft.attributes?.color_family || 'Not Specified',
                            size: draft.attributes?.size || undefined
                        }],
                    images: draft.images
                })
            })
            const result = await response.json()
            if (result.success) {
                const anyFailed = result.results.some((r: any) => !r.success)
                const targetStatus = anyFailed ? 'failed' : 'pushed'
                
                let errorSummary = ''
                if (anyFailed) {
                    errorSummary = result.results.filter((r: any) => !r.success).map((r: any) => `${r.sellerAccount}: ${r.error}`).join('; ')
                }

                // If push succeeded completely, swap Supabase image URLs on the draft to permanent Daraz CDN URLs
                // so PATCH /api/daraz/drafts automatically cleans up the old copies from `mobile-captures`.
                const patchBody: Record<string, any> = {
                    id: draft.id,
                    status: targetStatus,
                    error: errorSummary || null
                }
                let nextImagesForState = draft.images
                if (!anyFailed && Array.isArray(result.migratedImages) && result.migratedImages.length > 0) {
                    const urlMap: Record<string, string> = result.migratedImageMap || {}
                    const swapStr = (s?: string) => {
                        if (!s) return s
                        let out = s
                        for (const [oldU, newU] of Object.entries(urlMap)) {
                            if (oldU && newU && out.includes(oldU)) out = out.split(oldU).join(newU)
                        }
                        return out
                    }
                    patchBody.images = result.migratedImages
                    nextImagesForState = result.migratedImages
                    if (draft.description) {
                        patchBody.description = swapStr(draft.description)
                    }
                    if (draft.attributes?.descriptions_per_store && typeof draft.attributes.descriptions_per_store === 'object') {
                        const swappedDescPerStore: Record<string, string> = {}
                        for (const [k, v] of Object.entries(draft.attributes.descriptions_per_store)) {
                            swappedDescPerStore[k] = typeof v === 'string' ? (swapStr(v) || v) : (v as string)
                        }
                        patchBody.attributes = {
                            ...(draft.attributes || {}),
                            descriptions_per_store: swappedDescPerStore
                        }
                    }
                }

                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(patchBody)
                })
                setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, images: nextImagesForState, status: targetStatus, category_id: categoryId, category_path: categoryPath, error: errorSummary || undefined } : d))
                const summary = result.results.map((r: any) => `${r.sellerAccount}: ${r.success ? '✅ Success' : `❌ ${r.error}`}`).join('\n')
                return { success: !anyFailed, summary }
            } else {
                throw new Error(result.error || 'API response failed')
            }
        } catch (err: any) {
            await fetch('/api/daraz/drafts', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: draft.id, status: 'failed', error: err.message })
            })
            setDrafts(prev => prev.map(d => d.id === draft.id ? { ...d, status: 'failed', error: err.message } : d))
            return { success: false, error: err.message }
        }
    }

    const handleQuickPush = async (draft: DraftListing) => {
        const res = await pushSingleDraft(draft)
        if (res.success && res.summary) {
            alert(`Push Completed!\n\n${res.summary}`)
        } else if (res.error) {
            alert(`Push Failed:\n\n${res.error || res.summary}`)
        }
    }

    const handleBulkPush = async () => {
        const toPush = drafts.filter(d => selectedDraftIds.has(d.id) && d.status === 'generated' && !isFlagged(d))
        if (toPush.length === 0) return alert('No selected products are ready to push (flagged, pushed, or draft items will be skipped)')
        if (!confirm(`Push all ${toPush.length} selected ready products to Daraz?`)) return

        setBulkPushing(true)
        let successCount = 0
        let failCount = 0

        for (const draft of toPush) {
            if (draft.status === 'pushing') continue
            const res = await pushSingleDraft(draft)
            if (res.success) {
                successCount++
            } else {
                failCount++
            }
        }

        setBulkPushing(false)
        setSelectedDraftIds(new Set())
        alert(`Bulk Push completed!\n\nSuccessfully Pushed: ${successCount}\nFailed: ${failCount}`)
    }

    // ── Form submit (push to Daraz from edit form) ────────────────────────────
    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault()
        if (selectedStores.length === 0) return alert('Select target accounts')
        if (!categoryId) return alert('Please select category')
        if (images.length === 0) return alert('Add at least one image')
        if (hasVariants && skuRows.length > 0) {
            const missingPrice = skuRows.find(r => !r.price || Number(r.price) <= 0)
            if (missingPrice) {
                return alert(`Please enter a price for variant ${missingPrice.colorFamily || missingPrice.size || 'item'}`)
            }
        } else if (sellingPrice <= 0) {
            return alert('Please enter a selling price')
        }

        setSubmitting(true)
        
        const submissionAttributes = {
            ...dynamicAttributes,
            ...(!hasVariants ? {
                color_family: singleColorFamily,
                size: singleSize || undefined
            } : {})
        }

        const validHighlights = highlights
            .filter(h => h.trim().length > 0)
            .map(h => h.replace(/^[•\-\*\s]+/, '').trim())
            .filter(Boolean)

        try {
            const finalSkus = (hasVariants && skuRows.length > 0)
                ? skuRows.filter(row => row.available !== false).map((row, i) => ({
                    sellerSku: row.sellerSku || `${rawName.replace(/[^a-zA-Z0-9]/g, '-').substring(0, 10).toUpperCase()}-${row.colorFamily || 'VAR'}-${row.size || i + 1}`,
                    price: Number(row.price),
                    specialPrice: row.specialPrice ? Number(row.specialPrice) : undefined,
                    specialPriceFrom: row.specialPrice ? (row.specialPriceFrom || specialPriceFrom) : undefined,
                    specialPriceTo: row.specialPrice ? (row.specialPriceTo || specialPriceTo) : undefined,
                    quantity: Number(row.quantity ?? 0),
                    packageWeight: weight,
                    packageLength: length,
                    packageWidth: width,
                    packageHeight: height,
                    images: row.images && row.images.length > 0 ? row.images : [],
                    color_family: row.colorFamily || 'Not Specified',
                    size: row.size || undefined
                }))
                : [{
                    sellerSku: singleSellerSku || `${rawName.replace(/[^a-zA-Z0-9]/g, '-').substring(0, 15).toUpperCase()}`,
                    price: Number(sellingPrice),
                    specialPrice: specialPrice ? Number(specialPrice) : undefined,
                    specialPriceFrom: specialPrice ? specialPriceFrom : undefined,
                    specialPriceTo: specialPrice ? specialPriceTo : undefined,
                    quantity: stock,
                    packageWeight: weight,
                    packageLength: length,
                    packageWidth: width,
                    packageHeight: height,
                    images: images.slice(0, 1),
                    color_family: singleColorFamily || 'Not Specified',
                    size: singleSize || undefined
                }]

            // Build final titles per store — fallback to rawName for stores without a manual/AI title
            const finalTitlesPerStore: Record<string, string> = {}
            const finalDescriptionsPerStore: Record<string, string> = {}
            const finalHighlightsPerStore: Record<string, string[]> = {}
            selectedStores.forEach(storeId => {
                finalTitlesPerStore[storeId] = titlesPerStore[storeId] || titlesPerStore['__manual__'] || rawName
                if (descriptionsPerStore[storeId]?.trim()) {
                    finalDescriptionsPerStore[storeId] = descriptionsPerStore[storeId]
                }
                if (Array.isArray(highlightsPerStore[storeId]) && highlightsPerStore[storeId].some(h => h.trim())) {
                    finalHighlightsPerStore[storeId] = highlightsPerStore[storeId]
                        .map(h => h.replace(/^[•\-\*\s]+/, '').trim())
                        .filter(Boolean)
                }
            })
            const primaryTitle = Object.values(finalTitlesPerStore)[0] || rawName

            const response = await fetch('/api/daraz/products/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    draftId: editingDraftId || undefined,
                    storeIds: selectedStores,
                    titlesPerStore: finalTitlesPerStore,
                    descriptionsPerStore: finalDescriptionsPerStore,
                    highlightsPerStore: finalHighlightsPerStore,
                    primaryCategory: categoryId,
                    name: primaryTitle,
                    rawName: rawName,
                    shortDescription: validHighlights.map(h => `• ${h}`).join('\n'),
                    description,
                    brand: dynamicAttributes.brand || 'No Brand',
                    attributes: submissionAttributes,
                    supplier_id: selectedSupplierId || undefined,
                    wholesale_price: wholesalePrice || undefined,
                    sales_price: specialPrice || undefined,
                    campaign_price: campaignPrice || undefined,
                    mega_campaign_price: megaCampaignPrice || undefined,
                    megaCampaignPrice: megaCampaignPrice || undefined,
                    mrp_price: mrpPrice || undefined,
                    mrpPrice: mrpPrice || undefined,
                    skus: finalSkus,
                    images
                })
            })

            const result = await response.json()
            if (!result.success) {
                const failSummary = result.error || result.results?.map((r: any) => `${r.sellerAccount}: ${r.error}`).join('; ') || 'Push to Daraz failed'
                throw new Error(failSummary)
            }
            if (result.success) {
                const anyFailed = result.results.some((r: any) => !r.success)
                const targetStatus = anyFailed ? 'failed' : 'pushed'
                
                let errorSummary: string | null = null
                if (anyFailed) {
                    errorSummary = result.results.filter((r: any) => !r.success).map((r: any) => `${r.sellerAccount}: ${r.error}`).join('; ')
                }

                const summary = result.results
                    .map((r: any) => `${r.sellerAccount}: ${r.success ? '✅ Success' : `❌ Failed (${r.error})`}`)
                    .join('\n')
                alert(`Push Completed!\n\n${summary}`)

                if (editingDraftId) {
                    const urlMap: Record<string, string> = (!anyFailed && result.migratedImageMap) ? result.migratedImageMap : {}
                    const swapStr = (s: string) => {
                        let out = s
                        for (const [oldU, newU] of Object.entries(urlMap)) {
                            if (oldU && newU && out.includes(oldU)) out = out.split(oldU).join(newU)
                        }
                        return out
                    }
                    const nextDraftImages = (!anyFailed && Array.isArray(result.migratedImages) && result.migratedImages.length > 0)
                        ? result.migratedImages
                        : images
                    const nextDescription = Object.keys(urlMap).length > 0 ? swapStr(description) : description
                    const nextAttrs: Record<string, any> = { ...submissionAttributes }
                    if (Object.keys(urlMap).length > 0 && descriptionsPerStore && typeof descriptionsPerStore === 'object') {
                        const swappedDescPerStore: Record<string, string> = {}
                        for (const [k, v] of Object.entries(descriptionsPerStore)) {
                            swappedDescPerStore[k] = typeof v === 'string' ? swapStr(v) : v
                        }
                        nextAttrs.descriptions_per_store = swappedDescPerStore
                    }

                    await fetch('/api/daraz/drafts', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            id: editingDraftId,
                            product_link: singleProductLink.trim() || undefined,
                            status: targetStatus,
                            error: errorSummary,
                            images: nextDraftImages,
                            titles_per_store: titlesPerStore,
                            description: nextDescription,
                            highlights: validHighlights,
                            attributes: nextAttrs,
                            ...(deletedAttrKeys.length > 0 ? { deleted_attribute_keys: deletedAttrKeys } : {}),
                            price: Number(sellingPrice) || null,
                            special_price: specialPrice ? Number(specialPrice) : null,
                            special_price_from: specialPrice ? specialPriceFrom : null,
                            special_price_to: specialPrice ? specialPriceTo : null,
                            campaign_price: campaignPrice || null,
                            mega_campaign_price: megaCampaignPrice || null,
                            mrp_price: mrpPrice || null,
                            weight,
                            pkg_length: length,
                            pkg_width: width,
                            pkg_height: height,
                            target_stores: selectedStores
                        })
                    })
                }
                handleBackToList()
            }
        } catch (err: any) {
            alert('Push failed: ' + err.message)
            if (editingDraftId) {
                await fetch('/api/daraz/drafts', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        id: editingDraftId,
                        status: 'failed',
                        error: err.message,
                        titles_per_store: titlesPerStore,
                        description,
                        highlights: validHighlights,
                        attributes: submissionAttributes,
                        price: Number(sellingPrice) || null,
                        special_price: specialPrice ? Number(specialPrice) : null,
                        special_price_from: specialPrice ? specialPriceFrom : null,
                        special_price_to: specialPrice ? specialPriceTo : null,
                        weight,
                        pkg_length: length,
                        pkg_width: width,
                        pkg_height: height,
                        target_stores: selectedStores
                    })
                })
            }
        } finally {
            setSubmitting(false)
        }
    }



    // ── Status badge helper ───────────────────────────────────────────────────
    const statusBadge = (status: DraftListing['status'], draft?: DraftListing) => {
        if (status === 'generating') {
            return (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 dark:bg-blue-950/20 dark:text-blue-300 border border-blue-100/50 dark:border-blue-900/20">
                    <Loader2 className="inline animate-spin mr-1 shrink-0" size={10} />
                    AI Writing...
                </span>
            )
        }
        if (status === 'pushing') {
            return (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 dark:bg-amber-950/20 dark:text-amber-300 border border-amber-100/50 dark:border-amber-900/20">
                    <Loader2 className="inline animate-spin mr-1 shrink-0" size={10} />
                    Pushing...
                </span>
            )
        }
        if (status === 'failed') {
            return (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-50 text-rose-700 dark:bg-rose-950/20 dark:text-rose-300 border border-rose-100/50 dark:border-rose-900/20">
                    Not Pushed
                </span>
            )
        }
        if (status === 'pushed') {
            return (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/20 dark:text-indigo-300 border border-indigo-100/50 dark:border-indigo-900/20">
                    ✓ Pushed
                </span>
            )
        }

        const classification = draft ? getDraftClassification(draft) : (status === 'generated' ? 'ready' : 'pending')

        if (draft && isFlagged(draft)) {
            return (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-300 border border-rose-200 dark:border-rose-800/50">
                    <Flag size={10} className="shrink-0 text-rose-600 dark:text-rose-400" />
                    Flagged
                </span>
            )
        }

        if (draft && isQcPassed(draft)) {
            return (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-teal-50 text-teal-700 dark:bg-teal-950/30 dark:text-teal-300 border border-teal-200 dark:border-teal-800/50">
                    <ShieldCheck size={11} className="shrink-0 text-teal-600 dark:text-teal-400" />
                    QC Pass
                </span>
            )
        }

        if (status === 'generated' || classification === 'ready') {
            return (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/20 dark:text-emerald-300 border border-emerald-200/60 dark:border-emerald-900/30">
                    <Sparkles size={10} className="shrink-0 text-emerald-600" />
                    Ready Draft
                </span>
            )
        }
        if (classification === 'image_only') {
            return (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-purple-50 text-purple-700 dark:bg-purple-950/20 dark:text-purple-300 border border-purple-200/60 dark:border-purple-900/30">
                    <Camera size={10} className="shrink-0 text-purple-600" />
                    Image Only
                </span>
            )
        }
        if (classification === 'link_only') {
            return (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 dark:bg-blue-950/20 dark:text-blue-300 border border-blue-200/60 dark:border-blue-900/30">
                    <ExternalLink size={10} className="shrink-0 text-blue-600" />
                    Product Link Only
                </span>
            )
        }
        if (classification === 'name_only') {
            return (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 dark:bg-amber-950/20 dark:text-amber-300 border border-amber-200/60 dark:border-amber-900/30">
                    <FileText size={10} className="shrink-0 text-amber-600" />
                    Product Name Only
                </span>
            )
        }

        return (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-orange-50 text-orange-700 dark:bg-orange-950/20 dark:text-orange-300 border border-orange-200/60 dark:border-orange-900/30">
                <Clock size={10} className="shrink-0 text-orange-600" />
                Pending Draft
            </span>
        )
    }

    // ── Shared Settings Popup Modal ("Price Set" Compartment) ────────────────
    const renderPriceSettingsModal = () => {
        if (!priceSettingsModalOpen) return null

        const previewSalesProfit = Math.min(500, Math.max(0, Number(draftSalesProfitPct === '' ? 0 : draftSalesProfitPct) || 0))
        const previewCampDisc = Math.min(95, Math.max(0, Number(draftCampaignDiscountPct === '' ? 0 : draftCampaignDiscountPct) || 0))
        const previewMegaDisc = Math.min(95, Math.max(0, Number(draftMegaCampaignDiscountPct === '' ? 0 : draftMegaCampaignDiscountPct) || 0))

        // Live preview with Rs. 100 wholesale, 20% total % comm, plus active handling & fixed fees
        const sampleWholesale = 100
        const effectivePreviewFees = activeOtherFees.length > 0 ? activeOtherFees : DEFAULT_OTHER_FEES
        const activePreviewPct = effectivePreviewFees
            .filter(f => f.is_active && f.type === 'percentage')
            .reduce((sum, f) => sum + (f.apply_vat ? f.rate * 1.13 : f.rate), 0)
        // Reverse-solve raw category rate so total variable % equals ~20% for the sample
        const sampleRawComm = Math.max(0, (20 - activePreviewPct) / 1.13)
        const sampleTarget = calculateExactTargetProfitPrice({
            purchasingPrice: sampleWholesale,
            targetProfitPercent: previewSalesProfit,
            categoryCommissionRate: sampleRawComm,
            otherFees: effectivePreviewFees
        })
        const sampleFixedFees = sampleTarget?.totalFixedFeesAmount ?? 0
        const sampleSalesExact = sampleTarget ? sampleTarget.exactPrice : ((sampleWholesale * (1 + previewSalesProfit / 100)) / 0.8)
        const sampleSales = ceilToFive(sampleSalesExact)
        const sampleCampExact = sampleSales * (1 - previewCampDisc / 100)
        const sampleCamp = roundToFive(sampleCampExact)
        const sampleMegaExact = sampleCamp * (1 - previewMegaDisc / 100)
        const sampleMega = roundToFive(sampleMegaExact)

        return (
            <div
                className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150"
                onClick={() => !savingPriceSettings && setPriceSettingsModalOpen(false)}
            >
                <div
                    className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-md w-full flex flex-col overflow-hidden"
                    onClick={(e) => e.stopPropagation()}
                >
                    {/* Header */}
                    <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-zinc-800 bg-gray-50/60 dark:bg-zinc-900">
                        <div className="flex items-center gap-2.5">
                            <div className="w-8 h-8 rounded-lg bg-orange-100 dark:bg-orange-950/50 text-orange-600 dark:text-orange-400 flex items-center justify-center shrink-0">
                                <Settings size={16} />
                            </div>
                            <div>
                                <h3 className="text-sm font-bold text-gray-900 dark:text-zinc-100">
                                    New Listing Settings
                                </h3>
                                <p className="text-[11px] text-gray-500 dark:text-zinc-400">
                                    Configure automatic suggested price rules
                                </p>
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={() => !savingPriceSettings && setPriceSettingsModalOpen(false)}
                            className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors cursor-pointer"
                        >
                            <X size={16} />
                        </button>
                    </div>

                    {/* Body */}
                    <div className="p-5 space-y-4 overflow-y-auto max-h-[75vh]">
                        {/* Compartment: Price Set */}
                        <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-gray-50/50 dark:bg-zinc-850/40 p-4 space-y-4">
                            <div className="flex items-center justify-between border-b border-gray-200/80 dark:border-zinc-800 pb-2.5">
                                <div className="flex items-center gap-2">
                                    <span className="w-2 h-2 rounded-full bg-orange-500" />
                                    <h4 className="text-xs font-bold uppercase tracking-wider text-gray-800 dark:text-zinc-100">
                                        Price Set
                                    </h4>
                                </div>
                                <span className="text-[10px] text-gray-400 dark:text-zinc-500 font-medium">
                                    Rounded to figure of 5
                                </span>
                            </div>

                            {/* 1. Sales Price Profit % */}
                            <div className="space-y-1">
                                <div className="flex items-center justify-between">
                                    <label className="text-xs font-semibold text-gray-700 dark:text-zinc-200">
                                        Sales Price
                                    </label>
                                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 border border-emerald-200/70 dark:border-emerald-900/50">
                                        Profit % on Wholesale
                                    </span>
                                </div>
                                <div className="relative">
                                    <input
                                        type="number"
                                        min="0"
                                        max="500"
                                        step="0.5"
                                        value={draftSalesProfitPct}
                                        onChange={(e) => setDraftSalesProfitPct(e.target.value)}
                                        placeholder="20"
                                        className="w-full h-9 pl-3 pr-8 text-xs font-semibold bg-white dark:bg-zinc-900 border border-gray-300 dark:border-zinc-700 rounded-lg text-gray-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-orange-500/30 focus:border-orange-500"
                                    />
                                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-gray-400">%</span>
                                </div>
                                <p className="text-[10px] text-gray-500 dark:text-zinc-400">
                                    Formula: (Wholesale × (1 + Profit%) + Handling &amp; Fixed Fees) / (1 − % Comm) → rounded up to 5
                                </p>
                            </div>

                            {/* 2. Campaign Price Discount % */}
                            <div className="space-y-1">
                                <div className="flex items-center justify-between">
                                    <label className="text-xs font-semibold text-gray-700 dark:text-zinc-200">
                                        Campaign Price
                                    </label>
                                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 dark:bg-purple-950/40 dark:text-purple-300 border border-purple-200/70 dark:border-purple-900/50">
                                        Discount % on Sales Price
                                    </span>
                                </div>
                                <div className="relative">
                                    <input
                                        type="number"
                                        min="0"
                                        max="95"
                                        step="0.5"
                                        value={draftCampaignDiscountPct}
                                        onChange={(e) => setDraftCampaignDiscountPct(e.target.value)}
                                        placeholder="5"
                                        className="w-full h-9 pl-3 pr-8 text-xs font-semibold bg-white dark:bg-zinc-900 border border-gray-300 dark:border-zinc-700 rounded-lg text-gray-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-500"
                                    />
                                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-gray-400">%</span>
                                </div>
                                <p className="text-[10px] text-gray-500 dark:text-zinc-400">
                                    Formula: Suggested Sales Price − Discount% (rounded to 5)
                                </p>
                            </div>

                            {/* 3. M Campaign Price Discount % */}
                            <div className="space-y-1">
                                <div className="flex items-center justify-between">
                                    <label className="text-xs font-semibold text-gray-700 dark:text-zinc-200">
                                        M Campaign Price
                                    </label>
                                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300 border border-rose-200/70 dark:border-rose-900/50">
                                        Discount % on Campaign Price
                                    </span>
                                </div>
                                <div className="relative">
                                    <input
                                        type="number"
                                        min="0"
                                        max="95"
                                        step="0.5"
                                        value={draftMegaCampaignDiscountPct}
                                        onChange={(e) => setDraftMegaCampaignDiscountPct(e.target.value)}
                                        placeholder="5"
                                        className="w-full h-9 pl-3 pr-8 text-xs font-semibold bg-white dark:bg-zinc-900 border border-gray-300 dark:border-zinc-700 rounded-lg text-gray-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-rose-500/30 focus:border-rose-500"
                                    />
                                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-gray-400">%</span>
                                </div>
                                <p className="text-[10px] text-gray-500 dark:text-zinc-400">
                                    Formula: Suggested Campaign Price − Discount% (rounded to 5)
                                </p>
                            </div>

                            {/* Live Example Preview */}
                            <div className="rounded-lg bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 p-3 space-y-1.5">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
                                    Live Example (Wholesale Rs. 100 • 20% Comm{sampleFixedFees > 0 ? ` + Rs. ${sampleFixedFees} Fees` : ''})
                                </div>
                                <div className="grid grid-cols-3 gap-2 text-center pt-1">
                                    <div className="rounded-md bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/70 dark:border-amber-800/40 p-2">
                                        <div className="text-[10px] text-amber-700 dark:text-amber-300 font-medium">Sales (+{previewSalesProfit}%)</div>
                                        <div className="text-xs font-bold text-amber-800 dark:text-amber-200 tabular-nums mt-0.5">Rs. {sampleSales}</div>
                                        <div className="text-[9px] text-amber-600/80 dark:text-amber-400/80 tabular-nums">({sampleSalesExact.toFixed(1)})</div>
                                    </div>
                                    <div className="rounded-md bg-purple-50/80 dark:bg-purple-950/30 border border-purple-200/70 dark:border-purple-800/40 p-2">
                                        <div className="text-[10px] text-purple-700 dark:text-purple-300 font-medium">Campaign (-{previewCampDisc}%)</div>
                                        <div className="text-xs font-bold text-purple-800 dark:text-purple-200 tabular-nums mt-0.5">Rs. {sampleCamp}</div>
                                        <div className="text-[9px] text-purple-600/80 dark:text-purple-400/80 tabular-nums">({sampleCampExact.toFixed(1)})</div>
                                    </div>
                                    <div className="rounded-md bg-rose-50/80 dark:bg-rose-950/30 border border-rose-200/70 dark:border-rose-800/40 p-2">
                                        <div className="text-[10px] text-rose-700 dark:text-rose-300 font-medium">M Camp (-{previewMegaDisc}%)</div>
                                        <div className="text-xs font-bold text-rose-800 dark:text-rose-200 tabular-nums mt-0.5">Rs. {sampleMega}</div>
                                        <div className="text-[9px] text-rose-600/80 dark:text-rose-400/80 tabular-nums">({sampleMegaExact.toFixed(1)})</div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Compartment 2: Storage Cleanup (Supabase mobile-captures) */}
                        <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-gray-50/50 dark:bg-zinc-850/40 p-4 space-y-3">
                            <div className="flex items-center justify-between border-b border-gray-200/80 dark:border-zinc-800 pb-2">
                                <div className="flex items-center gap-2">
                                    <span className="w-2 h-2 rounded-full bg-emerald-500" />
                                    <h4 className="text-xs font-bold uppercase tracking-wider text-gray-800 dark:text-zinc-100">
                                        Storage Cleanup
                                    </h4>
                                </div>
                                <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                                    Auto-compress 1200px ON
                                </span>
                            </div>

                            <p className="text-[11px] text-gray-500 dark:text-zinc-400 leading-relaxed">
                                New uploads compress automatically and pushed/deleted listing images auto-clean. Scan below to safely remove older unused files in <code className="text-[10px] px-1 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800">mobile-captures</code>.
                            </p>

                            {storageScanReport && (
                                <div className="grid grid-cols-3 gap-2 text-center">
                                    <div className="rounded-md bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 p-2">
                                        <div className="text-[10px] text-gray-500 dark:text-zinc-400">Total Files</div>
                                        <div className="text-xs font-bold text-gray-900 dark:text-zinc-100 tabular-nums mt-0.5">{storageScanReport.totalFiles}</div>
                                        <div className="text-[9px] text-gray-400 tabular-nums">{formatBytes(storageScanReport.totalBytes)}</div>
                                    </div>
                                    <div className="rounded-md bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 p-2">
                                        <div className="text-[10px] text-emerald-600 dark:text-emerald-400">In Use</div>
                                        <div className="text-xs font-bold text-emerald-700 dark:text-emerald-300 tabular-nums mt-0.5">{storageScanReport.inUseCount}</div>
                                        <div className="text-[9px] text-gray-400">Protected</div>
                                    </div>
                                    <div className="rounded-md bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/50 p-2">
                                        <div className="text-[10px] text-amber-700 dark:text-amber-300">Unused</div>
                                        <div className="text-xs font-bold text-amber-800 dark:text-amber-200 tabular-nums mt-0.5">{storageScanReport.unusedCount}</div>
                                        <div className="text-[9px] text-amber-600/80 dark:text-amber-400/80 tabular-nums">{formatBytes(storageScanReport.unusedBytes)}</div>
                                    </div>
                                </div>
                            )}

                            {storageCleanupMsg && (
                                <p className={`text-[11px] font-medium ${storageCleanupMsg.startsWith('Error:') ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                    {storageCleanupMsg}
                                </p>
                            )}

                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    disabled={scanningStorage || cleaningStorage}
                                    onClick={handleScanStorage}
                                    className="flex-1 h-8 px-3 rounded-lg border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-gray-100 dark:hover:bg-zinc-800 text-xs font-semibold text-gray-700 dark:text-zinc-200 flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                                >
                                    {scanningStorage ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                                    {scanningStorage ? 'Scanning...' : 'Scan Unused Files'}
                                </button>
                                {storageScanReport && storageScanReport.unusedCount > 0 && (
                                    <button
                                        type="button"
                                        disabled={cleaningStorage || scanningStorage}
                                        onClick={handleRunStorageCleanup}
                                        className="flex-1 h-8 px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                                    >
                                        {cleaningStorage ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                                        {cleaningStorage ? 'Cleaning...' : `Clean ${storageScanReport.unusedCount} Files`}
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>

                    {/* Footer */}
                    <div className="flex items-center justify-between gap-2 px-5 py-3 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/60">
                        <button
                            type="button"
                            disabled={savingPriceSettings}
                            onClick={() => {
                                setDraftSalesProfitPct(String(DEFAULT_LISTING_PRICE_SETTINGS.salesProfitPercent))
                                setDraftCampaignDiscountPct(String(DEFAULT_LISTING_PRICE_SETTINGS.campaignDiscountPercent))
                                setDraftMegaCampaignDiscountPct(String(DEFAULT_LISTING_PRICE_SETTINGS.megaCampaignDiscountPercent))
                            }}
                            className="text-[11px] font-medium text-gray-500 hover:text-orange-600 dark:text-zinc-400 dark:hover:text-orange-400 hover:underline cursor-pointer disabled:opacity-50"
                        >
                            Reset Defaults
                        </button>
                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                onClick={() => setPriceSettingsModalOpen(false)}
                                disabled={savingPriceSettings}
                                className="px-3.5 py-1.5 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-md transition-colors cursor-pointer"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={handleSavePriceSettings}
                                disabled={savingPriceSettings}
                                className="px-4 py-1.5 text-xs font-semibold bg-orange-600 hover:bg-orange-700 text-white rounded-md flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50 cursor-pointer"
                            >
                                {savingPriceSettings ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                                Save Settings
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        )
    }

    // ═══════════════════════════════════════════════════════════════════════
    // VIEW 1: DRAFTS LIST
    // ═══════════════════════════════════════════════════════════════════════
    if (viewMode === 'list') {
        return (
            <div className="space-y-4 font-sans font-[family-name:var(--font-inter)]">
                {draftSavedSuccess && (
                    <div className="fixed top-5 right-5 z-50 flex items-center gap-2.5 px-4 py-3 rounded-xl bg-emerald-600 text-white text-xs sm:text-sm font-semibold shadow-xl animate-in fade-in slide-in-from-top-2 duration-200">
                        <CheckCircle2 size={18} className="shrink-0" />
                        <span>Draft Saved Successfully</span>
                    </div>
                )}
                {/* Compact Status Overview Strip */}
                <div className="bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 rounded-xl p-1.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 overflow-x-auto scrollbar-none">
                        {statusTabs.map(tab => {
                            const isSelected = statusFilter === tab.value
                            const isFlaggedTab = tab.value === 'flagged'
                            return (
                                <button
                                    key={tab.value}
                                    type="button"
                                    onClick={() => {
                                        setStatusFilter(tab.value)
                                        setCurrentPage(1)
                                    }}
                                    className={`h-8 px-3 rounded-lg text-xs font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
                                        isSelected
                                            ? isFlaggedTab
                                                ? 'bg-rose-600 text-white shadow-2xs'
                                                : 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-2xs'
                                            : isFlaggedTab && tab.count > 0
                                                ? 'text-rose-700 dark:text-rose-300 bg-rose-50/80 dark:bg-rose-950/30 hover:bg-rose-100 dark:hover:bg-rose-950/50'
                                                : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100/80 dark:hover:bg-zinc-800/80 hover:text-slate-900 dark:hover:text-zinc-100'
                                    }`}
                                >
                                    {isFlaggedTab && <Flag size={11} className="shrink-0" />}
                                    <span>{tab.value === 'all' ? 'All Products' : tab.label}</span>
                                    <span
                                        className={`px-1.5 py-0.5 rounded-md text-[11px] font-semibold tabular-nums ${
                                            isSelected
                                                ? isFlaggedTab
                                                    ? 'bg-white/20 text-white'
                                                    : 'bg-white/15 text-white dark:bg-zinc-900/15 dark:text-zinc-900'
                                                : isFlaggedTab && tab.count > 0
                                                    ? 'bg-rose-200/70 dark:bg-rose-900/60 text-rose-800 dark:text-rose-200'
                                                    : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400'
                                        }`}
                                    >
                                        {tab.count}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                    <button
                        type="button"
                        onClick={handleOpenPriceSettingsModal}
                        className="shrink-0 h-8 w-8 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50/80 dark:bg-zinc-800/80 hover:bg-orange-50 hover:border-orange-300 hover:text-orange-600 dark:hover:bg-orange-950/30 dark:hover:text-orange-400 text-slate-600 dark:text-zinc-300 flex items-center justify-center transition-colors cursor-pointer"
                        title={`Price Set Settings (Sales: +${priceSettings.salesProfitPercent}% profit, Campaign: -${priceSettings.campaignDiscountPercent}%, M Campaign: -${priceSettings.megaCampaignDiscountPercent}%)`}
                    >
                        <Settings size={15} />
                    </button>
                </div>

                {/* Search, Filter & Primary Action Bar */}
                <div className="px-3.5 py-2.5 bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="flex flex-wrap items-center gap-2 flex-1">
                        {/* Search Field */}
                        <div className="relative min-w-[220px] flex-1 max-w-sm">
                            <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-slate-400 pointer-events-none">
                                <Search size={14} />
                            </span>
                            <input
                                type="text"
                                placeholder="Search by product name or title..."
                                value={searchQuery}
                                onChange={(e) => {
                                    setSearchQuery(e.target.value)
                                    setCurrentPage(1)
                                }}
                                className="w-full h-9 pl-8 pr-8 border border-slate-200 dark:border-zinc-700 rounded-lg text-xs bg-slate-50/70 dark:bg-zinc-800/60 text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 focus:outline-none focus:bg-white dark:focus:bg-zinc-900 focus:border-slate-400 dark:focus:border-zinc-500 transition-colors"
                            />
                            {searchQuery && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSearchQuery('')
                                        setCurrentPage(1)
                                    }}
                                    className="absolute inset-y-0 right-0 flex items-center pr-2.5 text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
                                    title="Clear search"
                                >
                                    <X size={13} />
                                </button>
                            )}
                        </div>

                        {/* Store Account Switcher */}
                        <select
                            value={storeFilter}
                            onChange={(e) => {
                                setStoreFilter(e.target.value)
                                setCurrentPage(1)
                            }}
                            disabled={isStoreRestricted && stores.length === 1}
                            className="h-9 px-3 border border-slate-200 dark:border-zinc-700 rounded-lg text-xs bg-slate-50/70 dark:bg-zinc-800/60 text-slate-800 dark:text-zinc-200 focus:outline-none focus:border-slate-400 font-medium disabled:opacity-75 disabled:cursor-not-allowed"
                        >
                            {!(isStoreRestricted && stores.length === 1) && (
                                <option value="">
                                    {isStoreRestricted ? 'All Permitted Accounts' : 'All Seller Accounts'}
                                </option>
                            )}
                            {stores.map(s => (
                                <option key={s.id} value={s.id}>{s.seller_account}</option>
                            ))}
                        </select>

                        <button
                            type="button"
                            onClick={handleToggleAutoAi}
                            disabled={autoAiToggling}
                            className={`h-9 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
                                autoAiEnabled
                                    ? 'bg-purple-50 hover:bg-purple-100 dark:bg-purple-950/30 dark:hover:bg-purple-950/50 border-purple-200 dark:border-purple-800 text-purple-700 dark:text-purple-300'
                                    : 'bg-white hover:bg-slate-100 dark:bg-zinc-900 dark:hover:bg-zinc-800 border-slate-200 dark:border-zinc-700 text-slate-500 dark:text-zinc-400'
                            }`}
                            title="Toggle automatic 5-minute background AI generation for new drafts"
                        >
                            <Clock size={13} className={autoAiEnabled ? 'text-purple-600 dark:text-purple-400' : 'text-slate-400'} />
                            <span>Auto-AI: {autoAiEnabled ? 'ON' : 'OFF'}</span>
                        </button>

                        <button
                            type="button"
                            onClick={() => fetchDrafts()}
                            disabled={draftsLoading}
                            className="h-9 px-3 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                            title="Refresh product list"
                        >
                            <RefreshCw size={13} className={draftsLoading ? 'animate-spin' : ''} />
                            <span className="hidden sm:inline">Refresh</span>
                        </button>
                    </div>

                    <div className="relative shrink-0">
                        <button
                            type="button"
                            onClick={() => setIsAddMenuOpen(!isAddMenuOpen)}
                            className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 dark:bg-orange-600 dark:hover:bg-orange-500 text-white rounded-lg text-xs font-medium inline-flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer"
                        >
                            <Plus size={14} />
                            <span>Add Product</span>
                            <ChevronDown size={13} className={`transition-transform duration-150 opacity-80 ${isAddMenuOpen ? 'rotate-180' : ''}`} />
                        </button>

                        {isAddMenuOpen && (
                            <div className="absolute right-0 mt-2 w-52 bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-xl z-50 p-1.5 divide-y divide-gray-100 dark:divide-zinc-800 text-xs animate-in fade-in zoom-in-95 duration-100">
                                <div className="p-1 space-y-0.5">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setEditingDraftId(null)
                                            setRawName(''); setTitlesPerStore({}); setImages([])
                                            setDescription(''); setHighlights(['']); setCategoryId(null)
                                            setCategoryPath(''); setSellingPrice(0); setSpecialPrice(undefined)
                                            setSelectedSupplierId(''); setWholesalePrice(undefined); setCampaignPrice(undefined); setMegaCampaignPrice(undefined); setMrpPrice(undefined)
                                            setSpecialPriceFrom(today()); setSpecialPriceTo(fiveYearsFromNow())
                                            setStock(100); setWeight(0.2); setLength(10); setWidth(10); setHeight(10)
                                            setDynamicAttributes({}); setDeletedAttrKeys([]); setAiCategorySuggestion(null)
                                            setSelectedStores(isStoreRestricted && stores.length === 1 ? [stores[0].id] : [])
                                            setViewMode('add-single'); setIsAddMenuOpen(false)
                                        }}
                                        className="w-full text-left px-3 py-2.5 hover:bg-orange-50 dark:hover:bg-orange-950/30 text-gray-800 dark:text-zinc-200 rounded-lg font-medium flex items-center gap-2.5 transition-colors cursor-pointer"
                                    >
                                        <div className="w-7 h-7 rounded-lg bg-orange-100 dark:bg-orange-950/50 text-orange-600 dark:text-orange-400 flex items-center justify-center shrink-0">
                                            <Sparkles size={14} />
                                        </div>
                                        <div>
                                            <p className="font-semibold text-gray-900 dark:text-zinc-100 text-xs">Single Add</p>
                                            <p className="text-[10px] text-gray-500 dark:text-zinc-400 font-normal">Full AI Content Generation</p>
                                        </div>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleStartBulkAdd}
                                        className="w-full text-left px-3 py-2.5 hover:bg-orange-50 dark:hover:bg-orange-950/30 text-gray-800 dark:text-zinc-200 rounded-lg font-medium flex items-center gap-2.5 transition-colors cursor-pointer"
                                    >
                                        <div className="w-7 h-7 rounded-lg bg-amber-100 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                                            <Zap size={14} />
                                        </div>
                                        <div>
                                            <p className="font-semibold text-gray-900 dark:text-zinc-100 text-xs">Bulk Add</p>
                                            <p className="text-[10px] text-gray-400 font-normal">Multiple Products & Links</p>
                                        </div>
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Bulk action bar */}
                {(() => {
                    const selectedDraftsList = drafts.filter(d => selectedDraftIds.has(d.id));
                    const readyToPushCount = selectedDraftsList.filter(d => d.status === 'generated' && !isFlagged(d)).length;
                    const draftsToGenerateCount = selectedDraftsList.filter(d => (d.status === 'draft' || d.status === 'failed') && !isFlagged(d)).length;

                    return selectedDraftIds.size > 0 && (
                        <div className="rounded-xl p-3 bg-amber-50/70 dark:bg-amber-950/10 border border-amber-200/50 flex justify-between items-center shadow-sm">
                            <span className="text-xs font-semibold text-amber-800 dark:text-amber-400 flex items-center gap-1.5">
                                <Info size={14} className="text-amber-600 dark:text-amber-500" />
                                {selectedDraftIds.size} Selected | {readyToPushCount} Ready to Push
                            </span>
                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    onClick={handleBulkGenerateContent}
                                    disabled={bulkGenerating || bulkPushing || draftsToGenerateCount === 0}
                                    className="px-4 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 shadow-sm transition-all"
                                >
                                    {bulkGenerating ? <Loader2 className="animate-spin" size={12} /> : <Sparkles size={12} />}
                                    Generate AI Content ({draftsToGenerateCount})
                                </button>
                                <button
                                    type="button"
                                    onClick={handleBulkPush}
                                    disabled={bulkGenerating || bulkPushing || readyToPushCount === 0}
                                    className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 shadow-sm transition-all"
                                >
                                    {bulkPushing ? <Loader2 className="animate-spin" size={12} /> : <Send size={12} />}
                                    Push Selected ({readyToPushCount})
                                </button>
                            </div>
                        </div>
                    );
                })()}

                {/* Drafts Card List */}
                <div className="space-y-3">
                    {draftsLoading ? (
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-lg p-12 text-center text-gray-400 shadow-xs">
                            <Loader2 className="animate-spin mx-auto mb-2 text-orange-500" size={24} />
                            Loading draft listings...
                        </div>
                    ) : drafts.length === 0 ? (
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-lg p-12 text-center text-gray-400 italic shadow-xs">
                            No draft listings. Click "Add Product" to get started.
                        </div>
                    ) : (
                        (() => {
                        const filteredDrafts = drafts.filter(draft => {
                            // 1. Status & Classification Filter
                            if (statusFilter !== 'all') {
                                const classification = getDraftClassification(draft)
                                if (statusFilter === 'pushed') {
                                    if (draft.status !== 'pushed' && classification !== 'pushed') return false
                                } else if (statusFilter === 'flagged') {
                                    if (!isFlagged(draft)) return false
                                } else {
                                    if (isFlagged(draft)) return false
                                    if (statusFilter === 'qc_pass') {
                                        if (!isQcPassed(draft) || draft.status === 'pushed') return false
                                    } else if (statusFilter === 'ready') {
                                        if ((draft.status !== 'generated' && classification !== 'ready') || isQcPassed(draft)) return false
                                    } else if (statusFilter === 'image_only') {
                                        if (classification !== 'image_only') return false
                                    } else if (statusFilter === 'link_only') {
                                        if (classification !== 'link_only') return false
                                    } else if (statusFilter === 'pending') {
                                        if (classification !== 'pending' && classification !== 'name_only' && classification !== 'image_only' && classification !== 'link_only') return false
                                    }
                                }
                            }

                            // 2. Store Filter
                            if (storeFilter) {
                                const hasStore = draft.target_stores && draft.target_stores.some(st => 
                                    st === storeFilter || 
                                    stores.find(s => s.id === storeFilter)?.seller_account?.toLowerCase() === st?.toLowerCase()
                                )
                                if (!hasStore) return false
                            }

                            // 3. Search Query
                            if (searchQuery.trim()) {
                                const q = searchQuery.toLowerCase()
                                const matchRaw = draft.raw_name?.toLowerCase().includes(q)
                                const matchTitle = draft.title?.toLowerCase().includes(q)
                                const matchCategory = draft.category_path?.toLowerCase().includes(q)
                                if (!matchRaw && !matchTitle && !matchCategory) return false
                            }

                            return true
                        })

                        if (filteredDrafts.length === 0) {
                            return (
                                <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-lg p-12 text-center text-gray-400 shadow-xs">
                                    <p className="font-medium text-gray-600 dark:text-zinc-300 text-sm">No listings found matching the selected filters.</p>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setStatusFilter('all')
                                            if (!(isStoreRestricted && stores.length === 1)) {
                                                setStoreFilter('')
                                            }
                                            setSearchQuery('')
                                            setCurrentPage(1)
                                        }}
                                        className="mt-3 px-3 py-1.5 text-xs text-orange-600 dark:text-orange-400 hover:underline font-semibold"
                                    >
                                        Clear Filters
                                    </button>
                                </div>
                            )
                        }

                        // Sort order:
                        // 1. Pending / Draft / Generating
                        // 2. Ready Draft (generated / failed without QC Pass)
                        // 3. QC Pass (human verified — below Ready Draft, above Pushed)
                        // 4. Pushed
                        const getStatusGroupPriority = (draftItem: DraftListing) => {
                            if (draftItem.status === 'pushed' || draftItem.status === 'pushing') {
                                return 4;
                            }
                            if (isQcPassed(draftItem)) {
                                return 3;
                            }
                            if (draftItem.status === 'generated' || draftItem.status === 'failed' || getDraftClassification(draftItem) === 'ready') {
                                return 2;
                            }
                            return 1;
                        }

                        const sortedDrafts = [...filteredDrafts].sort((a, b) => {
                            const priorityA = getStatusGroupPriority(a);
                            const priorityB = getStatusGroupPriority(b);
                            if (priorityA !== priorityB) {
                                return priorityA - priorityB;
                            }
                            return new Date(b.created_at || '').getTime() - new Date(a.created_at || '').getTime();
                        });

                        const totalPages = Math.ceil(sortedDrafts.length / ITEMS_PER_PAGE);
                        const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
                        const paginatedDrafts = sortedDrafts.slice(startIndex, startIndex + ITEMS_PER_PAGE);

                        return (
                            <>
                                <div className="bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 rounded-xl overflow-hidden">
                                    <div className="overflow-x-auto">
                                        <div className="min-w-[880px] divide-y divide-slate-100 dark:divide-zinc-800/80">
                                            {/* Table Header */}
                                            <div className="px-4 py-2.5 bg-slate-50/80 dark:bg-zinc-900/80 border-b border-slate-200/80 dark:border-zinc-800 flex items-center gap-3.5 text-[11px] font-semibold text-slate-500 dark:text-zinc-400 tracking-wide">
                                                <div className="w-4 shrink-0" />
                                                <div className="w-[70px] shrink-0">Image</div>
                                                <div className="flex-1 grid grid-cols-12 gap-4 items-center">
                                                    <div className="col-span-5">Product &amp; SEO Title</div>
                                                    <div className="col-span-4">Category &amp; Seller Stores</div>
                                                    <div className="col-span-3 text-right pr-2">Price, Profit &amp; Status</div>
                                                </div>
                                                <div className="w-[156px] shrink-0 text-right pr-1">Actions</div>
                                            </div>

                                            {paginatedDrafts.map((draft) => (
                                                <div
                                                    key={draft.id}
                                                    onMouseEnter={() => setHoveredDraftId(draft.id)}
                                                    onMouseLeave={() => setHoveredDraftId(prev => prev === draft.id ? null : prev)}
                                                    className="px-4 py-3 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition-colors flex items-center gap-3.5 justify-between"
                                                >
                                                    <div className="flex items-center gap-3.5 flex-1 min-w-0">
                                                        {/* A. Checkbox */}
                                                        <input
                                                            type="checkbox"
                                                            checked={selectedDraftIds.has(draft.id)}
                                                            onChange={() => handleSelectDraft(draft.id)}
                                                            className="w-4 h-4 rounded border-slate-300 dark:border-zinc-600 text-slate-900 focus:ring-slate-500 shrink-0 cursor-pointer"
                                                        />

                                                        {/* A. Product Image + Photo Count */}
                                                        <div className="flex flex-col items-center flex-none w-[70px]">
                                                            <div
                                                                onClick={() => {
                                                                    setImageModalDraft(draft)
                                                                    setModalImages(draft.images ? [...draft.images] : [])
                                                                }}
                                                                className="relative cursor-pointer group"
                                                                title="Click to view & edit all photos"
                                                            >
                                                                <img
                                                                    src={draft.images?.[0] || '/placeholder.png'}
                                                                    alt="Preview"
                                                                    className="w-[68px] h-[68px] rounded-lg object-cover border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800 transition-transform group-hover:scale-[1.03]"
                                                                />
                                                                <div className="absolute inset-0 bg-black/35 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white">
                                                                    <Pencil size={13} />
                                                                </div>
                                                                {draft.images && draft.images.length > 1 && (
                                                                    <span className="absolute bottom-1 right-1 bg-slate-900/80 text-[9px] text-white px-1 py-0.5 rounded font-semibold leading-none">
                                                                        +{draft.images.length - 1}
                                                                    </span>
                                                                )}
                                                            </div>

                                                            <div className="w-[68px] mt-1" title={`Image count: ${draft.images?.length || 0}/8`}>
                                                                <div className="w-full h-1 bg-slate-200 dark:bg-zinc-700 rounded-full overflow-hidden">
                                                                    <div
                                                                        className={`h-full transition-all duration-300 ${
                                                                            (draft.images?.length || 0) > 3
                                                                                ? 'w-full bg-emerald-500'
                                                                                : (draft.images?.length || 0) >= 2
                                                                                    ? 'w-2/3 bg-amber-400'
                                                                                    : (draft.images?.length || 0) === 1
                                                                                        ? 'w-1/3 bg-amber-400'
                                                                                        : 'w-0 bg-slate-300'
                                                                        }`}
                                                                    />
                                                                </div>
                                                                <span className={`text-[10px] font-medium block text-center mt-0.5 tabular-nums ${
                                                                    (draft.images?.length || 0) > 3
                                                                        ? 'text-emerald-600 dark:text-emerald-400'
                                                                        : (draft.images?.length || 0) > 0
                                                                            ? 'text-amber-600 dark:text-amber-400'
                                                                            : 'text-slate-400'
                                                                }`}>
                                                                    {(draft.images?.length || 0)}/8
                                                                </span>
                                                            </div>
                                                        </div>

                                                        {/* Main Info Grid */}
                                                        <div className="flex-1 grid grid-cols-12 gap-4 items-center min-w-0">
                                                            {/* B & C: Product Info + Image Management */}
                                                            <div className="col-span-5 min-w-0 flex flex-col justify-center">
                                                                <span className="font-semibold text-slate-900 dark:text-zinc-100 block truncate text-[13.5px] leading-snug" title={draft.raw_name}>
                                                                    {draft.raw_name}
                                                                </span>
                                                                <div className="mt-0.5 flex items-start gap-1 min-w-0">
                                                                    {draft.title ? (
                                                                        <>
                                                                            <span className="text-xs text-slate-600 dark:text-zinc-400 line-clamp-2 leading-snug flex-1 min-w-0" title={draft.title}>
                                                                                {draft.title}
                                                                            </span>
                                                                            <button
                                                                                type="button"
                                                                                onClick={(e) => {
                                                                                    e.stopPropagation()
                                                                                    navigator.clipboard.writeText(draft.title || '')
                                                                                    setCopiedTitleId(draft.id)
                                                                                    setTimeout(() => setCopiedTitleId(null), 2000)
                                                                                }}
                                                                                className="shrink-0 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
                                                                                title={copiedTitleId === draft.id ? 'Copied!' : 'Copy SEO Title'}
                                                                            >
                                                                                {copiedTitleId === draft.id ? (
                                                                                    <Check size={12} className="text-emerald-600" />
                                                                                ) : (
                                                                                    <Copy size={12} />
                                                                                )}
                                                                            </button>
                                                                        </>
                                                                    ) : (
                                                                        <span className="italic text-slate-400 text-xs">AI Content Not Generated</span>
                                                                    )}
                                                                </div>

                                                                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenAiStudioForDraft(draft)
                                                                        }}
                                                                        className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 border border-slate-200/80 dark:border-zinc-700 hover:bg-slate-200/70 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
                                                                        title="Generate pure white studio cover & AI lifestyle scenes"
                                                                    >
                                                                        <Sparkles size={11} className="text-orange-500" />
                                                                        AI Image Studio
                                                                    </button>

                                                                    <button
                                                                        type="button"
                                                                        disabled={pastingDraftId === draft.id}
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handlePasteToDraftRow(draft, false)
                                                                        }}
                                                                        className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-50"
                                                                        title="Paste copied image as Primary Cover (or hover row & press Ctrl+V)"
                                                                    >
                                                                        {pastingDraftId === draft.id ? (
                                                                            <Loader2 size={11} className="animate-spin" />
                                                                        ) : pastedSuccessId === draft.id ? (
                                                                            <Check size={11} className="text-emerald-600" />
                                                                        ) : (
                                                                            <Copy size={11} className="text-slate-400" />
                                                                        )}
                                                                        {pastedSuccessId === draft.id ? 'Pasted!' : 'Paste Image'}
                                                                    </button>

                                                                    <button
                                                                        type="button"
                                                                        disabled={pastingDraftId === draft.id}
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handlePasteToDraftRow(draft, true)
                                                                        }}
                                                                        className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-50"
                                                                        title="Paste copied image and replace old raw images"
                                                                    >
                                                                        Paste &amp; Replace
                                                                    </button>
                                                                </div>
                                                            </div>

                                                            {/* D & E: Category & Seller Accounts */}
                                                            <div className="col-span-4 flex flex-col min-w-0">
                                                                <div className="flex items-center gap-1 min-w-0">
                                                                    <span
                                                                        onClick={() => handleOpenCategoryModal(draft)}
                                                                        className="text-xs font-medium text-slate-700 dark:text-zinc-300 truncate cursor-pointer hover:text-slate-950 dark:hover:text-white transition-colors"
                                                                        title={draft.category_path || 'Click to edit category & specifications'}
                                                                    >
                                                                        {draft.category_path || 'No Category Selected'}
                                                                    </span>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenCategoryModal(draft)
                                                                        }}
                                                                        className="shrink-0 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
                                                                        title="Edit Category & Product Specifications"
                                                                    >
                                                                        <Pencil size={11} />
                                                                    </button>
                                                                </div>

                                                                <div className="flex items-center flex-wrap gap-1 mt-1.5">
                                                                    {draft.target_stores && draft.target_stores.length > 0 ? (
                                                                        <>
                                                                            {draft.target_stores.map(storeId => {
                                                                                const sName = stores.find(s => s.id === storeId)?.seller_account || 'Account'
                                                                                return (
                                                                                    <span
                                                                                        key={storeId}
                                                                                        onClick={() => handleOpenStoreModal(draft)}
                                                                                        className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 border border-slate-200/80 dark:border-zinc-700 rounded-md font-medium hover:bg-slate-200/70 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
                                                                                        title="Click to edit seller account"
                                                                                    >
                                                                                        <Store size={10} className="shrink-0 text-slate-500 dark:text-zinc-400" />
                                                                                        {sName}
                                                                                    </span>
                                                                                )
                                                                            })}
                                                                            <button
                                                                                type="button"
                                                                                onClick={(e) => {
                                                                                    e.stopPropagation()
                                                                                    handleOpenStoreModal(draft)
                                                                                }}
                                                                                className="shrink-0 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
                                                                                title="Edit Seller Accounts"
                                                                            >
                                                                                <Pencil size={11} />
                                                                            </button>
                                                                        </>
                                                                    ) : (
                                                                        <button
                                                                            type="button"
                                                                            onClick={(e) => {
                                                                                e.stopPropagation()
                                                                                handleOpenStoreModal(draft)
                                                                            }}
                                                                            className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200 border border-dashed border-slate-300 dark:border-zinc-700 rounded-md font-medium transition-colors cursor-pointer"
                                                                            title="Select Seller Account"
                                                                        >
                                                                            <Store size={10} className="shrink-0" />
                                                                            <span>Select Seller Account</span>
                                                                            <Pencil size={10} className="shrink-0 ml-0.5" />
                                                                        </button>
                                                                    )}
                                                                </div>

                                                                {(() => {
                                                                    const pLink = draft.product_link || draft.attributes?.product_link
                                                                    if (!pLink) return null
                                                                    let hostname = 'link'
                                                                    try {
                                                                        hostname = new URL(pLink).hostname.replace('www.', '')
                                                                    } catch {
                                                                        hostname = 'link'
                                                                    }
                                                                    return (
                                                                        <a
                                                                            href={pLink}
                                                                            target="_blank"
                                                                            rel="noopener noreferrer"
                                                                            onClick={(e) => e.stopPropagation()}
                                                                            className="inline-flex items-center gap-1 text-[10px] font-medium text-blue-600 dark:text-blue-400 hover:underline max-w-[200px] truncate mt-1"
                                                                            title={pLink}
                                                                        >
                                                                            <ExternalLink size={10} className="shrink-0" />
                                                                            <span>{hostname}</span>
                                                                        </a>
                                                                    )
                                                                })()}
                                                            </div>

                                                            {/* F & G: Pricing, Profit & Status */}
                                                            <div className="col-span-3 flex flex-col items-end justify-center min-w-0 pr-2">
                                                                <div className="flex items-center gap-1">
                                                                    <div className="flex items-baseline gap-1.5 tabular-nums">
                                                                        {draft.special_price ? (
                                                                            <>
                                                                                <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                                                                                    NPR {draft.special_price}
                                                                                </span>
                                                                                <span className="text-[11px] text-slate-400 line-through">
                                                                                    NPR {draft.price || 0}
                                                                                </span>
                                                                            </>
                                                                        ) : (
                                                                            <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                                                                                {draft.price ? `NPR ${draft.price}` : 'Price: N/A'}
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenPriceModal(draft)
                                                                        }}
                                                                        className="shrink-0 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
                                                                        title="Edit Regular & Special Price"
                                                                    >
                                                                        <Pencil size={11} />
                                                                    </button>
                                                                </div>

                                                                {(() => {
                                                                    const effectiveSelling = draft.special_price || draft.price
                                                                    const profitInfo = computeProfitInfo(draft.category_path, effectiveSelling, draft.wholesale_price)
                                                                    const suggestedInfo = isDraftReadyToPublish(draft)
                                                                        ? computeSuggestedPriceInfo(draft.category_path, draft.wholesale_price)
                                                                        : null

                                                                    if (!profitInfo && !suggestedInfo) return null

                                                                    return (
                                                                        <>
                                                                            {suggestedInfo && (
                                                                                <div
                                                                                    className="mt-0.5 text-right tabular-nums"
                                                                                    title={suggestedInfo.isLoading
                                                                                        ? 'Calculating suggested price for category commission...'
                                                                                        : `Suggested Sales (${suggestedInfo.salesProfitPercent}% Profit): NPR ${suggestedInfo.suggestedPrice} | Campaign (-${suggestedInfo.campaignDiscountPercent}%): NPR ${suggestedInfo.suggestedCampaignPrice} | M Campaign (-${suggestedInfo.megaCampaignDiscountPercent}%): NPR ${suggestedInfo.suggestedMegaCampaignPrice} (${suggestedInfo.totalCommRate.toFixed(2)}% comm)`}
                                                                                >
                                                                                    <span className="text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                                                                                        {suggestedInfo.isLoading
                                                                                            ? 'Suggested: ...'
                                                                                            : `Suggested: NPR ${suggestedInfo.suggestedPrice}`}
                                                                                    </span>
                                                                                </div>
                                                                            )}
                                                                            {profitInfo && (
                                                                                profitInfo.hasWholesale ? (
                                                                                    <div className="mt-0.5 text-right tabular-nums" title={`Category commission ~${profitInfo.commRate}% + Daraz fees deducted. Net Payout: NPR ${profitInfo.receivableAmount}`}>
                                                                                        <span className={`text-[11px] font-medium ${
                                                                                            profitInfo.isPositive
                                                                                                ? 'text-emerald-600 dark:text-emerald-400'
                                                                                                : 'text-rose-600 dark:text-rose-400'
                                                                                        }`}>
                                                                                            {profitInfo.isPositive ? '+' : ''}Rs. {profitInfo.profit} profit
                                                                                        </span>
                                                                                    </div>
                                                                                ) : (
                                                                                    <div className="mt-0.5 text-right tabular-nums" title={`Category commission ~${profitInfo.commRate}% + Daraz fees deducted`}>
                                                                                        <span className="text-[11px] text-slate-500 dark:text-zinc-400 font-medium">
                                                                                            Payout: NPR {profitInfo.receivableAmount}
                                                                                        </span>
                                                                                    </div>
                                                                                )
                                                                            )}
                                                                        </>
                                                                    )
                                                                })()}

                                                                <div className="mt-1">
                                                                    {statusBadge(draft.status, draft)}
                                                                </div>
                                                                {isFlagged(draft) && (
                                                                    <div
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenFlagModal(draft)
                                                                        }}
                                                                        className="mt-1 inline-flex items-center gap-1 max-w-[215px] px-2 py-0.5 rounded bg-rose-50 dark:bg-rose-950/30 border border-rose-200/80 dark:border-rose-900/50 text-[10px] font-medium text-rose-700 dark:text-rose-300 cursor-pointer hover:bg-rose-100/80 dark:hover:bg-rose-950/50 transition-colors"
                                                                        title={`Flagged: ${getFlagReason(draft) || 'Needs verification'} (Click to edit reason)`}
                                                                    >
                                                                        <AlertTriangle size={10} className="shrink-0 text-rose-500" />
                                                                        <span className="truncate">{getFlagReason(draft) || 'Needs verification'}</span>
                                                                    </div>
                                                                )}
                                                                {draft.status === 'failed' && draft.error && (
                                                                    <div className="mt-1 text-[10px] text-rose-600 dark:text-rose-400 text-right max-w-[200px] truncate cursor-help" title={draft.error}>
                                                                        {draft.error}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        </div>
                                                    </div>

                                                    {/* H. Actions Column */}
                                                    <div className="flex-none flex items-center gap-1.5 border-l border-slate-100 dark:border-zinc-800 pl-3.5 min-w-[156px] justify-end">
                                                        {canViewListing(draft) && (
                                                            <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation()
                                                                    setViewActiveImageIdx(0)
                                                                    setViewModalDraft(draft)
                                                                }}
                                                                className="h-7 px-2.5 rounded-md text-xs font-medium bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200 border border-slate-200 dark:border-zinc-700 transition-colors inline-flex items-center gap-1 cursor-pointer"
                                                                title="View complete product details & verify QC Pass"
                                                            >
                                                                <Eye size={12} className="text-slate-500 dark:text-zinc-400" />
                                                                View
                                                            </button>
                                                        )}

                                                        <div className="flex flex-col gap-1 min-w-[96px]">
                                                {/* 0. Flagged Status Action Group */}
                                                {isFlagged(draft) && draft.status !== 'pushed' && draft.status !== 'pushing' && (
                                                    <>
                                                        <button
                                                            type="button"
                                                            onClick={(e) => {
                                                                e.stopPropagation()
                                                                handleResolveFlag(draft)
                                                            }}
                                                            disabled={flagSavingId === draft.id}
                                                            className="px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-md transition-all flex items-center gap-1.5 text-xs font-semibold justify-center disabled:opacity-50 shadow-xs cursor-pointer"
                                                            title="Mark issue as resolved and return to normal workflow queue"
                                                        >
                                                            {flagSavingId === draft.id ? (
                                                                <Loader2 size={12} className="animate-spin" />
                                                            ) : (
                                                                <CheckCircle2 size={12} />
                                                            )}
                                                            Resolve
                                                        </button>
                                                        <div className="relative w-full" data-dropdown-container>
                                                            <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation()
                                                                    setActiveDropdownId(activeDropdownId === draft.id ? null : draft.id)
                                                                    setPublishDropdownId(null)
                                                                }}
                                                                className={`w-full px-2.5 py-1.5 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-zinc-800 text-gray-600 dark:text-zinc-400 rounded-md transition-colors flex items-center gap-1.5 text-xs font-semibold justify-start ${activeDropdownId === draft.id ? 'bg-gray-100 text-gray-700 dark:bg-zinc-800' : ''}`}
                                                                title="More Actions"
                                                            >
                                                                <MoreVertical size={14} />
                                                                More
                                                            </button>

                                                            {activeDropdownId === draft.id && (
                                                                <div className="absolute right-0 bottom-full sm:bottom-auto sm:top-full mt-1 mb-1 sm:mb-0 w-36 bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 rounded-lg shadow-xl z-50 py-1 text-xs text-left animate-in fade-in duration-100">
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleEditDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-orange-50 dark:hover:bg-orange-950/30 text-gray-700 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Edit3 size={13} className="text-orange-500" />
                                                                        Edit Listing
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenFlagModal(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-700 dark:text-rose-300 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Flag size={13} className="text-rose-500" />
                                                                        Edit Flag Reason
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenAiStudioForDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-amber-50 dark:hover:bg-amber-950/30 text-gray-700 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Sparkles size={13} className="text-amber-500" />
                                                                        AI Studio
                                                                    </button>
                                                                    <div className="border-t border-gray-100 dark:border-zinc-700 my-0.5" />
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleDeleteDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-red-50 dark:hover:bg-red-950/30 text-rose-600 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Trash2 size={13} />
                                                                        Delete
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </div>
                                                    </>
                                                )}

                                                {/* 1. Draft/Failed/Generating Status Action Group (when not Flagged & not QC Passed) */}
                                                {!isFlagged(draft) && (draft.status === 'draft' || draft.status === 'failed' || draft.status === 'generating') && !isQcPassed(draft) && (
                                                    <>
                                                        <button
                                                            type="button"
                                                            onClick={() => handleSingleGenerate(draft)}
                                                            disabled={draft.status === 'generating' || generatingId === draft.id}
                                                            className="px-2.5 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-md transition-all flex items-center gap-1.5 text-xs font-semibold justify-center disabled:opacity-50 shadow-xs"
                                                            title="Generate AI Content"
                                                        >
                                                            {draft.status === 'generating' || generatingId === draft.id ? (
                                                                <Loader2 size={12} className="animate-spin" />
                                                            ) : (
                                                                <Sparkles size={12} />
                                                            )}
                                                            Generate AI
                                                        </button>
                                                        {autoAiEnabled && !isFlagged(draft) && draft.status === 'draft' && draft.auto_ai_scheduled_at && (() => {
                                                            const label = formatAutoAiCountdown(draft.auto_ai_scheduled_at)
                                                            if (!label) return null
                                                            return (
                                                                <div className="flex items-center justify-between gap-1 px-2 py-0.5 rounded bg-purple-50 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800/60 text-[10px] font-medium text-purple-700 dark:text-purple-300">
                                                                    <span className="inline-flex items-center gap-1 truncate" title="Auto-AI will run automatically after timer">
                                                                        <Clock size={10} className="shrink-0" />
                                                                        {label}
                                                                    </span>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleCancelAutoAi(draft.id)
                                                                        }}
                                                                        className="hover:text-red-600 dark:hover:text-red-400 transition-colors cursor-pointer"
                                                                        title="Cancel Auto-AI for this draft"
                                                                    >
                                                                        <X size={10} />
                                                                    </button>
                                                                </div>
                                                            )
                                                        })()}
                                                        <div className="relative w-full" data-dropdown-container>
                                                            <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation()
                                                                    setActiveDropdownId(activeDropdownId === draft.id ? null : draft.id)
                                                                    setPublishDropdownId(null)
                                                                }}
                                                                className={`w-full px-2.5 py-1.5 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-zinc-800 text-gray-600 dark:text-zinc-400 rounded-md transition-colors flex items-center gap-1.5 text-xs font-semibold justify-start ${activeDropdownId === draft.id ? 'bg-gray-100 text-gray-700 dark:bg-zinc-800' : ''}`}
                                                                title="More Actions"
                                                            >
                                                                <MoreVertical size={14} />
                                                                More
                                                            </button>
                                                            
                                                            {activeDropdownId === draft.id && (
                                                                <div className="absolute right-0 bottom-full sm:bottom-auto sm:top-full mt-1 mb-1 sm:mb-0 w-36 bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 rounded-lg shadow-xl z-50 py-1 text-xs text-left animate-in fade-in duration-100">
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleEditDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-orange-50 dark:hover:bg-orange-950/30 text-gray-700 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Edit3 size={13} className="text-orange-500" />
                                                                        Edit Listing
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenAiStudioForDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-amber-50 dark:hover:bg-amber-950/30 text-gray-700 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Sparkles size={13} className="text-amber-500" />
                                                                        AI Studio
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenFlagModal(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-700 dark:text-rose-300 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Flag size={13} className="text-rose-500" />
                                                                        Flag Issue
                                                                    </button>
                                                                    <div className="border-t border-gray-100 dark:border-zinc-700 my-0.5" />
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleDeleteDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-red-50 dark:hover:bg-red-950/30 text-rose-600 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Trash2 size={13} />
                                                                        Delete
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </div>
                                                    </>
                                                )}

                                                {/* 2. Ready (Generated) or QC Pass Status Action Group (when not Flagged) */}
                                                {!isFlagged(draft) && (draft.status === 'generated' || (isQcPassed(draft) && draft.status !== 'pushed' && draft.status !== 'pushing')) && (
                                                    <>
                                                        <div className="relative" data-dropdown-container>
                                                            <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation()
                                                                    setPublishDropdownId(publishDropdownId === draft.id ? null : draft.id)
                                                                    setActiveDropdownId(null)
                                                                }}
                                                                className={`w-full px-2.5 py-1.5 text-white rounded-md transition-all flex items-center gap-1.5 text-xs font-semibold justify-center shadow-xs cursor-pointer ${
                                                                    isQcPassed(draft)
                                                                        ? 'bg-emerald-600 hover:bg-emerald-700 ring-1 ring-emerald-500/30'
                                                                        : 'bg-sky-500 hover:bg-sky-600'
                                                                }`}
                                                                title={isQcPassed(draft) ? 'QC Pass Verified — Click to Push to Daraz or Mark Already Pushed' : 'Publish Options'}
                                                            >
                                                                {isQcPassed(draft) ? (
                                                                    <>
                                                                        <ShieldCheck size={13} />
                                                                        QC Pass
                                                                    </>
                                                                ) : (
                                                                    <>
                                                                        <Send size={12} />
                                                                        Publish
                                                                    </>
                                                                )}
                                                                <ChevronDown size={11} className={`transition-transform duration-150 ${publishDropdownId === draft.id ? 'rotate-180' : ''}`} />
                                                            </button>

                                                            {publishDropdownId === draft.id && (
                                                                <div className="absolute right-0 bottom-full sm:bottom-auto sm:top-full mt-1 mb-1 sm:mb-0 w-44 bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 rounded-lg shadow-xl z-50 py-1 text-xs text-left animate-in fade-in zoom-in-95 duration-100">
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            setPublishDropdownId(null)
                                                                            handleQuickPush(draft)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 text-gray-800 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Send size={13} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                                                                        <div>
                                                                            <span className="font-semibold block text-gray-900 dark:text-zinc-100">Push to Daraz</span>
                                                                            <span className="text-[10px] text-gray-500 dark:text-zinc-400 block leading-tight">Direct push via API</span>
                                                                        </div>
                                                                    </button>
                                                                    <div className="border-t border-gray-100 dark:border-zinc-700/60 my-0.5" />
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            setPublishDropdownId(null)
                                                                            openAlreadyPushedModal(draft)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-blue-50 dark:hover:bg-blue-950/30 text-gray-800 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <CheckCircle2 size={13} className="text-blue-600 dark:text-blue-400 shrink-0" />
                                                                        <div>
                                                                            <span className="font-semibold block text-gray-900 dark:text-zinc-100">Already Pushed</span>
                                                                            <span className="text-[10px] text-gray-500 dark:text-zinc-400 block leading-tight">Directly listed on Daraz</span>
                                                                        </div>
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </div>
                                                        <div className="relative w-full" data-dropdown-container>
                                                            <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation()
                                                                    setActiveDropdownId(activeDropdownId === draft.id ? null : draft.id)
                                                                    setPublishDropdownId(null)
                                                                }}
                                                                className={`w-full px-2.5 py-1.5 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-zinc-800 text-gray-600 dark:text-zinc-400 rounded-md transition-colors flex items-center gap-1.5 text-xs font-semibold justify-start ${activeDropdownId === draft.id ? 'bg-gray-100 text-gray-700 dark:bg-zinc-800' : ''}`}
                                                                title="More Actions"
                                                            >
                                                                <MoreVertical size={14} />
                                                                More
                                                            </button>
                                                            
                                                            {activeDropdownId === draft.id && (
                                                                <div className="absolute right-0 bottom-full sm:bottom-auto sm:top-full mt-1 mb-1 sm:mb-0 w-36 bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 rounded-lg shadow-xl z-50 py-1 text-xs text-left animate-in fade-in duration-100">
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleEditDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-orange-50 dark:hover:bg-orange-950/30 text-gray-700 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Edit3 size={13} className="text-orange-500" />
                                                                        Edit Listing
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenAiStudioForDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-amber-50 dark:hover:bg-amber-950/30 text-gray-700 dark:text-zinc-200 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Sparkles size={13} className="text-amber-500" />
                                                                        AI Studio
                                                                    </button>
                                                                    {isQcPassed(draft) && (
                                                                        <button
                                                                            type="button"
                                                                            onClick={(e) => {
                                                                                e.stopPropagation()
                                                                                setActiveDropdownId(null)
                                                                                handleToggleQcPass(draft, false)
                                                                            }}
                                                                            className="w-full text-left px-3 py-2 hover:bg-teal-50 dark:hover:bg-teal-950/30 text-teal-700 dark:text-teal-300 flex items-center gap-2 font-medium transition-colors"
                                                                        >
                                                                            <ShieldCheck size={13} />
                                                                            Undo QC Pass
                                                                        </button>
                                                                    )}
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleOpenFlagModal(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-700 dark:text-rose-300 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Flag size={13} className="text-rose-500" />
                                                                        Flag Issue
                                                                    </button>
                                                                    <div className="border-t border-gray-100 dark:border-zinc-700 my-0.5" />
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation()
                                                                            handleDeleteDraft(draft)
                                                                            setActiveDropdownId(null)
                                                                        }}
                                                                        className="w-full text-left px-3 py-2 hover:bg-red-50 dark:hover:bg-red-950/30 text-rose-600 flex items-center gap-2 font-medium transition-colors"
                                                                    >
                                                                        <Trash2 size={13} />
                                                                        Delete
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </div>
                                                    </>
                                                )}

                                                {/* 3. Pushed Status Action Group (Edit & Delete Available) */}
                                                {(draft.status === 'pushed' || draft.status === 'pushing') && (
                                                    <div className="flex flex-col gap-1 w-full">
                                                        <button
                                                            type="button"
                                                            onClick={(e) => {
                                                                e.stopPropagation()
                                                                handleEditDraft(draft)
                                                            }}
                                                            disabled={draft.status === 'pushing'}
                                                            className="px-2.5 py-1.5 hover:bg-orange-50 hover:text-orange-600 dark:hover:bg-orange-950/20 text-gray-600 dark:text-zinc-400 rounded-md transition-colors flex items-center gap-1.5 text-xs font-semibold justify-center disabled:opacity-50"
                                                            title="Edit Details"
                                                        >
                                                            <Edit3 size={13} />
                                                            Edit
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={(e) => {
                                                                e.stopPropagation()
                                                                handleDeleteDraft(draft)
                                                            }}
                                                            disabled={draft.status === 'pushing'}
                                                            className="px-2.5 py-1.5 hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/20 text-gray-500 dark:text-zinc-400 rounded-md transition-colors flex items-center gap-1.5 text-xs font-semibold justify-center disabled:opacity-50"
                                                            title="Delete Draft"
                                                        >
                                                            <Trash2 size={13} />
                                                            Delete
                                                        </button>
                                                    </div>
                                                )}
                                                </div>
                                            </div>
                                        </div>
                                    ))}
                                        </div>
                                    </div>
                                </div>

                                    {/* Pagination Controls */}
                                    {sortedDrafts.length > ITEMS_PER_PAGE && (
                                        <div className="flex justify-between items-center bg-white dark:bg-zinc-900 px-4 py-2.5 border border-slate-200/90 dark:border-zinc-800 rounded-xl mt-3">
                                            <span className="text-xs text-slate-500 dark:text-zinc-400 tabular-nums">
                                                Showing {startIndex + 1} to {Math.min(startIndex + ITEMS_PER_PAGE, sortedDrafts.length)} of {sortedDrafts.length} listings
                                            </span>
                                            <div className="flex items-center gap-2">
                                                <button
                                                    type="button"
                                                    disabled={currentPage === 1}
                                                    onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
                                                    className="h-7 px-2.5 border border-slate-200 dark:border-zinc-700 rounded-md text-xs bg-white hover:bg-slate-50 dark:bg-zinc-800 disabled:opacity-50 font-medium cursor-pointer"
                                                >
                                                    Previous
                                                </button>
                                                <span className="text-xs font-medium text-slate-700 dark:text-zinc-300 tabular-nums">
                                                    Page {currentPage} of {totalPages}
                                                </span>
                                                <button
                                                    type="button"
                                                    disabled={currentPage === totalPages}
                                                    onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
                                                    className="h-7 px-2.5 border border-slate-200 dark:border-zinc-700 rounded-md text-xs bg-white hover:bg-slate-50 dark:bg-zinc-800 disabled:opacity-50 font-medium cursor-pointer"
                                                >
                                                    Next
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                </>
                            );
                        })()
                    )}
                </div>

                {/* ── 1. Image Gallery & Desktop Upload Modal ──────────────── */}
                {imageModalDraft && (
                    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-2xl w-full flex flex-col max-h-[90vh] overflow-hidden">
                            {/* Header */}
                            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-zinc-800">
                                <div className="min-w-0 flex-1 mr-3">
                                    <div className="flex items-center gap-2">
                                        <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                            Product Photos
                                            <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-orange-50 text-orange-600 dark:bg-orange-950/30 dark:text-orange-400 border border-orange-200 dark:border-orange-900/30">
                                                {modalImages.length}/8
                                            </span>
                                        </h3>
                                        {modalImages.length > 0 && (
                                            <button
                                                type="button"
                                                onClick={handleOpenAiStudioFromGallery}
                                                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold text-white bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-600 hover:to-amber-600 rounded-md transition-all shadow-xs cursor-pointer"
                                                title="Transform with AI Studio"
                                            >
                                                <Sparkles size={12} />
                                                AI Studio
                                            </button>
                                        )}
                                        {modalImages.length > 0 && (
                                            <button
                                                type="button"
                                                onClick={handleDownloadAllImages}
                                                disabled={isDownloadingAll}
                                                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-gray-700 dark:text-zinc-200 bg-gray-100 dark:bg-zinc-800 hover:bg-orange-50 hover:text-orange-600 dark:hover:bg-orange-950/30 dark:hover:text-orange-400 border border-gray-200 dark:border-zinc-700 rounded-md transition-colors disabled:opacity-50"
                                                title="Download all photos"
                                            >
                                                {isDownloadingAll ? (
                                                    <Loader2 size={12} className="animate-spin text-orange-600" />
                                                ) : (
                                                    <Download size={12} />
                                                )}
                                                <span>Download All</span>
                                            </button>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-1.5 mt-0.5 max-w-md min-w-0">
                                        <p className="text-xs text-gray-500 dark:text-zinc-400 truncate" title={imageModalDraft.title || imageModalDraft.raw_name}>
                                            {imageModalDraft.title || imageModalDraft.raw_name}
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const textToCopy = imageModalDraft.title || imageModalDraft.raw_name || ''
                                                navigator.clipboard.writeText(textToCopy)
                                                setCopiedTitleId('modal-img-' + imageModalDraft.id)
                                                setTimeout(() => setCopiedTitleId(null), 2000)
                                            }}
                                            className="shrink-0 p-1 text-gray-400 hover:text-amber-600 dark:hover:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 rounded transition-colors"
                                            title={copiedTitleId === 'modal-img-' + imageModalDraft.id ? 'Copied!' : 'Copy Product Title'}
                                        >
                                            {copiedTitleId === 'modal-img-' + imageModalDraft.id ? (
                                                <Check size={12} className="text-emerald-500" />
                                            ) : (
                                                <Copy size={12} />
                                            )}
                                        </button>
                                        {copiedTitleId === 'modal-img-' + imageModalDraft.id && (
                                            <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                                                Copied!
                                            </span>
                                        )}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setImageModalDraft(null)}
                                    className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    <X size={18} />
                                </button>
                            </div>

                            {/* Gallery Content */}
                            <div className="p-5 overflow-y-auto flex-1 space-y-4">
                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                    {modalImages.map((url, idx) => {
                                        const metaList = Array.isArray(imageModalDraft.attributes?._images_meta)
                                            ? imageModalDraft.attributes._images_meta
                                            : []
                                        const imgMeta = metaList.find((m: any) => m?.url === url)
                                        const roleLabel =
                                            imgMeta?.role === 'original' ? 'Original'
                                            : imgMeta?.role === 'premium_cover' ? 'Premium'
                                            : imgMeta?.role === 'white_bg' ? 'White BG'
                                            : null
                                        return (
                                        <div
                                            key={idx}
                                            className={`relative group rounded-lg overflow-hidden border-2 bg-gray-50 dark:bg-zinc-800 aspect-square ${
                                                idx === 0 ? 'border-orange-500 shadow-sm' : 'border-gray-200 dark:border-zinc-700'
                                            }`}
                                        >
                                            <img src={getCachedImageUrl(url, 384)} alt={`Photo ${idx + 1}`} className="w-full h-full object-cover" />

                                            <div className="absolute top-1.5 left-1.5 z-10 flex flex-col gap-1 items-start pointer-events-none">
                                                {idx === 0 && (
                                                    <span className="bg-orange-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded shadow-xs">
                                                        Main
                                                    </span>
                                                )}
                                                {roleLabel && (
                                                    <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded shadow-xs ${
                                                        imgMeta?.role === 'original'
                                                            ? 'bg-amber-600/90 text-white'
                                                            : imgMeta?.role === 'premium_cover'
                                                            ? 'bg-indigo-600/90 text-white'
                                                            : 'bg-slate-700/85 text-white'
                                                    }`}>
                                                        {roleLabel}
                                                    </span>
                                                )}
                                            </div>

                                            {/* Top-Right Action Buttons: Download & Delete (all images including Original can be deleted) */}
                                            <div className="absolute top-1.5 right-1.5 z-10 flex items-center gap-1">
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        handleDownloadModalImage(url, idx)
                                                    }}
                                                    disabled={downloadingIndices.has(idx)}
                                                    className="p-1.5 bg-black/60 hover:bg-orange-600 text-white rounded-md backdrop-blur-xs transition-colors shadow-xs flex items-center justify-center disabled:opacity-50"
                                                    title="Download photo"
                                                >
                                                    {downloadingIndices.has(idx) ? (
                                                        <Loader2 size={12} className="animate-spin text-white" />
                                                    ) : (
                                                        <Download size={12} />
                                                    )}
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        setModalImages(prev => prev.filter((_, i) => i !== idx))
                                                    }}
                                                    className="p-1.5 bg-red-600/90 hover:bg-red-600 text-white rounded-md shadow-xs transition-opacity opacity-90 sm:opacity-0 sm:group-hover:opacity-100 flex items-center justify-center cursor-pointer"
                                                    title={roleLabel === 'Original' ? 'Delete original raw photo' : 'Delete photo'}
                                                >
                                                    <Trash2 size={12} />
                                                </button>
                                            </div>

                                            {/* Hover Overlay for Reordering / Set as Main */}
                                            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col justify-end p-2 pointer-events-none">
                                                {idx !== 0 && (
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            const updated = [url, ...modalImages.filter((_, i) => i !== idx)]
                                                            setModalImages(updated)
                                                        }}
                                                        className="w-full py-1 bg-white/90 hover:bg-white text-gray-900 text-[10px] font-bold rounded shadow-xs transition-colors pointer-events-auto cursor-pointer"
                                                    >
                                                        Set as Main
                                                    </button>
                                                )}
                                            </div>
                                        </div>
                                        )
                                    })}

                                    {/* Upload from Desktop Tile */}
                                    {modalImages.length < 8 && (
                                        <>
                                            <label className={`relative flex flex-col items-center justify-center rounded-lg border-2 border-dashed border-orange-300 dark:border-orange-900/40 bg-orange-50/50 dark:bg-orange-950/10 hover:bg-orange-50 dark:hover:bg-orange-950/20 cursor-pointer aspect-square p-3 transition-colors ${
                                                imageModalUploading ? 'opacity-60 pointer-events-none' : ''
                                            }`}>
                                                {imageModalUploading ? (
                                                    <Loader2 size={24} className="animate-spin text-orange-600 mb-1" />
                                                ) : (
                                                    <Upload size={22} className="text-orange-600 dark:text-orange-400 mb-1" />
                                                )}
                                                <span className="text-[11px] font-bold text-orange-700 dark:text-orange-300 text-center">
                                                    {imageModalUploading ? 'Uploading...' : 'Add Photos'}
                                                </span>
                                                <span className="text-[9px] text-orange-600/70 dark:text-orange-400/70 text-center">
                                                    from Desktop
                                                </span>
                                                <input
                                                    type="file"
                                                    accept="image/*"
                                                    multiple
                                                    disabled={imageModalUploading}
                                                    onChange={handleModalDesktopUpload}
                                                    className="hidden"
                                                />
                                            </label>

                                            <button
                                                type="button"
                                                disabled={imageModalUploading}
                                                onClick={() => handlePasteToImageModal(false)}
                                                className={`relative flex flex-col items-center justify-center rounded-lg border-2 border-dashed border-emerald-300 dark:border-emerald-900/40 bg-emerald-50/50 dark:bg-emerald-950/10 hover:bg-emerald-50 dark:hover:bg-emerald-950/20 cursor-pointer aspect-square p-3 transition-colors ${
                                                    imageModalUploading ? 'opacity-60 pointer-events-none' : ''
                                                }`}
                                                title="Paste copied image from Gemini or ChatGPT (or press Ctrl+V)"
                                            >
                                                <Copy size={20} className="text-emerald-600 dark:text-emerald-400 mb-1" />
                                                <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300 text-center">
                                                    Paste Image
                                                </span>
                                                <span className="text-[9px] text-emerald-600/70 dark:text-emerald-400/70 text-center">
                                                    Ctrl + V
                                                </span>
                                            </button>
                                        </>
                                    )}
                                </div>

                                <p className="text-[11px] text-gray-500 dark:text-zinc-400">
                                    💡 The first photo is your Daraz cover image. Up to 8 photos supported. Click the download icon on any photo to save it, or hover to delete or set as Main.
                                </p>
                            </div>

                            {/* Footer */}
                            <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50">
                                <button
                                    type="button"
                                    onClick={() => setImageModalDraft(null)}
                                    disabled={imageModalSaving}
                                    className="px-3.5 py-1.5 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleSaveModalImages}
                                    disabled={imageModalSaving || imageModalUploading}
                                    className="px-4 py-1.5 text-xs font-semibold bg-orange-600 hover:bg-orange-700 text-white rounded-md flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50"
                                >
                                    {imageModalSaving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                                    Save Photos
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── 2. Category & Product Specifications Modal ───────────── */}
                {categoryModalDraft && (
                    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-3xl w-full flex flex-col max-h-[90vh] overflow-hidden">
                            {/* Header */}
                            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-zinc-800">
                                <div>
                                    <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100">
                                        Edit Category & Product Specifications
                                    </h3>
                                    <div className="flex items-center gap-1.5 mt-0.5 max-w-lg min-w-0">
                                        <p className="text-xs text-gray-500 dark:text-zinc-400 truncate" title={categoryModalDraft.title || categoryModalDraft.raw_name}>
                                            {categoryModalDraft.title || categoryModalDraft.raw_name}
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const textToCopy = categoryModalDraft.title || categoryModalDraft.raw_name || ''
                                                navigator.clipboard.writeText(textToCopy)
                                                setCopiedTitleId('modal-cat-' + categoryModalDraft.id)
                                                setTimeout(() => setCopiedTitleId(null), 2000)
                                            }}
                                            className="shrink-0 p-1 text-gray-400 hover:text-amber-600 dark:hover:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 rounded transition-colors"
                                            title={copiedTitleId === 'modal-cat-' + categoryModalDraft.id ? 'Copied!' : 'Copy Product Title'}
                                        >
                                            {copiedTitleId === 'modal-cat-' + categoryModalDraft.id ? (
                                                <Check size={12} className="text-emerald-500" />
                                            ) : (
                                                <Copy size={12} />
                                            )}
                                        </button>
                                        {copiedTitleId === 'modal-cat-' + categoryModalDraft.id && (
                                            <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                                                Copied!
                                            </span>
                                        )}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setCategoryModalDraft(null)}
                                    className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    <X size={18} />
                                </button>
                            </div>

                            {/* Body */}
                            <div className="p-6 overflow-y-auto flex-1 space-y-6">
                                {/* Category Picker */}
                                <div className="space-y-2">
                                    <label className="text-xs font-bold uppercase tracking-wider text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                        <span className="w-2 h-2 rounded-full bg-orange-500"></span>
                                        Category Selection
                                    </label>
                                    <CategoryPicker
                                        productName={categoryModalDraft.raw_name || categoryModalDraft.title || ''}
                                        selectedCategoryId={editCatId}
                                        selectedCategoryPath={editCatPath}
                                        onSelectCategory={(id, path) => {
                                            setEditCatId(id)
                                            setEditCatPath(path)
                                        }}
                                    />
                                    {(() => {
                                        if (!isDraftReadyToPublish(categoryModalDraft)) return null
                                        const modalSuggested = computeSuggestedPriceInfo(editCatPath, categoryModalDraft.wholesale_price)
                                        if (!modalSuggested) return null
                                        return (
                                            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/50 text-xs">
                                                <span className="text-amber-800 dark:text-amber-300 font-medium">
                                                    Suggested Price ({modalSuggested.salesProfitPercent}% Profit • {modalSuggested.totalCommRate.toFixed(2)}% comm)
                                                </span>
                                                <span className="font-bold text-amber-700 dark:text-amber-200 tabular-nums">
                                                    {modalSuggested.isLoading ? (
                                                        <span className="inline-flex items-center gap-1">
                                                            <Loader2 size={11} className="animate-spin" />
                                                            Calculating...
                                                        </span>
                                                    ) : (
                                                        `Sales: NPR ${modalSuggested.suggestedPrice} • Camp: NPR ${modalSuggested.suggestedCampaignPrice} • M Camp: NPR ${modalSuggested.suggestedMegaCampaignPrice}`
                                                    )}
                                                </span>
                                            </div>
                                        )
                                    })()}
                                </div>

                                {/* Dynamic Attributes */}
                                <div className="space-y-2 pt-3 border-t border-gray-100 dark:border-zinc-800">
                                    <label className="text-xs font-bold uppercase tracking-wider text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                        <span className="w-2 h-2 rounded-full bg-indigo-500"></span>
                                        Product Specifications & Key Attributes
                                    </label>
                                    {editCatId ? (
                                        <div className="bg-gray-50/50 dark:bg-zinc-800/30 p-4 rounded-lg border border-gray-200 dark:border-zinc-800">
                                            <DynamicAttributesForm
                                                categoryId={editCatId}
                                                values={editAttributes}
                                                onChange={(k, v, aliasKeys) => {
                                                    setEditAttributes(prev => {
                                                        const next = { ...prev, [k]: v }
                                                        if (aliasKeys && aliasKeys.length > 0) {
                                                            aliasKeys.forEach(ak => { delete next[ak] })
                                                        }
                                                        return next
                                                    })
                                                    setEditDeletedAttrKeys(prev => {
                                                        const filtered = prev.filter(x => x !== k)
                                                        return aliasKeys && aliasKeys.length > 0
                                                            ? Array.from(new Set([...filtered, ...aliasKeys]))
                                                            : filtered
                                                    })
                                                }}
                                                onDelete={(keys) => {
                                                    if (!keys || keys.length === 0) return
                                                    setEditAttributes(prev => {
                                                        const next = { ...prev }
                                                        keys.forEach(k => { delete next[k] })
                                                        return next
                                                    })
                                                    setEditDeletedAttrKeys(prev => Array.from(new Set([...prev, ...keys])))
                                                }}
                                                onLoadSaleProps={() => {}}
                                            />
                                        </div>
                                    ) : (
                                        <div className="p-6 text-center text-xs text-gray-400 italic bg-gray-50 dark:bg-zinc-800/30 rounded-lg border border-dashed border-gray-200 dark:border-zinc-800">
                                            Please select a category above to configure specifications.
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* Footer */}
                            <div className="flex items-center justify-end gap-2 px-6 py-3.5 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50">
                                <button
                                    type="button"
                                    onClick={() => setCategoryModalDraft(null)}
                                    disabled={categoryModalSaving}
                                    className="px-4 py-1.5 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleSaveCategoryModal}
                                    disabled={categoryModalSaving}
                                    className="px-5 py-1.5 text-xs font-semibold bg-orange-600 hover:bg-orange-700 text-white rounded-md flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50"
                                >
                                    {categoryModalSaving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                                    Save Specifications
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── 3. Quick Price Editor Modal ─────────────────────────── */}
                {priceModalDraft && (
                    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-sm w-full flex flex-col overflow-hidden">
                            {/* Header */}
                            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-zinc-800">
                                <div>
                                    <h3 className="text-sm font-bold text-gray-900 dark:text-zinc-100">
                                        Edit Price
                                    </h3>
                                    <div className="flex items-center gap-1.5 mt-0.5 max-w-[240px] min-w-0">
                                        <p className="text-xs text-gray-500 dark:text-zinc-400 truncate" title={priceModalDraft.title || priceModalDraft.raw_name}>
                                            {priceModalDraft.title || priceModalDraft.raw_name}
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const textToCopy = priceModalDraft.title || priceModalDraft.raw_name || ''
                                                navigator.clipboard.writeText(textToCopy)
                                                setCopiedTitleId('modal-price-' + priceModalDraft.id)
                                                setTimeout(() => setCopiedTitleId(null), 2000)
                                            }}
                                            className="shrink-0 p-1 text-gray-400 hover:text-amber-600 dark:hover:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 rounded transition-colors"
                                            title={copiedTitleId === 'modal-price-' + priceModalDraft.id ? 'Copied!' : 'Copy Product Title'}
                                        >
                                            {copiedTitleId === 'modal-price-' + priceModalDraft.id ? (
                                                <Check size={12} className="text-emerald-500" />
                                            ) : (
                                                <Copy size={12} />
                                            )}
                                        </button>
                                        {copiedTitleId === 'modal-price-' + priceModalDraft.id && (
                                            <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                                                Copied!
                                            </span>
                                        )}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setPriceModalDraft(null)}
                                    className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    <X size={16} />
                                </button>
                            </div>

                            {/* Inputs */}
                            <div className="p-5 space-y-4">
                                <div>
                                    <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                                        Regular Selling Price (NPR) <span className="text-red-500">*</span>
                                    </label>
                                    <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        value={editRegularPrice}
                                        onChange={(e) => setEditRegularPrice(e.target.value)}
                                        placeholder="e.g. 1000"
                                        className="w-full px-3 py-2 text-sm bg-white dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 outline-none"
                                    />
                                </div>

                                <div>
                                    <div className="flex items-center justify-between mb-1">
                                        <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300">
                                            Special / Discount Price (NPR)
                                        </label>
                                        <span className="text-[10px] text-gray-400">Optional</span>
                                    </div>
                                    <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        value={editSpecialPrice}
                                        onChange={(e) => setEditSpecialPrice(e.target.value)}
                                        placeholder="e.g. 850 (leave empty if none)"
                                        className="w-full px-3 py-2 text-sm bg-white dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 outline-none"
                                    />
                                    {(() => {
                                        if (!isDraftReadyToPublish(priceModalDraft)) return null
                                        const modalSuggested = computeSuggestedPriceInfo(priceModalDraft.category_path, priceModalDraft.wholesale_price)
                                        if (!modalSuggested) return null
                                        return (
                                            <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]">
                                                <span className="text-gray-500 dark:text-zinc-400">
                                                    Wholesale: NPR {priceModalDraft.wholesale_price} • {modalSuggested.totalCommRate.toFixed(2)}% comm
                                                </span>
                                                {modalSuggested.isLoading ? (
                                                    <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
                                                        <Loader2 size={10} className="animate-spin" />
                                                        Calculating...
                                                    </span>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            const nextSales = modalSuggested.suggestedPrice
                                                            setEditSpecialPrice(String(nextSales))
                                                            const currentReg = Number(editRegularPrice)
                                                            if (!currentReg || currentReg <= nextSales) {
                                                                setEditRegularPrice(String(nextSales + 200))
                                                            }
                                                        }}
                                                        title={`${modalSuggested.salesProfitPercent}% Profit Suggested Price: ((NPR ${priceModalDraft.wholesale_price} + ${modalSuggested.salesProfitPercent}%) / (1 - ${modalSuggested.totalCommRate.toFixed(2)}%)) = NPR ${modalSuggested.exactPrice} → Rounded to 5. Click to apply.`}
                                                        className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-950/60 border border-amber-200 dark:border-amber-800/60 px-2 py-0.5 rounded transition-colors cursor-pointer"
                                                    >
                                                        Suggested Price: NPR {modalSuggested.suggestedPrice}
                                                    </button>
                                                )}
                                            </div>
                                        )
                                    })()}
                                    {editSpecialPrice && Number(editSpecialPrice) >= Number(editRegularPrice) && Number(editRegularPrice) > 0 && (
                                        <p className="text-[11px] text-amber-600 mt-1">
                                            ⚠️ Special price is usually lower than regular price.
                                        </p>
                                    )}
                                </div>
                            </div>

                            {/* Footer */}
                            <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50">
                                <button
                                    type="button"
                                    onClick={() => setPriceModalDraft(null)}
                                    disabled={priceModalSaving}
                                    className="px-3.5 py-1.5 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleSavePriceModal}
                                    disabled={priceModalSaving}
                                    className="px-4 py-1.5 text-xs font-semibold bg-orange-600 hover:bg-orange-700 text-white rounded-md flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50"
                                >
                                    {priceModalSaving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                                    Save Price
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── 4. Seller Account / Store Quick Edit Modal ───────────── */}
                {storeModalDraft && (
                    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-md w-full flex flex-col overflow-hidden">
                            {/* Header */}
                            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-zinc-800">
                                <div>
                                    <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                        <Store size={18} className="text-orange-500" />
                                        Seller Accounts
                                    </h3>
                                    <div className="flex items-center gap-1.5 mt-0.5 max-w-xs min-w-0">
                                        <p className="text-xs text-gray-500 dark:text-zinc-400 truncate" title={storeModalDraft.title || storeModalDraft.raw_name}>
                                            {storeModalDraft.title || storeModalDraft.raw_name}
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const textToCopy = storeModalDraft.title || storeModalDraft.raw_name || ''
                                                navigator.clipboard.writeText(textToCopy)
                                                setCopiedTitleId('modal-store-' + storeModalDraft.id)
                                                setTimeout(() => setCopiedTitleId(null), 2000)
                                            }}
                                            className="shrink-0 p-1 text-gray-400 hover:text-amber-600 dark:hover:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 rounded transition-colors"
                                            title={copiedTitleId === 'modal-store-' + storeModalDraft.id ? 'Copied!' : 'Copy Product Title'}
                                        >
                                            {copiedTitleId === 'modal-store-' + storeModalDraft.id ? (
                                                <Check size={12} className="text-emerald-500" />
                                            ) : (
                                                <Copy size={12} />
                                            )}
                                        </button>
                                        {copiedTitleId === 'modal-store-' + storeModalDraft.id && (
                                            <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                                                Copied!
                                            </span>
                                        )}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setStoreModalDraft(null)}
                                    className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    <X size={16} />
                                </button>
                            </div>

                            {/* Store Checkbox List */}
                            <div className="p-5 space-y-3">
                                <p className="text-xs text-gray-600 dark:text-zinc-400">
                                    Select the Daraz seller accounts where this product draft should be published or synced:
                                </p>

                                <div className="space-y-2 max-h-64 overflow-y-auto pr-0.5">
                                    {stores.length === 0 ? (
                                        <div className="p-4 rounded-lg bg-gray-50 dark:bg-zinc-800/50 border border-dashed border-gray-200 dark:border-zinc-700 text-center">
                                            <p className="text-xs text-gray-400 italic">No connected seller accounts found.</p>
                                        </div>
                                    ) : (
                                        stores.map(store => {
                                            const isSelected = editSelectedStores.includes(store.id)
                                            return (
                                                <label
                                                    key={store.id}
                                                    className={`flex items-center justify-between p-3 rounded-lg border cursor-pointer transition-all select-none ${
                                                        isSelected
                                                            ? 'border-orange-500 bg-orange-50/60 dark:bg-orange-950/20 text-orange-950 dark:text-orange-200 shadow-2xs'
                                                            : 'border-gray-200 dark:border-zinc-800 hover:border-gray-300 dark:hover:border-zinc-700 bg-white dark:bg-zinc-850 text-gray-800 dark:text-zinc-200'
                                                    }`}
                                                >
                                                    <div className="flex items-center gap-3">
                                                        <input
                                                            type="checkbox"
                                                            checked={isSelected}
                                                            onChange={() => {
                                                                setEditSelectedStores(prev =>
                                                                    prev.includes(store.id)
                                                                        ? prev.filter(id => id !== store.id)
                                                                        : [...prev, store.id]
                                                                )
                                                            }}
                                                            className="w-4 h-4 text-orange-600 border-gray-300 dark:border-zinc-700 rounded focus:ring-orange-500 cursor-pointer"
                                                        />
                                                        <div className="flex flex-col">
                                                            <span className="text-xs font-semibold flex items-center gap-1.5">
                                                                <Store size={13} className={isSelected ? 'text-orange-600' : 'text-gray-400'} />
                                                                {store.seller_account}
                                                            </span>
                                                            {store.short_code && (
                                                                <span className="text-[10px] text-gray-400 dark:text-zinc-500">
                                                                    Code: {store.short_code}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>
                                                    {isSelected && (
                                                        <span className="text-[11px] font-bold text-orange-600 dark:text-orange-400 flex items-center gap-1">
                                                            <Check size={13} />
                                                            Selected
                                                        </span>
                                                    )}
                                                </label>
                                            )
                                        })
                                    )}
                                </div>

                                {stores.length > 1 && (
                                    <div className="flex items-center justify-between text-xs pt-2 border-t border-gray-100 dark:border-zinc-800">
                                        <span className="text-[11px] text-gray-500 dark:text-zinc-400">
                                            {editSelectedStores.length} of {stores.length} accounts selected
                                        </span>
                                        <div className="flex items-center gap-2">
                                            <button
                                                type="button"
                                                onClick={() => setEditSelectedStores(stores.map(s => s.id))}
                                                className="text-[11px] text-orange-600 dark:text-orange-400 hover:underline font-medium"
                                            >
                                                Select All
                                            </button>
                                            <span className="text-gray-300 dark:text-zinc-700">|</span>
                                            <button
                                                type="button"
                                                onClick={() => setEditSelectedStores([])}
                                                className="text-[11px] text-gray-500 dark:text-zinc-400 hover:underline font-medium"
                                            >
                                                Clear
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* Footer */}
                            <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50">
                                <button
                                    type="button"
                                    onClick={() => setStoreModalDraft(null)}
                                    disabled={storeModalSaving}
                                    className="px-3.5 py-1.5 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleSaveStoreModal}
                                    disabled={storeModalSaving}
                                    className="px-4 py-1.5 text-xs font-semibold bg-orange-600 hover:bg-orange-700 text-white rounded-md flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50"
                                >
                                    {storeModalSaving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                                    Save Accounts
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* Already Pushed Modal */}
                {alreadyPushedModalDraft && (
                    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-lg w-full flex flex-col overflow-hidden max-h-[90vh]">
                            {/* Modal Header */}
                            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-zinc-800 bg-gray-50/50 dark:bg-zinc-900">
                                <div className="flex items-center gap-2.5">
                                    <div className="w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-950/50 flex items-center justify-center text-blue-600 dark:text-blue-400 shrink-0">
                                        <CheckCircle2 size={18} />
                                    </div>
                                    <div>
                                        <h3 className="text-sm font-bold text-gray-900 dark:text-zinc-100">
                                            Mark as Already Pushed
                                        </h3>
                                        <p className="text-[11px] text-gray-500 dark:text-zinc-400">
                                            Manually listed on Daraz? Enter seller SKUs to sync with inventory.
                                        </p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setAlreadyPushedModalDraft(null)}
                                    className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    <X size={16} />
                                </button>
                            </div>

                            {/* Modal Body */}
                            <div className="p-5 space-y-4 overflow-y-auto flex-1">
                                {/* Product Glance */}
                                <div className="flex items-center gap-3 p-3 bg-gray-50 dark:bg-zinc-850/60 border border-gray-200/80 dark:border-zinc-800 rounded-lg">
                                    {alreadyPushedModalDraft.images && alreadyPushedModalDraft.images[0] ? (
                                        <img
                                            src={alreadyPushedModalDraft.images[0]}
                                            alt="Product"
                                            className="w-12 h-12 rounded object-cover border border-gray-200 dark:border-zinc-700 shrink-0"
                                        />
                                    ) : (
                                        <div className="w-12 h-12 rounded bg-gray-200 dark:bg-zinc-700 flex items-center justify-center text-gray-400 shrink-0">
                                            <ImageIcon size={18} />
                                        </div>
                                    )}
                                    <div className="min-w-0 flex-1">
                                        <div className="text-xs font-semibold text-gray-900 dark:text-zinc-100 truncate">
                                            {alreadyPushedModalDraft.title || alreadyPushedModalDraft.raw_name}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-gray-500 dark:text-zinc-400">
                                            {alreadyPushedModalDraft.price && <span>Price: NPR {alreadyPushedModalDraft.price}</span>}
                                            {alreadyPushedModalDraft.special_price && (
                                                <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                                    Sales Price: NPR {alreadyPushedModalDraft.special_price}
                                                </span>
                                            )}
                                            {(alreadyPushedModalDraft.campaign_price || alreadyPushedModalDraft.attributes?.campaign_price) && (
                                                <span className="text-purple-600 dark:text-purple-400 font-medium">
                                                    Campaign: NPR {alreadyPushedModalDraft.campaign_price || alreadyPushedModalDraft.attributes?.campaign_price}
                                                </span>
                                            )}
                                            {(alreadyPushedModalDraft.mega_campaign_price || alreadyPushedModalDraft.attributes?.mega_campaign_price) && (
                                                <span className="text-rose-600 dark:text-rose-400 font-medium">
                                                    M Campaign: NPR {alreadyPushedModalDraft.mega_campaign_price || alreadyPushedModalDraft.attributes?.mega_campaign_price}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </div>

                                {/* Product Raw Name */}
                                <div className="space-y-1.5">
                                    <label className="text-xs font-semibold text-gray-700 dark:text-zinc-300 flex items-center justify-between">
                                        <span>Product Raw Name <span className="text-red-500">*</span></span>
                                        <span className="text-[10px] text-gray-400 font-normal">Auto-filled</span>
                                    </label>
                                    <input
                                        type="text"
                                        value={alreadyPushedRawName}
                                        onChange={(e) => setAlreadyPushedRawName(e.target.value)}
                                        placeholder="Product raw name for inventory list"
                                        className="w-full h-9 px-3 text-xs bg-white dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 rounded-md text-gray-900 dark:text-white focus:outline-none focus:border-blue-500 font-medium"
                                    />
                                    <p className="text-[10px] text-gray-400">
                                        This name will appear in your Inventory Product List.
                                    </p>
                                </div>

                                {/* Seller Account & Seller SKU Mapping */}
                                <div className="space-y-2 pt-1">
                                    <div className="flex items-center justify-between">
                                        <label className="text-xs font-semibold text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                            <Store size={13} className="text-blue-500" />
                                            Seller Accounts & Seller SKUs
                                        </label>
                                        {alreadyPushedMappings.length < 4 && (
                                            <button
                                                type="button"
                                                onClick={handleAddMappingRow}
                                                className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1"
                                            >
                                                <Plus size={12} /> Add Store
                                            </button>
                                        )}
                                    </div>

                                    <div className="space-y-2">
                                        {alreadyPushedMappings.map((mapping, idx) => (
                                            <div key={idx} className="flex items-center gap-2 bg-gray-50 dark:bg-zinc-800/60 p-2.5 rounded-lg border border-gray-200 dark:border-zinc-700/60">
                                                {/* Seller Account Dropdown */}
                                                <div className="w-1/2">
                                                    <label className="text-[10px] text-gray-500 dark:text-zinc-400 block mb-0.5 font-medium">Seller Account</label>
                                                    <select
                                                        value={mapping.sellerAccount}
                                                        onChange={(e) => handleMappingAccountChange(idx, e.target.value)}
                                                        className="w-full h-8 px-2 text-xs bg-white dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 rounded text-gray-900 dark:text-white focus:outline-none focus:border-blue-500 font-medium"
                                                    >
                                                        {stores.length === 0 && <option value="">No stores found</option>}
                                                        {stores.map(s => (
                                                            <option key={s.id} value={s.seller_account || s.id}>
                                                                {s.seller_account || s.id}
                                                            </option>
                                                        ))}
                                                    </select>
                                                </div>

                                                {/* Seller SKU Input */}
                                                <div className="flex-1">
                                                    <label className="text-[10px] text-gray-500 dark:text-zinc-400 block mb-0.5 font-medium">Seller SKU</label>
                                                    <input
                                                        type="text"
                                                        value={mapping.sellerSku}
                                                        onChange={(e) => handleMappingSkuChange(idx, e.target.value)}
                                                        placeholder="e.g. DARAZ-SKU-001"
                                                        className="w-full h-8 px-2 text-xs bg-white dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 rounded text-gray-900 dark:text-white focus:outline-none focus:border-blue-500 font-medium"
                                                    />
                                                </div>

                                                {/* Delete Row Button */}
                                                {alreadyPushedMappings.length > 1 && (
                                                    <div className="pt-3.5">
                                                        <button
                                                            type="button"
                                                            onClick={() => handleRemoveMappingRow(idx)}
                                                            className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 rounded transition-colors"
                                                            title="Remove store"
                                                        >
                                                            <Trash2 size={14} />
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                {/* Information / Skip Alert */}
                                <div className="p-3 bg-amber-50/80 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/40 rounded-lg flex items-start gap-2 text-[11px] text-amber-800 dark:text-amber-300">
                                    <Info size={14} className="shrink-0 mt-0.5" />
                                    <span>
                                        If you already listed this product directly in Daraz, enter the Seller SKU above and click <strong>Save to Inventory</strong>. If you skip, it will be marked as Pushed and the Publish button will disappear without adding it to the inventory list.
                                    </span>
                                </div>
                            </div>

                            {/* Modal Footer */}
                            <div className="flex items-center justify-between gap-2 px-5 py-3 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50">
                                <button
                                    type="button"
                                    onClick={() => setAlreadyPushedModalDraft(null)}
                                    disabled={alreadyPushedSubmitting}
                                    className="px-3 py-1.5 text-xs font-semibold text-gray-600 dark:text-zinc-400 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-md transition-colors"
                                >
                                    Cancel
                                </button>
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        onClick={() => handleSaveAlreadyPushed(true)}
                                        disabled={alreadyPushedSubmitting}
                                        className="px-3 py-1.5 text-xs font-semibold border border-gray-300 dark:border-zinc-700 text-gray-700 dark:text-zinc-300 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors disabled:opacity-50"
                                        title="Mark as pushed without adding to inventory"
                                    >
                                        Skip (Don't Add to Inventory)
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleSaveAlreadyPushed(false)}
                                        disabled={alreadyPushedSubmitting}
                                        className="px-3.5 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-md flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50"
                                    >
                                        {alreadyPushedSubmitting ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
                                        Save to Inventory
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── Permanent Delete Confirmation Modal ─────────────────── */}
                {deleteConfirmDraft && (
                    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
                        <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-md w-full overflow-hidden">
                            <div className="p-5 space-y-4">
                                <div className="flex items-start gap-3.5">
                                    <div className="w-10 h-10 rounded-full bg-red-100 dark:bg-red-950/50 flex items-center justify-center text-red-600 dark:text-red-400 shrink-0">
                                        <Trash2 size={20} />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100">
                                            Delete Product Draft?
                                        </h3>
                                        <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1 leading-relaxed">
                                            Are you sure you want to delete this product? It will be removed immediately from your list and permanently deleted from the database.
                                        </p>
                                    </div>
                                </div>

                                <div className="bg-gray-50 dark:bg-zinc-800/60 p-3 rounded-lg border border-gray-200 dark:border-zinc-700/60 flex items-center gap-3">
                                    {deleteConfirmDraft.images && deleteConfirmDraft.images.length > 0 ? (
                                        <img
                                            src={deleteConfirmDraft.images[0]}
                                            alt=""
                                            className="w-12 h-12 object-cover rounded-md border border-gray-200 dark:border-zinc-700 shrink-0"
                                        />
                                    ) : (
                                        <div className="w-12 h-12 rounded-md bg-gray-200 dark:bg-zinc-700 flex items-center justify-center text-gray-400 shrink-0">
                                            <ImageIcon size={18} />
                                        </div>
                                    )}
                                    <div className="min-w-0 flex-1">
                                        <p className="text-xs font-semibold text-gray-800 dark:text-zinc-200 truncate">
                                            {deleteConfirmDraft.title || deleteConfirmDraft.raw_name || 'Untitled Draft'}
                                        </p>
                                        <p className="text-[10px] text-gray-400 mt-0.5">
                                            ID: {deleteConfirmDraft.id.slice(0, 8)}... • Status: {deleteConfirmDraft.status}
                                        </p>
                                    </div>
                                </div>
                            </div>

                            <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 bg-gray-50 dark:bg-zinc-850/70 border-t border-gray-200 dark:border-zinc-800">
                                <button
                                    type="button"
                                    onClick={() => setDeleteConfirmDraft(null)}
                                    disabled={isDeletingDraft}
                                    className="px-3.5 py-1.5 text-xs font-semibold border border-gray-300 dark:border-zinc-700 text-gray-700 dark:text-zinc-300 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors disabled:opacity-50"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleConfirmDeleteDraft}
                                    disabled={isDeletingDraft}
                                    className="px-4 py-1.5 text-xs font-semibold bg-red-600 hover:bg-red-700 text-white rounded-md flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50"
                                >
                                    {isDeletingDraft ? (
                                        <>
                                            <Loader2 size={13} className="animate-spin" />
                                            Deleting...
                                        </>
                                    ) : (
                                        <>
                                            <Trash2 size={13} />
                                            Delete Permanently
                                        </>
                                    )}
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── Product View Mode & Human QC Verification Modal ───────── */}
                {viewModalDraft && (() => {
                    const galleryImages = Array.isArray(viewModalDraft.images) ? viewModalDraft.images : []
                    const safeActiveIdx = viewActiveImageIdx < galleryImages.length ? viewActiveImageIdx : 0
                    const activeImageUrl = galleryImages[safeActiveIdx] || '/placeholder.png'
                    const cleanHighlights = (viewModalDraft.highlights || [])
                        .map(h => formatPlainTextFromHtml(h).replace(/^[•*+\-–—]\s*/, '').trim())
                        .filter(Boolean)
                    const cleanDescription = formatPlainTextFromHtml(viewModalDraft.description)
                    const embeddedDescImages = extractEmbeddedImagesFromHtml(viewModalDraft.description)
                    const effectiveSelling = viewModalDraft.special_price || viewModalDraft.price
                    const profitInfo = computeProfitInfo(viewModalDraft.category_path, effectiveSelling, viewModalDraft.wholesale_price)
                    const supplierObj = suppliers.find(s => s.id === viewModalDraft.supplier_id)
                    const qcVerified = isQcPassed(viewModalDraft)

                    // Filter out internal metadata keys from attributes display
                    const INTERNAL_ATTR_KEYS = new Set([
                        'product_link', 'draft_type', 'campaign_price', 'mega_campaign_price', 'mrp_price',
                        'qc_passed', 'qc_passed_at', 'flagged', 'flag_reason', 'flag_reason_code', 'flagged_at',
                        'created_by', 'descriptions_per_store', 'highlights_per_store',
                        'auto_ai_generated_at', 'auto_ai_provider',
                        'manual_pushed_mappings', 'manual_pushed_at', 'source_product_id',
                        'skus', 'sku_rows', 'variant_images', 'add_variant_images',
                        'has_variants', 'variant1_name', 'variant2_name', 'variant1_values', 'variant2_values',
                        'color_family', 'size', 'stock',
                        '_images_meta', '_deleted_image_ids', '_connector_idempotency', '_activity_log'
                    ])
                    const specEntries = Object.entries(viewModalDraft.attributes || {}).filter(
                        ([k, v]) => !k.startsWith('_') && !INTERNAL_ATTR_KEYS.has(k) && v !== null && v !== undefined && typeof v !== 'object' && String(v).trim() !== ''
                    )

                    return (
                        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-3 sm:p-5 animate-in fade-in duration-150">
                            <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-2xl shadow-2xl max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden">
                                {/* Modal Header */}
                                <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-zinc-800 bg-gray-50/70 dark:bg-zinc-900">
                                    <div className="flex items-center gap-3 min-w-0">
                                        <div className="w-9 h-9 rounded-xl bg-indigo-100 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                                            <Eye size={18} />
                                        </div>
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100">
                                                    Listing Preview & QC Verification
                                                </h3>
                                                {qcVerified ? (
                                                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-teal-100 text-teal-800 dark:bg-teal-950/60 dark:text-teal-300 border border-teal-300 dark:border-teal-800">
                                                        <ShieldCheck size={12} />
                                                        QC Pass Verified
                                                    </span>
                                                ) : (
                                                    statusBadge(viewModalDraft.status, viewModalDraft)
                                                )}
                                            </div>
                                            <p className="text-xs text-gray-500 dark:text-zinc-400 truncate mt-0.5">
                                                Raw Name: <span className="font-semibold text-gray-700 dark:text-zinc-300">{viewModalDraft.raw_name}</span>
                                            </p>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setViewModalDraft(null)}
                                        className="p-1.5 text-gray-400 hover:text-gray-700 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                                    >
                                        <X size={18} />
                                    </button>
                                </div>

                                {/* Modal Scrollable Content */}
                                <div className="p-6 overflow-y-auto flex-1 space-y-6">
                                    {isFlagged(viewModalDraft) && (
                                        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 flex flex-wrap items-center justify-between gap-3">
                                            <div className="flex items-start gap-2.5 min-w-0">
                                                <AlertTriangle size={16} className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                                                <div className="min-w-0">
                                                    <p className="text-xs font-bold text-rose-800 dark:text-rose-200">
                                                        Flagged for Verification
                                                    </p>
                                                    <p className="text-xs text-rose-700 dark:text-rose-300 mt-0.5 break-words">
                                                        {getFlagReason(viewModalDraft) || 'Needs manual verification'}
                                                    </p>
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                disabled={flagSavingId === viewModalDraft.id}
                                                onClick={() => handleResolveFlag(viewModalDraft)}
                                                className="px-3 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg inline-flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-50"
                                            >
                                                {flagSavingId === viewModalDraft.id ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={13} />}
                                                Resolve Flag
                                            </button>
                                        </div>
                                    )}
                                    {/* Top Section: All Images Gallery + Core Listing Metadata */}
                                    <div className="grid grid-cols-1 md:grid-cols-12 gap-6">
                                        {/* Left: Product Images Gallery (5 cols) */}
                                        <div className="md:col-span-5 space-y-3">
                                            <div className="flex items-center justify-between">
                                                <span className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
                                                    Product Images ({galleryImages.length})
                                                </span>
                                                {safeActiveIdx === 0 && galleryImages.length > 0 && (
                                                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-orange-500 text-white">
                                                        Primary Cover
                                                    </span>
                                                )}
                                            </div>

                                            {/* Main Active Image */}
                                            <div className="relative aspect-square w-full rounded-xl border border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-850 overflow-hidden flex items-center justify-center">
                                                {galleryImages.length > 0 ? (
                                                    <img
                                                        src={activeImageUrl}
                                                        alt={`Product image ${safeActiveIdx + 1}`}
                                                        className="w-full h-full object-contain"
                                                    />
                                                ) : (
                                                    <div className="text-center text-gray-400 text-xs">
                                                        <ImageIcon size={32} className="mx-auto mb-1 opacity-50" />
                                                        No images uploaded
                                                    </div>
                                                )}
                                            </div>

                                            {/* All Thumbnails Grid */}
                                            {galleryImages.length > 0 && (
                                                <div className="grid grid-cols-4 gap-2">
                                                    {galleryImages.map((imgUrl, idx) => (
                                                        <button
                                                            key={idx}
                                                            type="button"
                                                            onClick={() => setViewActiveImageIdx(idx)}
                                                            className={`relative aspect-square rounded-lg overflow-hidden border-2 transition-all cursor-pointer ${
                                                                safeActiveIdx === idx
                                                                    ? 'border-indigo-600 ring-2 ring-indigo-500/20 scale-[1.02]'
                                                                    : 'border-gray-200 dark:border-zinc-700 opacity-80 hover:opacity-100'
                                                            }`}
                                                        >
                                                            <img
                                                                src={imgUrl}
                                                                alt={`Thumb ${idx + 1}`}
                                                                className="w-full h-full object-cover"
                                                            />
                                                            <span className="absolute top-0.5 left-0.5 bg-black/70 text-white text-[9px] font-bold px-1 rounded">
                                                                {idx === 0 ? 'Cover' : `#${idx + 1}`}
                                                            </span>
                                                        </button>
                                                    ))}
                                                </div>
                                            )}
                                        </div>

                                        {/* Right: Title, Category, Seller Accounts, Price & Specs (7 cols) */}
                                        <div className="md:col-span-7 space-y-4">
                                            {/* Daraz SEO Title */}
                                            <div className="p-3.5 rounded-xl bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/70 dark:border-amber-900/40 space-y-1.5">
                                                <div className="flex items-center justify-between">
                                                    <span className="text-[11px] font-bold uppercase tracking-wider text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                                                        <Sparkles size={12} className="text-amber-500" />
                                                        Daraz Product Title
                                                    </span>
                                                    {viewModalDraft.title && (
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                navigator.clipboard.writeText(viewModalDraft.title || '')
                                                                setCopiedTitleId('view-title-' + viewModalDraft.id)
                                                                setTimeout(() => setCopiedTitleId(null), 2000)
                                                            }}
                                                            className="text-[11px] font-semibold text-amber-700 dark:text-amber-300 hover:underline flex items-center gap-1 cursor-pointer"
                                                        >
                                                            {copiedTitleId === 'view-title-' + viewModalDraft.id ? (
                                                                <>
                                                                    <Check size={11} className="text-emerald-600" />
                                                                    Copied
                                                                </>
                                                            ) : (
                                                                <>
                                                                    <Copy size={11} />
                                                                    Copy Title
                                                                </>
                                                            )}
                                                        </button>
                                                    )}
                                                </div>
                                                <p className="text-sm font-bold text-gray-900 dark:text-zinc-100 leading-snug">
                                                    {viewModalDraft.title || viewModalDraft.raw_name || 'No Title Generated'}
                                                </p>
                                            </div>

                                            {/* Category */}
                                            <div className="p-3.5 rounded-xl bg-gray-50 dark:bg-zinc-800/60 border border-gray-200 dark:border-zinc-700/70 space-y-1">
                                                <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400 block">
                                                    Daraz Category
                                                </span>
                                                <p className="text-xs sm:text-sm font-semibold text-gray-900 dark:text-zinc-100">
                                                    {viewModalDraft.category_path || 'No Category Selected'}
                                                </p>
                                                {viewModalDraft.category_id && (
                                                    <span className="text-[11px] text-gray-400 block">
                                                        Category ID: {viewModalDraft.category_id}
                                                    </span>
                                                )}
                                            </div>

                                            {/* Seller Accounts & Supplier */}
                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                                <div className="p-3.5 rounded-xl bg-gray-50 dark:bg-zinc-800/60 border border-gray-200 dark:border-zinc-700/70 space-y-1.5">
                                                    <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400 block">
                                                        Seller Accounts
                                                    </span>
                                                    <div className="flex flex-wrap gap-1.5">
                                                        {viewModalDraft.target_stores && viewModalDraft.target_stores.length > 0 ? (
                                                            viewModalDraft.target_stores.map(storeId => {
                                                                const sName = stores.find(s => s.id === storeId)?.seller_account || storeId
                                                                return (
                                                                    <span
                                                                        key={storeId}
                                                                        className="inline-flex items-center gap-1 text-xs px-2.5 py-0.5 bg-amber-100/70 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 border border-amber-200 dark:border-amber-800/50 rounded-md font-semibold"
                                                                    >
                                                                        <Store size={11} className="text-amber-600" />
                                                                        {sName}
                                                                    </span>
                                                                )
                                                            })
                                                        ) : (
                                                            <span className="text-xs text-gray-400 italic">Not assigned</span>
                                                        )}
                                                    </div>
                                                </div>

                                                <div className="p-3.5 rounded-xl bg-gray-50 dark:bg-zinc-800/60 border border-gray-200 dark:border-zinc-700/70 space-y-1">
                                                    <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400 block">
                                                        Supplier & Package
                                                    </span>
                                                    <p className="text-xs font-semibold text-gray-800 dark:text-zinc-200">
                                                        Supplier: {supplierObj ? supplierObj.supplier_name : 'Not linked'}
                                                    </p>
                                                    <p className="text-[11px] text-gray-500 dark:text-zinc-400">
                                                        Weight: {viewModalDraft.weight ?? 0.2} kg • Dim: {viewModalDraft.pkg_length ?? 10}×{viewModalDraft.pkg_width ?? 10}×{viewModalDraft.pkg_height ?? 10} cm • Stock: {viewModalDraft.attributes?.stock ?? 100}
                                                    </p>
                                                </div>
                                            </div>

                                            {/* Pricing & Profit Cards */}
                                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                                                <div className="p-3 rounded-xl bg-emerald-50/60 dark:bg-emerald-950/20 border border-emerald-200/70 dark:border-emerald-900/40">
                                                    <span className="text-[10px] font-bold uppercase text-emerald-700 dark:text-emerald-400 block">
                                                        Sales Price
                                                    </span>
                                                    <span className="text-sm font-bold text-gray-900 dark:text-zinc-100 mt-0.5 block">
                                                        NPR {viewModalDraft.special_price || viewModalDraft.price || 0}
                                                    </span>
                                                </div>
                                                <div className="p-3 rounded-xl bg-gray-50 dark:bg-zinc-800/60 border border-gray-200 dark:border-zinc-700/70">
                                                    <span className="text-[10px] font-bold uppercase text-gray-500 dark:text-zinc-400 block">
                                                        Regular (MRP)
                                                    </span>
                                                    <span className="text-sm font-bold text-gray-800 dark:text-zinc-200 mt-0.5 block">
                                                        NPR {viewModalDraft.price || viewModalDraft.mrp_price || 0}
                                                    </span>
                                                </div>
                                                <div className="p-3 rounded-xl bg-gray-50 dark:bg-zinc-800/60 border border-gray-200 dark:border-zinc-700/70">
                                                    <span className="text-[10px] font-bold uppercase text-gray-500 dark:text-zinc-400 block">
                                                        Purchase Cost
                                                    </span>
                                                    <span className="text-sm font-bold text-gray-800 dark:text-zinc-200 mt-0.5 block">
                                                        {viewModalDraft.wholesale_price ? `NPR ${viewModalDraft.wholesale_price}` : 'N/A'}
                                                    </span>
                                                </div>
                                                <div className="p-3 rounded-xl bg-indigo-50/60 dark:bg-indigo-950/20 border border-indigo-200/70 dark:border-indigo-900/40">
                                                    <span className="text-[10px] font-bold uppercase text-indigo-700 dark:text-indigo-400 block">
                                                        {profitInfo?.hasWholesale ? 'Est. Net Profit' : 'Net Payout'}
                                                    </span>
                                                    <span className={`text-sm font-bold mt-0.5 block ${
                                                        profitInfo?.hasWholesale
                                                            ? (profitInfo.isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')
                                                            : 'text-indigo-900 dark:text-indigo-200'
                                                    }`}>
                                                        {profitInfo
                                                            ? (profitInfo.hasWholesale ? `NPR ${profitInfo.profit}` : `NPR ${profitInfo.receivableAmount}`)
                                                            : 'N/A'}
                                                    </span>
                                                </div>
                                            </div>

                                            {/* Specifications / Attributes */}
                                            {specEntries.length > 0 && (
                                                <div className="p-3.5 rounded-xl bg-gray-50 dark:bg-zinc-800/60 border border-gray-200 dark:border-zinc-700/70 space-y-2">
                                                    <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400 block">
                                                        Specifications & Attributes
                                                    </span>
                                                    <div className="flex flex-wrap gap-2">
                                                        {specEntries.map(([key, val]) => (
                                                            <span
                                                                key={key}
                                                                className="text-xs px-2.5 py-1 rounded-md bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-700 text-gray-700 dark:text-zinc-300"
                                                            >
                                                                <strong className="font-semibold capitalize">{key.replace(/_/g, ' ')}:</strong>{' '}
                                                                {Array.isArray(val) ? val.join(', ') : String(val)}
                                                            </span>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>

                                    {/* Key Highlights (Plain Text — No HTML) */}
                                    <div className="p-4 rounded-xl bg-gray-50/80 dark:bg-zinc-800/50 border border-gray-200 dark:border-zinc-800 space-y-2.5">
                                        <div className="flex items-center justify-between">
                                            <h4 className="text-xs font-bold uppercase tracking-wider text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                                <List size={14} className="text-orange-500" />
                                                Highlights / Short Description ({cleanHighlights.length} Bullet Points)
                                            </h4>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    navigator.clipboard.writeText(cleanHighlights.map(h => `• ${h}`).join('\n'))
                                                    setCopiedTitleId('view-highlights-' + viewModalDraft.id)
                                                    setTimeout(() => setCopiedTitleId(null), 2000)
                                                }}
                                                className="text-[11px] font-semibold text-gray-500 hover:text-orange-600 dark:text-zinc-400 flex items-center gap-1 cursor-pointer"
                                            >
                                                {copiedTitleId === 'view-highlights-' + viewModalDraft.id ? (
                                                    <>
                                                        <Check size={11} className="text-emerald-500" />
                                                        Copied
                                                    </>
                                                ) : (
                                                    <>
                                                        <Copy size={11} />
                                                        Copy Highlights
                                                    </>
                                                )}
                                            </button>
                                        </div>

                                        {cleanHighlights.length > 0 ? (
                                            <ul className="space-y-1.5 pl-1">
                                                {cleanHighlights.map((point, idx) => (
                                                    <li key={idx} className="text-xs sm:text-sm text-gray-800 dark:text-zinc-200 flex items-start gap-2 leading-relaxed">
                                                        <span className="text-orange-500 font-bold mt-0.5">•</span>
                                                        <span>{point}</span>
                                                    </li>
                                                ))}
                                            </ul>
                                        ) : (
                                            <p className="text-xs text-gray-400 italic">No highlights available.</p>
                                        )}
                                    </div>

                                    {/* Product Description (Plain Text — No HTML Format) */}
                                    <div className="p-4 rounded-xl bg-gray-50/80 dark:bg-zinc-800/50 border border-gray-200 dark:border-zinc-800 space-y-2.5">
                                        <div className="flex items-center justify-between">
                                            <h4 className="text-xs font-bold uppercase tracking-wider text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                                <FileText size={14} className="text-indigo-500" />
                                                Product Description (Clean View — Without HTML Format)
                                            </h4>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    navigator.clipboard.writeText(cleanDescription)
                                                    setCopiedTitleId('view-desc-' + viewModalDraft.id)
                                                    setTimeout(() => setCopiedTitleId(null), 2000)
                                                }}
                                                className="text-[11px] font-semibold text-gray-500 hover:text-indigo-600 dark:text-zinc-400 flex items-center gap-1 cursor-pointer"
                                            >
                                                {copiedTitleId === 'view-desc-' + viewModalDraft.id ? (
                                                    <>
                                                        <Check size={11} className="text-emerald-500" />
                                                        Copied
                                                    </>
                                                ) : (
                                                    <>
                                                        <Copy size={11} />
                                                        Copy Clean Text
                                                    </>
                                                )}
                                            </button>
                                        </div>

                                        {cleanDescription ? (
                                            <div className="text-xs sm:text-sm text-gray-800 dark:text-zinc-200 whitespace-pre-line leading-relaxed bg-white dark:bg-zinc-900 p-4 rounded-lg border border-gray-200/70 dark:border-zinc-800">
                                                {cleanDescription}
                                            </div>
                                        ) : (
                                            <p className="text-xs text-gray-400 italic">No description available.</p>
                                        )}

                                        {/* If description has embedded <img> tags, show them visually without HTML */}
                                        {embeddedDescImages.length > 0 && (
                                            <div className="pt-2 space-y-2">
                                                <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400 block">
                                                    Images Embedded Inside Description ({embeddedDescImages.length})
                                                </span>
                                                <div className="flex flex-wrap gap-3">
                                                    {embeddedDescImages.map((url, i) => (
                                                        <img
                                                            key={i}
                                                            src={url}
                                                            alt={`Description visual ${i + 1}`}
                                                            className="w-28 h-28 object-cover rounded-lg border border-gray-200 dark:border-zinc-700 bg-white"
                                                        />
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>

                                {/* Modal Footer: Edit & QC Pass Action Buttons */}
                                <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/90">
                                    <button
                                        type="button"
                                        onClick={() => setViewModalDraft(null)}
                                        className="px-4 py-2 text-xs font-semibold border border-gray-300 dark:border-zinc-700 text-gray-700 dark:text-zinc-300 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                                    >
                                        Close
                                    </button>

                                    <div className="flex items-center gap-2.5">
                                        {/* Flag / Resolve Button */}
                                        {isFlagged(viewModalDraft) ? (
                                            <button
                                                type="button"
                                                disabled={flagSavingId === viewModalDraft.id}
                                                onClick={() => handleResolveFlag(viewModalDraft)}
                                                className="px-4 py-2 text-xs sm:text-sm font-semibold bg-emerald-50 hover:bg-emerald-600 text-emerald-700 hover:text-white dark:bg-emerald-950/40 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                                            >
                                                {flagSavingId === viewModalDraft.id ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                                                Resolve Flag
                                            </button>
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => handleOpenFlagModal(viewModalDraft)}
                                                className="px-4 py-2 text-xs sm:text-sm font-semibold bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white dark:bg-rose-950/40 dark:text-rose-300 border border-rose-300 dark:border-rose-800 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer"
                                            >
                                                <Flag size={14} />
                                                Flag Issue
                                            </button>
                                        )}

                                        {/* Edit Button */}
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const target = viewModalDraft
                                                setViewModalDraft(null)
                                                handleEditDraft(target)
                                            }}
                                            className="px-4 py-2 text-xs sm:text-sm font-semibold bg-amber-50 hover:bg-amber-600 text-amber-800 hover:text-white dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-600 dark:hover:text-white border border-amber-300 dark:border-amber-800 rounded-lg flex items-center gap-1.5 transition-all shadow-2xs cursor-pointer"
                                        >
                                            <Edit3 size={14} />
                                            Edit
                                        </button>

                                        {/* QC Pass Button */}
                                        {qcVerified ? (
                                            <button
                                                type="button"
                                                disabled={qcPassSavingId === viewModalDraft.id}
                                                onClick={() => handleToggleQcPass(viewModalDraft, false)}
                                                className="px-4 py-2 text-xs sm:text-sm font-semibold bg-teal-50 hover:bg-rose-50 text-teal-700 hover:text-rose-600 border border-teal-300 hover:border-rose-300 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                                                title="Click to remove QC Pass verification"
                                            >
                                                {qcPassSavingId === viewModalDraft.id ? (
                                                    <Loader2 size={14} className="animate-spin" />
                                                ) : (
                                                    <ShieldCheck size={15} />
                                                )}
                                                ✓ QC Passed (Click to Undo)
                                            </button>
                                        ) : (
                                            <button
                                                type="button"
                                                disabled={qcPassSavingId === viewModalDraft.id}
                                                onClick={() => handleToggleQcPass(viewModalDraft, true)}
                                                className="px-5 py-2 text-xs sm:text-sm font-semibold bg-teal-600 hover:bg-teal-700 text-white rounded-lg flex items-center gap-1.5 shadow-md shadow-teal-600/20 transition-all cursor-pointer disabled:opacity-50"
                                                title="Verify that this product listing has been checked by a human"
                                            >
                                                {qcPassSavingId === viewModalDraft.id ? (
                                                    <Loader2 size={14} className="animate-spin" />
                                                ) : (
                                                    <ShieldCheck size={15} />
                                                )}
                                                QC Pass
                                            </button>
                                        )}
                                    </div>
                                </div>
                            </div>
                        </div>
                    )
                })()}

                {/* ── AI Product Image Studio Modal ─────────────────────────── */}
                <DarazAiStudioModal
                    isOpen={isAiStudioOpen}
                    onClose={() => setIsAiStudioOpen(false)}
                    rawImages={aiStudioDraft?.images || []}
                    productName={aiStudioDraft?.title || aiStudioDraft?.raw_name || 'Product'}
                    categoryPath={aiStudioDraft?.category_path || ''}
                    price={aiStudioDraft?.price || ''}
                    onApplyImages={handleApplyStudioImages}
                />

                {/* ── Flag Issue Modal ──────────────────────────────────────── */}
                {flagModalDraft && (
                    <div
                        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150"
                        onClick={() => !flagSavingId && setFlagModalDraft(null)}
                    >
                        <div
                            className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-md w-full overflow-hidden"
                            onClick={(e) => e.stopPropagation()}
                        >
                            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-zinc-800 bg-rose-50/50 dark:bg-rose-950/20">
                                <div className="flex items-center gap-2.5 min-w-0">
                                    <div className="w-8 h-8 rounded-lg bg-rose-100 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
                                        <Flag size={16} />
                                    </div>
                                    <div className="min-w-0">
                                        <h3 className="text-sm font-bold text-gray-900 dark:text-zinc-100">
                                            Flag Product for Verification
                                        </h3>
                                        <p className="text-[11px] text-gray-500 dark:text-zinc-400 truncate">
                                            {flagModalDraft.title || flagModalDraft.raw_name}
                                        </p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    disabled={Boolean(flagSavingId)}
                                    onClick={() => setFlagModalDraft(null)}
                                    className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md transition-colors cursor-pointer"
                                >
                                    <X size={16} />
                                </button>
                            </div>

                            <div className="p-5 space-y-4">
                                <p className="text-xs text-gray-600 dark:text-zinc-400 leading-relaxed">
                                    Flagged drafts move to the <strong>Flagged</strong> tab and are skipped by Auto-AI and bulk runs until you click <strong>Resolve</strong>.
                                </p>

                                <div className="space-y-1.5">
                                    <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400 block">
                                        Quick Reasons
                                    </span>
                                    <div className="flex flex-wrap gap-1.5">
                                        {FLAG_REASON_PRESETS.map(preset => {
                                            const active = flagReasonInput.trim().toLowerCase() === preset.toLowerCase()
                                            return (
                                                <button
                                                    key={preset}
                                                    type="button"
                                                    onClick={() => setFlagReasonInput(preset)}
                                                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors cursor-pointer ${
                                                        active
                                                            ? 'bg-rose-600 text-white border-rose-600'
                                                            : 'bg-gray-50 dark:bg-zinc-800 text-gray-700 dark:text-zinc-300 border-gray-200 dark:border-zinc-700 hover:border-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30'
                                                    }`}
                                                >
                                                    {preset}
                                                </button>
                                            )
                                        })}
                                    </div>
                                </div>

                                <div className="space-y-1.5">
                                    <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300">
                                        Flag Reason <span className="text-rose-500">*</span>
                                    </label>
                                    <textarea
                                        rows={2}
                                        value={flagReasonInput}
                                        onChange={(e) => setFlagReasonInput(e.target.value)}
                                        placeholder="Describe what needs verification (e.g. box specs unreadable, photos mismatch title)..."
                                        className="w-full px-3 py-2 text-xs bg-white dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 rounded-lg focus:outline-none focus:ring-1 focus:ring-rose-500 focus:border-rose-500 text-gray-900 dark:text-zinc-100"
                                    />
                                </div>
                            </div>

                            <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50">
                                <button
                                    type="button"
                                    disabled={Boolean(flagSavingId)}
                                    onClick={() => setFlagModalDraft(null)}
                                    className="px-3.5 py-1.5 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-md transition-colors cursor-pointer"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    disabled={Boolean(flagSavingId)}
                                    onClick={handleSaveFlag}
                                    className="px-4 py-1.5 text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white rounded-md inline-flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50 cursor-pointer"
                                >
                                    {flagSavingId ? <Loader2 size={13} className="animate-spin" /> : <Flag size={13} />}
                                    Flag Product
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── New Listing Settings Modal (Price Set) ───────────────── */}
                {renderPriceSettingsModal()}
            </div>
        )
    }

    // ═══════════════════════════════════════════════════════════════════════
    // VIEW 2: BULK ADD FORM
    // ═══════════════════════════════════════════════════════════════════════
    if (viewMode === 'add-bulk') {
        return (
            <div className="space-y-4 font-sans font-[family-name:var(--font-inter)]">
                <div className="flex items-center gap-3 bg-white dark:bg-zinc-900 p-4 border dark:border-zinc-800 rounded-lg shadow-sm">
                    <button type="button" onClick={handleBackToList} className="p-1.5 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-full">
                        <ArrowLeft size={16} />
                    </button>
                    <div>
                        <h2 className="text-base font-bold">Bulk Add Raw Listings</h2>
                        <p className="text-xs text-gray-500">Enter multiple product names + images. AI will generate content in bulk after saving.</p>
                    </div>
                </div>

                <div className="space-y-4">
                    <div className="space-y-4">
                        {bulkRows.map((row, idx) => (
                            <div
                                key={row.id}
                                className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-5 shadow-xs space-y-4 transition-all"
                            >
                                {/* Top Header: Index Badge, Status Badge, Competitor Link + Extract Button, and Delete */}
                                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pb-3 border-b border-gray-100 dark:border-zinc-800">
                                    <div className="flex items-center gap-2">
                                        <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-orange-500/10 text-orange-600 font-bold text-xs">
                                            #{idx + 1}
                                        </span>
                                        {(() => {
                                            const hasImg = row.images && row.images.length > 0
                                            const hasLnk = Boolean(row.productLink && row.productLink.trim().length > 0)
                                            const hasNm = Boolean(row.rawName && row.rawName.trim().length > 0)
                                            if (hasImg && !hasLnk && !hasNm) return <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-100 text-purple-700 dark:bg-purple-950/40 dark:text-purple-300 border border-purple-200" title="Image Only">📷 Img Only</span>
                                            if (hasLnk && !hasImg && !hasNm) return <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300 border border-blue-200" title="Link Only">🔗 Link Only</span>
                                            if (hasNm && !hasImg && !hasLnk) return <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300 border border-amber-200" title="Name Only">📝 Name Only</span>
                                            if (hasNm || hasImg || hasLnk) return <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange-100 text-orange-700 dark:bg-orange-950/40 dark:text-orange-300 border border-orange-200" title="Pending Draft">⏳ Draft</span>
                                            return null
                                        })()}
                                        {row.extractedCategory?.path && (
                                            <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold bg-emerald-50 dark:bg-emerald-950/30 px-2 py-0.5 rounded-full border border-emerald-200 dark:border-emerald-800 truncate max-w-[200px]" title={row.extractedCategory.path}>
                                                ✓ {row.extractedCategory.path.split('>').pop()?.trim()}
                                            </span>
                                        )}
                                    </div>

                                    {/* Competitor URL Input with Extract & Delete */}
                                    <div className="flex items-center gap-2 w-full sm:w-auto flex-1 sm:max-w-xl sm:ml-auto">
                                        <div className="relative flex-1 flex gap-1.5">
                                            <input
                                                type="url"
                                                value={row.productLink || ''}
                                                onChange={(e) => {
                                                    const next = [...bulkRows]
                                                    next[idx].productLink = e.target.value
                                                    setBulkRows(next)
                                                }}
                                                placeholder="Auto-fill from Competitor URL (Daraz, Amazon, etc.)"
                                                className="flex-1 h-8 px-2.5 border border-gray-300 dark:border-zinc-700 rounded-md text-xs bg-gray-50/50 dark:bg-zinc-800/60 focus:bg-white dark:focus:bg-zinc-850 focus:ring-1 focus:ring-blue-500 focus:outline-none"
                                            />
                                            <button
                                                type="button"
                                                disabled={row.isExtracting || !row.productLink?.trim()}
                                                onClick={() => handleExtractRowLink(idx)}
                                                className="h-8 px-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-md text-xs font-semibold flex items-center gap-1 shrink-0 transition-all shadow-xs"
                                                title="Auto-extract name, price, images, and category"
                                            >
                                                {row.isExtracting ? (
                                                    <Loader2 size={12} className="animate-spin" />
                                                ) : (
                                                    <>
                                                        <Zap size={11} />
                                                        Extract
                                                    </>
                                                )}
                                            </button>
                                        </div>
                                        {bulkRows.length > 1 && (
                                            <button
                                                type="button"
                                                onClick={() => setBulkRows(bulkRows.filter(r => r.id !== row.id))}
                                                className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 rounded-md transition-colors shrink-0"
                                                title="Remove this product"
                                            >
                                                <Trash2 size={15} />
                                            </button>
                                        )}
                                    </div>
                                </div>

                                {/* Section 1: Product Raw Name + Target Accounts */}
                                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                                    <div className="lg:col-span-7 space-y-1">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                            Product Raw Name
                                            <span className="text-[10px] text-gray-400 font-normal">(Optional if link or images provided)</span>
                                        </label>
                                        <input
                                            type="text"
                                            value={row.rawName}
                                            onChange={(e) => {
                                                const next = [...bulkRows]
                                                next[idx].rawName = e.target.value
                                                setBulkRows(next)
                                            }}
                                            placeholder="e.g. Zodiac Bracelet Watch Gold Tone"
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs bg-white dark:bg-zinc-800 focus:ring-1 focus:ring-orange-500 focus:outline-none font-medium"
                                        />
                                    </div>

                                    <div className="lg:col-span-5 space-y-1">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 block">
                                            Target Seller Accounts
                                        </label>
                                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                                            {stores.map(store => {
                                                const active = row.targetStores.includes(store.id)
                                                return (
                                                    <button
                                                        key={store.id}
                                                        type="button"
                                                        onClick={() => {
                                                            if (isStoreRestricted && stores.length === 1) return
                                                            const next = [...bulkRows]
                                                            const target = next[idx].targetStores
                                                            next[idx].targetStores = target.includes(store.id)
                                                                ? target.filter(id => id !== store.id)
                                                                : [...target, store.id]
                                                            setBulkRows(next)
                                                        }}
                                                        className={`px-2.5 py-1 rounded-md text-xs font-semibold border transition-all ${
                                                            active
                                                                ? 'bg-orange-500/10 text-orange-600 border-orange-500 shadow-xs'
                                                                : 'bg-gray-50 dark:bg-zinc-800 border-gray-200 dark:border-zinc-700 text-gray-500 hover:text-gray-700'
                                                        }`}
                                                    >
                                                        {store.seller_account}
                                                    </button>
                                                )
                                            })}
                                        </div>
                                    </div>
                                </div>

                                {/* Section 2: Pricing & Supplier Row */}
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3 bg-gray-50/70 dark:bg-zinc-850/40 p-3.5 rounded-lg border border-gray-200/80 dark:border-zinc-800">
                                    {/* Supplier */}
                                    <div className="space-y-1">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 block">
                                            Supplier
                                        </label>
                                        <SearchableSupplierSelect
                                            suppliers={suppliers}
                                            value={row.supplier_id || ''}
                                            onChange={(val) => {
                                                const next = [...bulkRows]
                                                next[idx].supplier_id = val || undefined
                                                setBulkRows(next)
                                            }}
                                            placeholder="Search Supplier..."
                                        />
                                    </div>

                                    {/* Wholesale Price */}
                                    <div className="space-y-1">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 block">
                                            Wholesale Price (NPR)
                                        </label>
                                        <input
                                            type="number"
                                            placeholder="Cost Price"
                                            value={row.wholesale_price || ''}
                                            onChange={(e) => {
                                                const next = [...bulkRows]
                                                const val = e.target.value ? Number(e.target.value) : undefined
                                                next[idx].wholesale_price = val
                                                setBulkRows(next)
                                            }}
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs bg-white dark:bg-zinc-800 focus:outline-none focus:ring-1 focus:ring-orange-500 font-medium"
                                        />
                                    </div>

                                    {/* Sales Price (Special Price) */}
                                    <div className="space-y-1">
                                        <div className="flex items-center justify-between">
                                            <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 block">
                                                Sales Price (NPR)
                                                <span className="text-[10px] text-orange-600 font-normal ml-1">(Special)</span>
                                            </label>
                                            {row.price ? (
                                                <span className="text-[10px] font-semibold text-orange-600">Listed: {row.price}</span>
                                            ) : null}
                                        </div>
                                        <input
                                            type="number"
                                            placeholder="Special Price"
                                            value={row.special_price || ''}
                                            onChange={(e) => {
                                                const next = [...bulkRows]
                                                let val = e.target.value ? Number(e.target.value) : undefined
                                                if (val && row.mrp_price && val > row.mrp_price) {
                                                    alert(`Sales price cannot be greater than MRP price (NPR ${row.mrp_price})`)
                                                    val = row.mrp_price
                                                }
                                                next[idx].special_price = val
                                                next[idx].price = (val && val > 0) ? val + 200 : undefined
                                                setBulkRows(next)
                                            }}
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs bg-white dark:bg-zinc-800 focus:outline-none focus:ring-1 focus:ring-orange-500 font-medium"
                                        />
                                        {(() => {
                                            const profit = computeProfitInfo(row.extractedCategory?.path, row.special_price || row.price, row.wholesale_price)
                                            if (!profit) return null
                                            return (
                                                <div className="pt-0.5">
                                                    {profit.hasWholesale ? (
                                                        <div className={`text-[11px] font-bold flex items-center gap-1 ${
                                                            profit.isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                                        }`}>
                                                            <span>{profit.isPositive ? 'Profit:' : 'Loss:'}</span>
                                                            <span>{profit.isPositive ? '+' : ''}NPR {profit.profit}</span>
                                                        </div>
                                                    ) : (
                                                        <div className="text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                                                            Receivable: NPR {profit.receivableAmount}
                                                        </div>
                                                    )}
                                                </div>
                                            )
                                        })()}
                                    </div>

                                    {/* Campaign Price */}
                                    <div className="space-y-1">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 block">
                                            Campaign Price (NPR)
                                            <span className="text-[10px] text-purple-600 font-semibold ml-1">(Optional)</span>
                                        </label>
                                        <input
                                            type="number"
                                            placeholder="Campaign Price"
                                            value={row.campaign_price || ''}
                                            onChange={(e) => {
                                                const next = [...bulkRows]
                                                const val = e.target.value ? Number(e.target.value) : undefined
                                                next[idx].campaign_price = val
                                                setBulkRows(next)
                                            }}
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs bg-white dark:bg-zinc-800 focus:outline-none focus:ring-1 focus:ring-orange-500 font-medium"
                                        />
                                        {(() => {
                                            const campProfit = computeProfitInfo(row.extractedCategory?.path, row.campaign_price, row.wholesale_price)
                                            if (!campProfit) return null
                                            return (
                                                <div className="pt-0.5">
                                                    {campProfit.hasWholesale ? (
                                                        <div className={`text-[11px] font-bold flex items-center gap-1 ${
                                                            campProfit.isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                                        }`}>
                                                            <span>{campProfit.isPositive ? 'Campaign:' : 'Loss:'}</span>
                                                            <span>{campProfit.isPositive ? '+' : ''}NPR {campProfit.profit}</span>
                                                        </div>
                                                    ) : (
                                                        <div className="text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                                                            Receivable: NPR {campProfit.receivableAmount}
                                                        </div>
                                                    )}
                                                </div>
                                            )
                                        })()}
                                    </div>

                                    {/* M Campaign Price */}
                                    <div className="space-y-1">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 block">
                                            M Campaign Price (NPR)
                                            <span className="text-[10px] text-rose-600 font-semibold ml-1">(Optional)</span>
                                        </label>
                                        <input
                                            type="number"
                                            placeholder="M Campaign Price"
                                            value={row.mega_campaign_price || ''}
                                            onChange={(e) => {
                                                const next = [...bulkRows]
                                                const val = e.target.value ? Number(e.target.value) : undefined
                                                next[idx].mega_campaign_price = val
                                                setBulkRows(next)
                                            }}
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs bg-white dark:bg-zinc-800 focus:outline-none focus:ring-1 focus:ring-orange-500 font-medium"
                                        />
                                        {(() => {
                                            const mCampProfit = computeProfitInfo(row.extractedCategory?.path, row.mega_campaign_price, row.wholesale_price)
                                            if (!mCampProfit) return null
                                            return (
                                                <div className="pt-0.5">
                                                    {mCampProfit.hasWholesale ? (
                                                        <div className={`text-[11px] font-bold flex items-center gap-1 ${
                                                            mCampProfit.isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                                        }`}>
                                                            <span>{mCampProfit.isPositive ? 'M. Camp:' : 'Loss:'}</span>
                                                            <span>{mCampProfit.isPositive ? '+' : ''}NPR {mCampProfit.profit}</span>
                                                        </div>
                                                    ) : (
                                                        <div className="text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                                                            Receivable: NPR {mCampProfit.receivableAmount}
                                                        </div>
                                                    )}
                                                </div>
                                            )
                                        })()}
                                    </div>

                                    {/* MRP Price */}
                                    <div className="space-y-1">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 block">
                                            MRP Price (NPR)
                                            <span className="text-[10px] text-emerald-600 font-semibold ml-1">(Optional)</span>
                                        </label>
                                        <input
                                            type="number"
                                            placeholder="MRP Price"
                                            value={row.mrp_price || ''}
                                            onChange={(e) => {
                                                const next = [...bulkRows]
                                                const val = e.target.value ? Number(e.target.value) : undefined
                                                next[idx].mrp_price = val
                                                if (val && val > 0) {
                                                    next[idx].special_price = val
                                                    if (!next[idx].price || next[idx].price <= val) {
                                                        next[idx].price = val + 200
                                                    }
                                                }
                                                setBulkRows(next)
                                            }}
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs bg-white dark:bg-zinc-800 focus:outline-none focus:ring-1 focus:ring-orange-500 font-medium"
                                        />
                                    </div>
                                </div>

                                {/* Section 3: Product Images Strip */}
                                <div className="space-y-1.5">
                                    <div className="flex items-center justify-between">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                            <span>Images</span>
                                            <span className="text-[10px] text-gray-400 font-normal">(Drag to reorder - first image is Primary)</span>
                                        </label>
                                        <span className="text-[11px] text-gray-400">{row.images.length}/8 images</span>
                                    </div>
                                    <div className="flex flex-wrap gap-2 items-center">
                                        {row.images.map((img, imgIdx) => (
                                            <div 
                                                key={imgIdx} 
                                                draggable
                                                onDragStart={() => {
                                                    setBulkDragSourceRowId(row.id);
                                                    setBulkDragImageIdx(imgIdx);
                                                }}
                                                onDragOver={(e) => {
                                                    e.preventDefault();
                                                    if (bulkDragSourceRowId === row.id) {
                                                        setBulkDragOverIdx(imgIdx);
                                                    }
                                                }}
                                                onDragLeave={() => setBulkDragOverIdx(null)}
                                                onDrop={(e) => {
                                                    e.preventDefault();
                                                    if (bulkDragSourceRowId !== row.id || bulkDragImageIdx === null || bulkDragImageIdx === imgIdx) return;
                                                    
                                                    const next = [...bulkRows];
                                                    const reordered = [...row.images];
                                                    const [moved] = reordered.splice(bulkDragImageIdx, 1);
                                                    reordered.splice(imgIdx, 0, moved);
                                                    
                                                    next[idx].images = reordered;
                                                    setBulkRows(next);
                                                    
                                                    setBulkDragSourceRowId(null);
                                                    setBulkDragImageIdx(null);
                                                    setBulkDragOverIdx(null);
                                                }}
                                                onDragEnd={() => {
                                                    setBulkDragSourceRowId(null);
                                                    setBulkDragImageIdx(null);
                                                    setBulkDragOverIdx(null);
                                                }}
                                                className={`relative w-20 h-20 sm:w-24 sm:h-24 border-2 rounded-lg overflow-hidden group cursor-grab active:cursor-grabbing transition-all ${
                                                    bulkDragSourceRowId === row.id && bulkDragOverIdx === imgIdx 
                                                        ? 'border-orange-500 scale-105 shadow-md' 
                                                        : imgIdx === 0 
                                                            ? 'border-orange-500 shadow-xs ring-1 ring-orange-500/20' 
                                                            : 'border-gray-200 dark:border-zinc-700 hover:border-gray-300'
                                                }`}
                                            >
                                                <img src={getCachedImageUrl(img, 256)} className="w-full h-full object-cover" alt="" />
                                                
                                                {/* Primary badge */}
                                                {imgIdx === 0 && (
                                                    <span className="absolute top-0 left-0 bg-orange-500 text-white text-[9px] font-bold px-1.5 py-0.5 rounded-br shadow-xs select-none">
                                                        Primary
                                                    </span>
                                                )}

                                                {/* Center View Icon */}
                                                <div 
                                                    onClick={() => setPreviewLargeImage({ url: img, index: imgIdx, bulkRowIndex: idx })}
                                                    className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center text-white transition-opacity z-10 cursor-pointer"
                                                >
                                                    <div className="w-6 h-6 rounded-full bg-white/20 backdrop-blur-xs flex items-center justify-center text-white">
                                                        <Maximize2 size={13} />
                                                    </div>
                                                </div>

                                                {/* Delete button: only deletes when clicked */}
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        const next = [...bulkRows]
                                                        next[idx].images = next[idx].images.filter((_, i) => i !== imgIdx)
                                                        setBulkRows(next)
                                                    }}
                                                    className="absolute top-1 right-1 w-6 h-6 bg-red-600/90 hover:bg-red-600 active:scale-95 text-white rounded-md shadow-md opacity-0 group-hover:opacity-100 transition-all flex items-center justify-center z-20 hover:scale-110 cursor-pointer"
                                                    title="Delete image"
                                                >
                                                    <Trash2 size={12} />
                                                </button>
                                            </div>
                                        ))}
                                        {row.images.length < 8 && (
                                            <label className="w-20 h-20 sm:w-24 sm:h-24 border border-dashed border-gray-300 dark:border-zinc-700 rounded-lg flex flex-col items-center justify-center gap-1 cursor-pointer hover:border-orange-500 hover:bg-orange-50/20 transition-all shrink-0">
                                                {bulkUploadingId === row.id
                                                    ? <Loader2 className="animate-spin text-orange-500" size={16} />
                                                    : <Upload className="text-gray-400 group-hover:text-orange-500 transition-colors" size={16} />
                                                }
                                                <span className="text-[10px] text-gray-400 font-medium">Add Photos</span>
                                                <input
                                                    type="file"
                                                    accept="image/*"
                                                    multiple
                                                    onChange={(e) => handleBulkImageUpload(row.id, e)}
                                                    className="hidden"
                                                    disabled={!!bulkUploadingId}
                                                />
                                            </label>
                                        )}
                                    </div>

                                    {/* Pre-Flight Image Validation Line in Bulk Row */}
                                    <div className="pt-1.5 space-y-1 max-w-xs">
                                        <div className="flex items-center justify-between text-[10px] font-semibold">
                                            <span className="flex items-center gap-1 text-gray-600 dark:text-zinc-400">
                                                <span className={`inline-block w-1.5 h-1.5 rounded-full ${row.images.length > 3 ? 'bg-emerald-500' : 'bg-amber-400'}`} />
                                                Photos: {row.images.length}
                                            </span>
                                            <span className={row.images.length > 3 ? 'text-emerald-600 dark:text-emerald-400 font-bold' : 'text-amber-600 dark:text-amber-400 font-bold'}>
                                                {row.images.length < 2
                                                    ? 'Min 2-3 images needed'
                                                    : row.images.length <= 3
                                                    ? 'Acceptable (2-3)'
                                                    : 'Ready (>3 images ✓)'}
                                            </span>
                                        </div>
                                        <div className="w-full bg-gray-100 dark:bg-zinc-800 h-1.5 rounded-full overflow-hidden p-0.5 border border-gray-200 dark:border-zinc-700">
                                            <div
                                                className={`h-full rounded-full transition-all duration-300 ${
                                                    row.images.length > 3
                                                        ? 'bg-emerald-500'
                                                        : 'bg-amber-400'
                                                }`}
                                                style={{
                                                    width: `${Math.min(100, Math.max(12, (row.images.length / 4) * 100))}%`
                                                }}
                                            />
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>

                    {/* Bottom Action Bar */}
                    <div className="p-4 bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl shadow-xs flex justify-between items-center">
                        <button
                            type="button"
                            onClick={() => setBulkRows([...bulkRows, {
                                id: crypto.randomUUID(),
                                rawName: '',
                                images: [],
                                targetStores: (isStoreRestricted && stores.length === 1) ? [stores[0].id] : [],
                                price: undefined,
                                special_price: undefined,
                                campaign_price: undefined,
                                mega_campaign_price: undefined,
                                supplier_id: undefined,
                                wholesale_price: undefined
                            }])}
                            className="px-3.5 py-2 border border-gray-300 dark:border-zinc-700 hover:bg-gray-50 dark:hover:bg-zinc-800 rounded-lg font-bold flex items-center gap-1.5 text-xs text-gray-700 dark:text-zinc-200 transition-colors"
                        >
                            <Plus size={14} /> Add Another Product
                        </button>

                        <div className="flex items-center gap-2.5">
                            <button
                                type="button"
                                onClick={handleBackToList}
                                className="px-4 py-2 border border-gray-300 dark:border-zinc-700 hover:bg-gray-50 dark:hover:bg-zinc-800 rounded-lg text-xs font-medium text-gray-600 dark:text-zinc-300 transition-colors"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={handleSaveBulkDrafts}
                                className="px-5 py-2 bg-orange-500 hover:bg-orange-600 active:scale-[0.98] text-white rounded-lg font-bold shadow-xs text-xs transition-all flex items-center gap-1.5"
                            >
                                <Check size={14} />
                                Save Drafts ({bulkRows.filter(r => r.rawName.trim() || r.productLink?.trim() || r.images.length > 0).length})
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        )
    }

    // ═══════════════════════════════════════════════════════════════════════
    // VIEW 3: FULL ADD / EDIT FORM
    // ═══════════════════════════════════════════════════════════════════════
    return (
        <div className="space-y-5 font-sans font-[family-name:var(--font-inter)]">
            {/* Merged Header & AI Generator Bar */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-white dark:bg-zinc-900 p-4 border dark:border-zinc-800 rounded-xl shadow-sm">
                {/* 1. Left: Back Arrow, Title & Subtitle */}
                <div className="flex items-center gap-3">
                    <button type="button" onClick={handleBackToList} className="p-2 hover:bg-orange-50 dark:hover:bg-zinc-800 rounded-full text-gray-500 hover:text-orange-600 transition-all">
                        <ArrowLeft size={16} />
                    </button>
                    <div>
                        <h2 className="text-base font-bold text-gray-900 dark:text-zinc-100">
                            {viewMode === 'edit-single' ? '✎ Edit & Configure Listing' : '✦ New Product Listing'}
                        </h2>
                        <p className="text-xs flex items-center gap-1 mt-0.5">
                            {savingDraft && <span className="flex items-center gap-1 text-orange-500 font-medium"><Loader2 className="animate-spin" size={10} /> Auto-saving draft...</span>}
                            {!savingDraft && editingDraftId && <span className="flex items-center gap-1 text-green-600 font-medium"><CheckCircle2 size={10} /> Draft saved in database</span>}
                            {!editingDraftId && !savingDraft && <span className="text-gray-400">Name your product to auto-save as draft</span>}
                        </p>
                    </div>
                </div>

                {/* 2. Middle: AI Generator */}
                <div className="flex flex-wrap items-center gap-2.5 bg-orange-50/80 dark:bg-orange-950/20 border border-orange-200/70 dark:border-orange-900/30 px-3 py-1.5 rounded-lg">
                    <span className="text-xs font-bold text-orange-600 dark:text-orange-400 flex items-center gap-1.5">
                        <Sparkles size={14} />
                        AI Generator
                    </span>
                    <select
                        value={aiModel}
                        onChange={(e) => setAiModel(e.target.value)}
                        className="py-1 px-2.5 border border-orange-200 dark:border-zinc-700 rounded-md text-xs bg-white dark:bg-zinc-800 text-gray-700 dark:text-zinc-200 focus:outline-none focus:ring-1 focus:ring-orange-400 font-medium"
                    >
                        <option value="gemini-3.5-flash">Gemini 3.5 Flash (Free Tier)</option>
                        <option value="gemini-3.6-flash">Gemini 3.6 Flash</option>
                        <option value="gpt-4o-mini">GPT-4o Mini</option>
                        <option value="gpt-4o">GPT-4o (Vision)</option>
                    </select>
                    <button
                        type="button"
                        onClick={handleAIGenerate}
                        disabled={generating || !rawName}
                        className="px-4 py-1.5 bg-orange-500 hover:bg-orange-600 active:scale-95 text-white rounded-md text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 shadow-sm transition-all"
                    >
                        {generating ? <RefreshCw className="animate-spin" size={12} /> : <Sparkles size={12} />}
                        {generating ? 'Generating...' : 'Generate Content'}
                    </button>
                </div>

                {/* 3. Right: Live Draft */}
                <div className="flex items-center gap-2 text-xs text-gray-400 self-end lg:self-center">
                    <span className="w-2 h-2 rounded-full bg-orange-400 animate-pulse" />
                    <span>Live Draft</span>
                </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-5">

                    {/* Wholesale Pricing & Supplier Card (Internal Inventory & Target Pricing) */}
                    <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-6 space-y-5 shadow-xs">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                            <div>
                                <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                    Wholesale Price &amp; Supplier
                                    <span className="text-xs font-normal text-gray-400 dark:text-zinc-500">(Optional - Internal Inventory &amp; Target Pricing)</span>
                                </h3>
                                <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                                    Link a supplier and prices for internal inventory tracking and profit calculation on Daraz Average Sales Price.
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={handleOpenPriceSettingsModal}
                                className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-gray-200 dark:border-zinc-700 bg-gray-50 dark:bg-zinc-800 hover:bg-orange-50 hover:border-orange-300 hover:text-orange-600 dark:hover:bg-orange-950/30 dark:hover:text-orange-400 text-[11px] font-semibold text-gray-600 dark:text-zinc-300 transition-colors cursor-pointer"
                                title="Configure Price Set rules (Sales profit %, Campaign & M Campaign discount %)"
                            >
                                <Settings size={12} />
                                <span>Price Set (+{priceSettings.salesProfitPercent}% / -{priceSettings.campaignDiscountPercent}% / -{priceSettings.megaCampaignDiscountPercent}%)</span>
                            </button>
                        </div>
                        {(() => {
                            const editingDraftObj = editingDraftId ? drafts.find(d => d.id === editingDraftId) : null
                            const isEditingPushed = Boolean(
                                editingDraftObj && (
                                    editingDraftObj.status === 'pushed' ||
                                    editingDraftObj.status === 'pushing' ||
                                    editingDraftObj.draft_type === 'pushed'
                                )
                            )
                            const hasFormReadyContent = Boolean(
                                (categoryId || (categoryPath && categoryPath.trim().length > 0)) &&
                                Boolean(Object.values(descriptionsPerStore)[0]?.trim() || description?.trim()) &&
                                (
                                    Object.values(highlightsPerStore).some(arr => Array.isArray(arr) && arr.some(h => h?.trim())) ||
                                    highlights.some(h => h?.trim())
                                ) &&
                                images.length > 0
                            )
                            const showSuggestedPrice = !isEditingPushed && Boolean(
                                (editingDraftObj && isDraftReadyToPublish(editingDraftObj)) || hasFormReadyContent
                            )
                            const suggestedInfo = showSuggestedPrice
                                ? computeSuggestedPriceInfo(categoryPath, wholesalePrice)
                                : null

                            return (
                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3.5">
                            {/* Supplier Dropdown */}
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">
                                    Supplier
                                </label>
                                <SearchableSupplierSelect
                                    suppliers={suppliers}
                                    value={selectedSupplierId}
                                    onChange={(val) => {
                                        setSelectedSupplierId(val)
                                        patchDraft({ supplier_id: val || undefined })
                                    }}
                                    placeholder="Search & Select Supplier (Optional)"
                                />
                            </div>

                            {/* Wholesale Price Input */}
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">
                                    Wholesale Price (NPR)
                                </label>
                                <input
                                    type="number"
                                    placeholder="e.g. 350"
                                    value={wholesalePrice || ''}
                                    onChange={(e) => {
                                        const val = e.target.value ? Number(e.target.value) : undefined
                                        setWholesalePrice(val)
                                        patchDraft({ wholesale_price: val })
                                    }}
                                    className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-medium"
                                />
                            </div>

                            {/* Sales Price (Special Price) Input */}
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">
                                    Sales Price (NPR)
                                    <span className="text-[10px] text-orange-600 font-semibold ml-1">(Special Price)</span>
                                </label>
                                <input
                                    type="number"
                                    placeholder="e.g. 500"
                                    value={specialPrice !== undefined && specialPrice !== null ? specialPrice : ''}
                                    onChange={(e) => {
                                        const val = e.target.value ? Number(e.target.value) : undefined
                                        if (val && mrpPrice && val > mrpPrice) {
                                            alert(`Sales price cannot be greater than MRP price (NPR ${mrpPrice})`)
                                            setSpecialPrice(mrpPrice)
                                            patchDraft({ special_price: mrpPrice })
                                            return
                                        }
                                        setSpecialPrice(val)
                                        if (val && (!sellingPrice || sellingPrice <= val)) {
                                            setSellingPrice(val + 200)
                                        }
                                        patchDraft({ special_price: val })
                                    }}
                                    className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-medium"
                                />
                                {(specialPrice && sellingPrice) || suggestedInfo ? (
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px]">
                                        {specialPrice && sellingPrice ? (
                                            <span className="text-gray-400">Listed Price: NPR {sellingPrice}</span>
                                        ) : null}
                                        {suggestedInfo ? (
                                            suggestedInfo.isLoading ? (
                                                <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
                                                    <Loader2 size={10} className="animate-spin" />
                                                    Suggested Price...
                                                </span>
                                            ) : (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        let nextSales = suggestedInfo.suggestedPrice
                                                        if (mrpPrice && nextSales > mrpPrice) {
                                                            alert(`Sales price cannot be greater than MRP price (NPR ${mrpPrice})`)
                                                            nextSales = mrpPrice
                                                        }
                                                        const nextListed = (!sellingPrice || sellingPrice <= nextSales)
                                                            ? nextSales + 200
                                                            : sellingPrice
                                                        setSpecialPrice(nextSales)
                                                        if (nextListed !== sellingPrice) {
                                                            setSellingPrice(nextListed)
                                                        }
                                                        patchDraft({
                                                            special_price: nextSales,
                                                            ...(nextListed !== sellingPrice ? { price: nextListed } : {})
                                                        })
                                                    }}
                                                    title={`${suggestedInfo.salesProfitPercent}% Net Profit Suggested Price: ((NPR ${wholesalePrice} × (1 + ${suggestedInfo.salesProfitPercent}%))${suggestedInfo.totalFixedFeesAmount > 0 ? ` + NPR ${suggestedInfo.totalFixedFeesAmount} handling/fixed fees` : ''}) / (1 - ${suggestedInfo.totalCommRate.toFixed(2)}%) = NPR ${suggestedInfo.exactPrice} → Rounded up to 5 = NPR ${suggestedInfo.suggestedPrice}. Click to apply as Sales Price.`}
                                                    className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-950/60 border border-amber-200 dark:border-amber-800/60 px-1.5 py-0.5 rounded transition-colors cursor-pointer"
                                                >
                                                    Suggested Price: NPR {suggestedInfo.suggestedPrice}
                                                </button>
                                            )
                                        ) : null}
                                    </div>
                                ) : null}

                                {/* Real-time Profit / Receivable Calculation */}
                                {(() => {
                                    const profitInfo = computeProfitInfo(categoryPath, specialPrice || sellingPrice, wholesalePrice)
                                    if (!profitInfo) return null
                                    return (
                                        <div className="pt-0.5">
                                            {profitInfo.hasWholesale ? (
                                                <div className={`text-[11px] font-bold flex flex-wrap items-center gap-x-1 gap-y-0.5 ${
                                                    profitInfo.isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                                }`}>
                                                    <span>{profitInfo.isPositive ? 'Profit:' : 'Loss:'}</span>
                                                    <span>{profitInfo.isPositive ? '+' : '-'}NPR {Math.abs(profitInfo.profit ?? 0).toFixed(2)}</span>
                                                    {profitInfo.profitPercent !== null && (
                                                        <span className="text-[10px] font-semibold">
                                                            ({profitInfo.profitPercent >= 0 ? '+' : ''}{profitInfo.profitPercent}%)
                                                        </span>
                                                    )}
                                                    <span
                                                        className="text-[10px] text-gray-400 font-normal"
                                                        title={`Raw Category Comm: ${profitInfo.commRate.toFixed(2)}% (+13% VAT: ${(profitInfo.commRate * 1.13).toFixed(2)}%) + Active % Fees = ${profitInfo.totalCommRate.toFixed(2)}%${profitInfo.totalFixedFees > 0 ? ` + NPR ${profitInfo.totalFixedFees} Handling/Fixed Fees` : ''}. Net Payout: NPR ${profitInfo.receivableAmount}`}
                                                    >
                                                        ({profitInfo.totalCommRate.toFixed(2)}%{profitInfo.totalFixedFees > 0 ? ` + Rs.${profitInfo.totalFixedFees}` : ' comm'})
                                                    </span>
                                                </div>
                                            ) : (
                                                <div className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 flex items-center gap-1">
                                                    <span>Receivable:</span>
                                                    <span>NPR {profitInfo.receivableAmount}</span>
                                                </div>
                                            )}
                                        </div>
                                    )
                                })()}
                            </div>

                            {/* Campaign Price Input */}
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">
                                    Campaign Price (NPR)
                                    <span className="text-[10px] text-purple-600 font-semibold ml-1">(Optional)</span>
                                </label>
                                <input
                                    type="number"
                                    placeholder="e.g. 450"
                                    value={campaignPrice !== undefined && campaignPrice !== null ? campaignPrice : ''}
                                    onChange={(e) => {
                                        const val = e.target.value ? Number(e.target.value) : undefined
                                        setCampaignPrice(val)
                                        patchDraft({ campaign_price: (val ?? null) as any })
                                    }}
                                    className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-medium"
                                />
                                {suggestedInfo ? (
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px]">
                                        {suggestedInfo.isLoading ? (
                                            <span className="inline-flex items-center gap-1 font-medium text-purple-600 dark:text-purple-400">
                                                <Loader2 size={10} className="animate-spin" />
                                                Suggested Price...
                                            </span>
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const nextCamp = suggestedInfo.suggestedCampaignPrice
                                                    setCampaignPrice(nextCamp)
                                                    patchDraft({ campaign_price: nextCamp })
                                                }}
                                                title={`Campaign Suggested Price (-${suggestedInfo.campaignDiscountPercent}% off Suggested Sales NPR ${suggestedInfo.suggestedPrice}): NPR ${suggestedInfo.exactCampaignPrice} → Rounded to 5 = NPR ${suggestedInfo.suggestedCampaignPrice}. Click to apply.`}
                                                className="inline-flex items-center gap-1 font-semibold text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/40 hover:bg-purple-100 dark:hover:bg-purple-950/60 border border-purple-200 dark:border-purple-800/60 px-1.5 py-0.5 rounded transition-colors cursor-pointer"
                                            >
                                                Suggested Price: NPR {suggestedInfo.suggestedCampaignPrice}
                                            </button>
                                        )}
                                    </div>
                                ) : null}

                                {/* Real-time Profit / Receivable for Campaign */}
                                {(() => {
                                    const campProfitInfo = computeProfitInfo(categoryPath, campaignPrice, wholesalePrice)
                                    if (!campProfitInfo) return null
                                    return (
                                        <div className="pt-0.5">
                                            {campProfitInfo.hasWholesale ? (
                                                <div
                                                    className={`text-[11px] font-bold flex flex-wrap items-center gap-x-1 gap-y-0.5 ${
                                                        campProfitInfo.isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                                    }`}
                                                    title={`Net Payout: NPR ${campProfitInfo.receivableAmount} after ${campProfitInfo.totalCommRate.toFixed(2)}%${campProfitInfo.totalFixedFees > 0 ? ` + NPR ${campProfitInfo.totalFixedFees} handling/fixed fees` : ''}`}
                                                >
                                                    <span>{campProfitInfo.isPositive ? 'Campaign Profit:' : 'Campaign Loss:'}</span>
                                                    <span>{campProfitInfo.isPositive ? '+' : '-'}NPR {Math.abs(campProfitInfo.profit ?? 0).toFixed(2)}</span>
                                                    {campProfitInfo.profitPercent !== null && (
                                                        <span className="text-[10px] font-semibold">
                                                            ({campProfitInfo.profitPercent >= 0 ? '+' : ''}{campProfitInfo.profitPercent}%)
                                                        </span>
                                                    )}
                                                </div>
                                            ) : (
                                                <div className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 flex items-center gap-1">
                                                    <span>Receivable:</span>
                                                    <span>NPR {campProfitInfo.receivableAmount}</span>
                                                </div>
                                            )}
                                        </div>
                                    )
                                })()}
                            </div>

                            {/* M Campaign Price Input */}
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">
                                    M Campaign Price (NPR)
                                    <span className="text-[10px] text-rose-600 font-semibold ml-1">(Optional)</span>
                                </label>
                                <input
                                    type="number"
                                    placeholder="e.g. 420"
                                    value={megaCampaignPrice !== undefined && megaCampaignPrice !== null ? megaCampaignPrice : ''}
                                    onChange={(e) => {
                                        const val = e.target.value ? Number(e.target.value) : undefined
                                        setMegaCampaignPrice(val)
                                        patchDraft({ mega_campaign_price: (val ?? null) as any })
                                    }}
                                    className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-medium"
                                />
                                {suggestedInfo ? (
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px]">
                                        {suggestedInfo.isLoading ? (
                                            <span className="inline-flex items-center gap-1 font-medium text-rose-600 dark:text-rose-400">
                                                <Loader2 size={10} className="animate-spin" />
                                                Suggested Price...
                                            </span>
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const nextMega = suggestedInfo.suggestedMegaCampaignPrice
                                                    setMegaCampaignPrice(nextMega)
                                                    patchDraft({ mega_campaign_price: nextMega })
                                                }}
                                                title={`M Campaign Suggested Price (-${suggestedInfo.megaCampaignDiscountPercent}% off Suggested Campaign NPR ${suggestedInfo.suggestedCampaignPrice}): NPR ${suggestedInfo.exactMegaCampaignPrice} → Rounded to 5 = NPR ${suggestedInfo.suggestedMegaCampaignPrice}. Click to apply.`}
                                                className="inline-flex items-center gap-1 font-semibold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/60 border border-rose-200 dark:border-rose-800/60 px-1.5 py-0.5 rounded transition-colors cursor-pointer"
                                            >
                                                Suggested Price: NPR {suggestedInfo.suggestedMegaCampaignPrice}
                                            </button>
                                        )}
                                    </div>
                                ) : null}

                                {/* Real-time Profit / Receivable for M Campaign */}
                                {(() => {
                                    const mCampProfitInfo = computeProfitInfo(categoryPath, megaCampaignPrice, wholesalePrice)
                                    if (!mCampProfitInfo) return null
                                    return (
                                        <div className="pt-0.5">
                                            {mCampProfitInfo.hasWholesale ? (
                                                <div
                                                    className={`text-[11px] font-bold flex flex-wrap items-center gap-x-1 gap-y-0.5 ${
                                                        mCampProfitInfo.isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                                    }`}
                                                    title={`Net Payout: NPR ${mCampProfitInfo.receivableAmount} after ${mCampProfitInfo.totalCommRate.toFixed(2)}%${mCampProfitInfo.totalFixedFees > 0 ? ` + NPR ${mCampProfitInfo.totalFixedFees} handling/fixed fees` : ''}`}
                                                >
                                                    <span>{mCampProfitInfo.isPositive ? 'M. Camp Profit:' : 'M. Camp Loss:'}</span>
                                                    <span>{mCampProfitInfo.isPositive ? '+' : '-'}NPR {Math.abs(mCampProfitInfo.profit ?? 0).toFixed(2)}</span>
                                                    {mCampProfitInfo.profitPercent !== null && (
                                                        <span className="text-[10px] font-semibold">
                                                            ({mCampProfitInfo.profitPercent >= 0 ? '+' : ''}{mCampProfitInfo.profitPercent}%)
                                                        </span>
                                                    )}
                                                </div>
                                            ) : (
                                                <div className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 flex items-center gap-1">
                                                    <span>Receivable:</span>
                                                    <span>NPR {mCampProfitInfo.receivableAmount}</span>
                                                </div>
                                            )}
                                        </div>
                                    )
                                })()}
                            </div>

                            {/* MRP Price Input */}
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">
                                    MRP Price (NPR)
                                    <span className="text-[10px] text-emerald-600 font-semibold ml-1">(Optional)</span>
                                </label>
                                <input
                                    type="number"
                                    placeholder="e.g. 600"
                                    value={mrpPrice !== undefined && mrpPrice !== null ? mrpPrice : ''}
                                    onChange={(e) => {
                                        const val = e.target.value ? Number(e.target.value) : undefined
                                        setMrpPrice(val)
                                        if (val) {
                                            // auto set sales price too
                                            setSpecialPrice(val)
                                            if (!sellingPrice || sellingPrice <= val) {
                                                setSellingPrice(val + 200)
                                            }
                                            patchDraft({ mrp_price: val, special_price: val })
                                        } else {
                                            patchDraft({ mrp_price: undefined })
                                        }
                                    }}
                                    className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-medium"
                                />
                                {mrpPrice ? (
                                    <p className="text-[10px] text-emerald-600 dark:text-emerald-400 truncate">Max cap for Sales Price</p>
                                ) : null}
                            </div>
                        </div>
                            )
                        })()}
                    </div>

                    {/* Section 1: Basic Information */}
                    <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-6 space-y-6 shadow-xs">
                        <div>
                            <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                Basic Information
                            </h3>
                            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                                Provide basic details, target seller accounts, product title, and images.
                            </p>
                        </div>

                        {/* Seller Accounts */}
                        <div className="space-y-1.5">
                            <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                Target Seller Accounts <span className="text-red-500 font-bold">*</span>
                            </label>
                            <div className="flex flex-wrap gap-2">
                                {stores.map(store => (
                                    <button
                                        key={store.id}
                                        type="button"
                                        onClick={() => {
                                            if (isStoreRestricted && stores.length === 1) return
                                            setSelectedStores(prev =>
                                                prev.includes(store.id)
                                                    ? prev.filter(id => id !== store.id)
                                                    : [...prev, store.id]
                                            )
                                        }}
                                        className={`h-8 px-3 rounded-md text-xs font-medium border transition-all ${selectedStores.includes(store.id)
                                            ? 'bg-orange-500/10 text-orange-600 border-orange-500 font-bold'
                                            : 'bg-white dark:bg-zinc-850 border-gray-300 dark:border-zinc-700 text-gray-700 dark:text-zinc-300 hover:border-gray-400'
                                            }`}
                                    >
                                        {store.seller_account}
                                    </button>
                                ))}
                            </div>
                            {selectedStores.length === 0 && (
                                <p className="text-[11px] text-amber-600 dark:text-amber-400 font-medium flex items-center gap-1">
                                    <AlertTriangle size={12} className="shrink-0" />
                                    No seller account selected yet — choose the target store before pushing to Daraz.
                                </p>
                            )}
                            {selectedStores.length > 1 && (
                                <p className="text-xs text-orange-600 font-medium">
                                    ✦ AI will generate {selectedStores.length} unique SEO titles — one per store
                                </p>
                            )}
                        </div>

                        {/* Competitor Link Auto-fill */}
                        <div className="p-3.5 bg-blue-50/60 dark:bg-blue-950/20 border border-blue-100 dark:border-blue-900/40 rounded-lg space-y-1.5">
                            <label className="text-xs font-semibold text-blue-900 dark:text-blue-300 flex items-center gap-1.5">
                                <LinkIcon size={13} className="text-blue-600 dark:text-blue-400" />
                                Auto-fill from Competitor Product Link
                                <span className="text-[10px] text-blue-600/80 dark:text-blue-400/80 font-normal">(Daraz, Amazon, Alibaba, AliExpress, etc.)</span>
                            </label>
                            <div className="flex gap-2">
                                <input
                                    type="url"
                                    placeholder="Paste competitor URL (e.g. https://www.daraz.com.np/products/...)"
                                    value={singleProductLink}
                                    onChange={(e) => setSingleProductLink(e.target.value)}
                                    className="flex-1 h-9 px-3 border border-blue-200 dark:border-blue-800 rounded-md text-xs bg-white dark:bg-zinc-900 text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                />
                                <button
                                    type="button"
                                    disabled={singleIsExtracting || !singleProductLink.trim()}
                                    onClick={handleSingleExtractLink}
                                    className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-md text-xs font-semibold flex items-center gap-1.5 shrink-0 shadow-xs transition-colors"
                                >
                                    {singleIsExtracting ? (
                                        <>
                                            <Loader2 size={13} className="animate-spin" />
                                            Extracting...
                                        </>
                                    ) : (
                                        <>
                                            <Zap size={13} />
                                            Extract ⚡
                                        </>
                                    )}
                                </button>
                            </div>
                        </div>

                        {/* Raw Name */}
                        <div className="space-y-1">
                            <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                Product Raw Name <span className="text-red-500 font-bold">*</span>
                            </label>
                            <input
                                type="text"
                                placeholder="e.g. Zodiac Constellation Charm Bracelet"
                                value={rawName}
                                onChange={(e) => setRawName(e.target.value)}
                                onBlur={handleRawNameBlur}
                                className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-normal"
                                required
                            />
                            <p className="text-[11px] text-gray-400">Saved automatically as draft when you leave this field</p>
                        </div>

                        {/* Product Title / Name on Daraz — always visible */}
                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                    Product Title (Name on Daraz) <span className="text-red-500 font-bold">*</span>
                                </label>
                                <span className="text-[11px] text-gray-400">
                                    {((activeTitleStoreId || selectedStores[0]) ? (titlesPerStore[activeTitleStoreId || selectedStores[0]] || '') : (titlesPerStore['__manual__'] || Object.values(titlesPerStore)[0] || '')).length}/255
                                </span>
                            </div>

                            {/* Per-store tabs — only when multiple stores */}
                            {selectedStores.length > 1 && (
                                <div className="flex gap-1 border-b dark:border-zinc-800">
                                    {selectedStores.map(storeId => {
                                        const store = stores.find(s => s.id === storeId)
                                        return (
                                            <button
                                                key={storeId}
                                                type="button"
                                                onClick={() => setActiveTitleStoreId(storeId)}
                                                className={`px-3 py-1.5 text-xs font-semibold rounded-t transition-all ${
                                                    (activeTitleStoreId || selectedStores[0]) === storeId
                                                        ? 'bg-orange-500 text-white'
                                                        : 'text-gray-500 hover:text-gray-800 dark:text-zinc-400 hover:bg-gray-100 dark:hover:bg-zinc-800'
                                                }`}
                                            >
                                                {store?.seller_account || storeId}
                                            </button>
                                        )
                                    })}
                                </div>
                            )}

                            {/* Title input — always shown */}
                            {(() => {
                                const storeId = activeTitleStoreId || selectedStores[0]
                                const titleVal = (storeId && titlesPerStore[storeId])
                                    ? titlesPerStore[storeId]
                                    : (titlesPerStore['__manual__'] || Object.values(titlesPerStore)[0] || '')
                                return (
                                    <div className="space-y-1">
                                        {selectedStores.length > 1 && storeId && (
                                            <span className="text-[10px] text-gray-400">
                                                {stores.find(s => s.id === storeId)?.seller_account}
                                            </span>
                                        )}
                                        <input
                                            type="text"
                                            value={titleVal}
                                            onChange={(e) => {
                                                const val = e.target.value
                                                setIsAiGeneratedTitle(false)
                                                if (storeId) {
                                                    setTitlesPerStore(prev => ({ ...prev, [storeId]: val, '__manual__': val }))
                                                } else {
                                                    setTitlesPerStore(prev => ({ ...prev, '__manual__': val }))
                                                }
                                            }}
                                            maxLength={255}
                                            placeholder={rawName ? `e.g. ${rawName} — Premium Quality...` : 'Enter the product title that will appear on Daraz'}
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-normal"
                                        />
                                        <p className="text-[11px] text-gray-400">
                                            {isAiGeneratedTitle
                                                ? <span className="text-orange-500 font-medium">✦ AI-generated title — you can edit it</span>
                                                : 'Type title manually or click "Generate Content" to auto-generate an SEO title'
                                            }
                                        </p>
                                    </div>
                                )
                            })()}
                        </div>

                        {/* Category Picker with auto-select — always uses stable product-level name, never changes when switching store title tabs */}
                        <CategoryPicker
                            productName={(() => {
                                const cleanRaw = (rawName || '').trim()
                                if (cleanRaw && !cleanRaw.startsWith('[Image Only]') && !cleanRaw.startsWith('[Link')) {
                                    return cleanRaw
                                }
                                const primaryStoreId = selectedStores[0]
                                const primaryTitle = (primaryStoreId && titlesPerStore[primaryStoreId])
                                    || titlesPerStore['__manual__']
                                    || Object.values(titlesPerStore).find(t => t && t.trim() !== '')
                                    || ''
                                return primaryTitle || cleanRaw
                            })()}
                            selectedCategoryId={categoryId}
                            selectedCategoryPath={categoryPath}
                            onSelectCategory={(id, path) => {
                                setCategoryId(id)
                                setCategoryPath(path)
                                setAiCategorySuggestion(null) // clear after selection
                                patchDraft({ category_id: id, category_path: path })
                            }}
                            autoSelectCategoryPath={aiCategorySuggestion}
                        />

                        {/* Images — Draggable + Primary Badge */}
                        <div className="space-y-2">
                            <div className="flex items-center justify-between">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                    Product Images <span className="text-red-500 font-bold">* (Add min 3)</span>
                                    {images[0] && aiModel === 'gpt-4o' && (
                                        <span className="text-[10px] bg-orange-100 text-orange-700 dark:bg-orange-950/20 px-1.5 py-0.5 rounded font-semibold">
                                            AI Vision: Reading image ✓
                                        </span>
                                    )}
                                </label>
                                <button
                                    type="button"
                                    onClick={handleOpenAiStudioFromEditForm}
                                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold text-white bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-600 hover:to-amber-600 rounded-md transition-all shadow-xs cursor-pointer"
                                    title="Open AI Studio to generate white cover & lifestyle images"
                                >
                                    <Sparkles size={12} />
                                    AI Image Studio
                                </button>
                            </div>
                            <p className="text-xs text-gray-400">Drag to reorder. First image is your <strong>primary listing image</strong>.</p>
                            <div className="flex flex-wrap gap-3">
                                {images.map((img, idx) => (
                                    <div
                                        key={idx}
                                        draggable
                                        onDragStart={() => setDragImageIdx(idx)}
                                        onDragOver={(e) => { e.preventDefault(); setDragOverIdx(idx) }}
                                        onDragLeave={() => setDragOverIdx(null)}
                                        onDrop={(e) => {
                                            e.preventDefault()
                                            if (dragImageIdx === null || dragImageIdx === idx) return
                                            const reordered = [...images]
                                            const [moved] = reordered.splice(dragImageIdx, 1)
                                            reordered.splice(idx, 0, moved)
                                            setImages(reordered)
                                            setDragImageIdx(null)
                                            setDragOverIdx(null)
                                        }}
                                        onDragEnd={() => { setDragImageIdx(null); setDragOverIdx(null) }}
                                        onClick={() => setPreviewLargeImage({ url: img, index: idx })}
                                        className={`relative w-28 h-28 group border-2 rounded-xl overflow-hidden cursor-pointer transition-all shadow-xs select-none
                                            ${dragOverIdx === idx ? 'border-orange-500 scale-105 shadow-md' : idx === 0 ? 'border-orange-500 ring-2 ring-orange-500/20 shadow-xs' : 'border-gray-200 dark:border-zinc-700 hover:border-orange-400 dark:hover:border-orange-500'}`}
                                        title="Click to view large image"
                                    >
                                        <img 
                                            src={img} 
                                            className="w-full h-full object-cover transition-transform duration-250 group-hover:scale-108" 
                                            alt="" 
                                        />
                                        
                                        {/* Primary badge */}
                                        {idx === 0 && (
                                            <span className="absolute top-0 left-0 bg-gradient-to-r from-orange-600 to-amber-600 text-white text-[9px] font-bold px-1.5 py-0.5 rounded-br shadow-xs z-10 pointer-events-none">
                                                Primary
                                            </span>
                                        )}
                                        
                                        {/* Center enlarge hint on hover */}
                                        <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px] opacity-0 group-hover:opacity-100 flex flex-col items-center justify-center text-white transition-opacity duration-150 pointer-events-none z-10">
                                            <div className="w-8 h-8 rounded-full bg-white/25 backdrop-blur-md flex items-center justify-center text-white mb-1 shadow-sm group-hover:scale-110 transition-transform">
                                                <Maximize2 size={15} />
                                            </div>
                                            <span className="text-[10px] font-medium tracking-tight text-white/95">View Large</span>
                                        </div>

                                        {/* Distinct Delete button - ONLY deletes when this button is clicked */}
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation()
                                                removeImage(idx)
                                            }}
                                            className="absolute top-1.5 right-1.5 w-7 h-7 bg-red-600/90 hover:bg-red-600 active:scale-95 text-white rounded-lg shadow-md opacity-0 group-hover:opacity-100 transition-all duration-150 flex items-center justify-center z-20 hover:scale-110 cursor-pointer"
                                            title="Delete image"
                                        >
                                            <Trash2 size={13} />
                                        </button>
                                    </div>
                                ))}
                                {images.length < 8 && (
                                    <>
                                        <label className="w-28 h-28 rounded-lg border-2 border-dashed border-gray-300 dark:border-zinc-700 hover:border-orange-500 dark:hover:border-orange-400 bg-gray-50/50 dark:bg-zinc-800/40 hover:bg-orange-50/30 dark:hover:bg-orange-950/20 flex flex-col items-center justify-center cursor-pointer transition-all shadow-2xs group">
                                            {uploadingImage ? (
                                                <div className="flex flex-col items-center gap-1">
                                                    <Loader2 className="animate-spin text-orange-500" size={22} />
                                                    <span className="text-[10px] text-orange-600 font-semibold">Uploading...</span>
                                                </div>
                                            ) : (
                                                <>
                                                    <div className="w-8 h-8 rounded-full bg-orange-100 dark:bg-orange-950/40 text-orange-600 dark:text-orange-400 flex items-center justify-center mb-1 group-hover:scale-110 transition-transform">
                                                        <Upload size={16} />
                                                    </div>
                                                    <span className="text-xs text-gray-700 dark:text-zinc-200 font-bold">Add Photos</span>
                                                    <span className="text-[10px] text-gray-400">Select Multiple</span>
                                                </>
                                            )}
                                            <input
                                                type="file"
                                                accept="image/*"
                                                multiple
                                                onChange={handleImageUpload}
                                                className="hidden"
                                                disabled={uploadingImage}
                                            />
                                        </label>

                                        <button
                                            type="button"
                                            disabled={uploadingImage}
                                            onClick={() => handlePasteToEditForm(false)}
                                            className="w-28 h-28 rounded-lg border-2 border-dashed border-emerald-300 dark:border-emerald-800 hover:border-emerald-500 bg-emerald-50/40 dark:bg-emerald-950/20 hover:bg-emerald-50/80 dark:hover:bg-emerald-950/40 flex flex-col items-center justify-center cursor-pointer transition-all shadow-2xs group disabled:opacity-50"
                                            title="Paste copied image from Gemini or ChatGPT (or press Ctrl+V)"
                                        >
                                            <div className="w-8 h-8 rounded-full bg-emerald-100 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mb-1 group-hover:scale-110 transition-transform">
                                                <Copy size={15} />
                                            </div>
                                            <span className="text-xs text-emerald-800 dark:text-emerald-200 font-bold">Paste Image</span>
                                            <span className="text-[10px] text-emerald-600/80 dark:text-emerald-400/80">Ctrl + V (Add)</span>
                                        </button>

                                        {images.length > 0 && (
                                            <button
                                                type="button"
                                                disabled={uploadingImage}
                                                onClick={() => handlePasteToEditForm(true)}
                                                className="w-28 h-28 rounded-lg border-2 border-dashed border-blue-300 dark:border-blue-800 hover:border-blue-500 bg-blue-50/40 dark:bg-blue-950/20 hover:bg-blue-50/80 dark:hover:bg-blue-950/40 flex flex-col items-center justify-center cursor-pointer transition-all shadow-2xs group disabled:opacity-50"
                                                title="Paste copied image from Gemini/ChatGPT and REPLACE old images"
                                            >
                                                <div className="w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center mb-1 group-hover:scale-110 transition-transform">
                                                    <Copy size={15} />
                                                </div>
                                                <span className="text-xs text-blue-800 dark:text-blue-200 font-bold">Paste & Replace</span>
                                                <span className="text-[10px] text-blue-600/80 dark:text-blue-400/80">Replace Old</span>
                                            </button>
                                        )}
                                    </>
                                )}
                            </div>

                            {/* Pre-Flight Image Validation Line (<2 yellow, 2-3 yellow, >3 green) */}
                            <div className="pt-2 space-y-1.5 max-w-md">
                                <div className="flex items-center justify-between text-[11px] font-semibold">
                                    <span className="flex items-center gap-1.5 text-gray-700 dark:text-zinc-300">
                                        <span className={`inline-block w-2 h-2 rounded-full ${images.length > 3 ? 'bg-emerald-500' : 'bg-amber-400'}`} />
                                        Pre-flight Check: {images.length} Image{images.length !== 1 ? 's' : ''}
                                    </span>
                                    <span className={images.length > 3 ? 'text-emerald-600 dark:text-emerald-400 font-bold' : 'text-amber-600 dark:text-amber-400 font-bold'}>
                                        {images.length < 2
                                            ? 'Min 2-3 images required'
                                            : images.length <= 3
                                            ? 'Standard gallery (2-3 images)'
                                            : 'Excellent gallery (>3 images ✓)'}
                                    </span>
                                </div>
                                <div className="w-full bg-gray-100 dark:bg-zinc-800 h-2 rounded-full overflow-hidden p-0.5 border border-gray-200 dark:border-zinc-700">
                                    <div
                                        className={`h-full rounded-full transition-all duration-300 ${
                                            images.length > 3
                                                ? 'bg-emerald-500 shadow-sm shadow-emerald-500/40'
                                                : 'bg-amber-400 shadow-sm shadow-amber-400/40'
                                        }`}
                                        style={{
                                            width: `${Math.min(100, Math.max(12, (images.length / 4) * 100))}%`
                                        }}
                                    />
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Section 2: Product Specification */}
                    <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-6 space-y-6 shadow-xs">
                        <div className="flex items-center justify-between">
                            <div>
                                <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                    Product Specification
                                </h3>
                                <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                                    Category-specific attributes and key properties required by Daraz.
                                </p>
                            </div>
                            {categoryId && (
                                <span className="text-xs bg-[#f8f9fa] dark:bg-zinc-850 text-orange-600 dark:text-orange-400 font-semibold px-2.5 py-1 rounded-md border border-gray-200 dark:border-zinc-700">
                                    {categoryPath.split(' > ').slice(-2).join(' > ')}
                                </span>
                            )}
                        </div>

                        {categoryId ? (
                            <DynamicAttributesForm
                                categoryId={categoryId}
                                values={dynamicAttributes}
                                onChange={(key, val, aliasKeys) => {
                                    const next = { ...dynamicAttributes, [key]: val }
                                    if (aliasKeys && aliasKeys.length > 0) {
                                        aliasKeys.forEach(ak => { delete next[ak] })
                                    }
                                    setDynamicAttributes(next)
                                    setDeletedAttrKeys(prev => {
                                        const withoutKey = prev.filter(x => x !== key)
                                        return aliasKeys && aliasKeys.length > 0
                                            ? Array.from(new Set([...withoutKey, ...aliasKeys]))
                                            : withoutKey
                                    })
                                    if (editingDraftId) {
                                        patchDraft({
                                            attributes: { [key]: val },
                                            ...(aliasKeys && aliasKeys.length > 0 ? { deleted_attribute_keys: aliasKeys } : {})
                                        })
                                    }
                                }}
                                onDelete={(keys) => {
                                    if (!keys || keys.length === 0) return
                                    const next = { ...dynamicAttributes }
                                    keys.forEach(k => { delete next[k] })
                                    setDynamicAttributes(next)
                                    setDeletedAttrKeys(prev => Array.from(new Set([...prev, ...keys])))
                                    if (editingDraftId) {
                                        patchDraft({ deleted_attribute_keys: keys })
                                    }
                                }}
                                onLoadSaleProps={(props) => setSaleProps(props)}
                                onLoadAttributesSchema={(schema) => setAttributesSchema(schema)}
                            />
                        ) : (
                            <div className="p-5 bg-[#f8f9fa] dark:bg-zinc-850/50 text-center rounded-lg border border-dashed border-gray-300 dark:border-zinc-700 space-y-1">
                                <Info className="text-gray-400 mx-auto mb-1" size={18} />
                                <p className="text-xs font-medium text-gray-600 dark:text-zinc-400">Select category above to load specification fields</p>
                                <p className="text-[11px] text-gray-400">AI will auto-suggest a category when you click "Generate Content"</p>
                            </div>
                        )}
                    </div>

                    {/* Section 3: Price, Stock & Variants (Daraz Seller Center Design) */}
                    <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-6 space-y-6 shadow-xs">
                        {/* Section Header */}
                        <div>
                            <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                Price, Stock &amp; Variants
                            </h3>
                            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                                You can add variants to a product that has more than one option, such as size or color.
                            </p>
                        </div>

                        {/* Variant 1 Card */}
                        <div className="bg-[#f8f9fa] dark:bg-zinc-850/50 border border-gray-200/90 dark:border-zinc-800 rounded-lg p-5 sm:p-6 space-y-4">
                            {/* Variant 1 Info Header */}
                            <div className="space-y-1">
                                <div className="text-xs font-semibold text-gray-900 dark:text-zinc-100 flex items-center gap-1">
                                    <span className="text-red-500 font-bold">*</span> Variant1
                                </div>
                                <div className="text-xs text-gray-500 dark:text-zinc-400 font-normal">Variant Name</div>
                                <div className="text-xs font-medium text-gray-800 dark:text-zinc-200">
                                    {variant1Name || 'Color Family'}
                                </div>
                                <div className="text-xs text-gray-400 font-normal">
                                    Spot a missing attribute value?{' '}
                                    <button
                                        type="button"
                                        onClick={() => variant1InputRef.current?.focus()}
                                        className="text-blue-500 hover:text-blue-600 hover:underline"
                                    >
                                        click me
                                    </button>
                                </div>
                            </div>

                            {/* Total Variants & Add Image Checkbox */}
                            <div className="space-y-2.5 pt-1">
                                <div className="text-xs font-medium text-gray-700 dark:text-zinc-300">
                                    Total Variants
                                </div>
                                <label className="flex items-center gap-2 cursor-pointer text-xs select-none">
                                    <input
                                        type="checkbox"
                                        checked={addVariantImages}
                                        onChange={(e) => setAddVariantImages(e.target.checked)}
                                        className="w-3.5 h-3.5 rounded border-gray-300 text-orange-500 focus:ring-orange-500 cursor-pointer"
                                    />
                                    <span className="text-gray-700 dark:text-zinc-300 font-normal">Add Image</span>
                                    <span className="text-gray-400 text-xs font-normal">Max 8 images for each variant.</span>
                                </label>

                                {/* Dotted Container for Tags and Input */}
                                <div className="border border-dashed border-gray-300 dark:border-zinc-700 rounded-md p-3.5 bg-white dark:bg-zinc-900 space-y-3">
                                    {/* Integrated Input Box with Tags */}
                                    <div className="flex flex-wrap items-center gap-1.5 p-1.5 border border-gray-300 dark:border-zinc-700 rounded-md bg-white dark:bg-zinc-850 focus-within:border-orange-500 focus-within:ring-1 focus-within:ring-orange-500 transition-all min-h-[38px]">
                                        {variant1Values.map(val => (
                                            <span
                                                key={val}
                                                className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-[#f0f2f5] dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 rounded text-xs font-medium text-gray-800 dark:text-zinc-200"
                                            >
                                                {val}
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        const next = variant1Values.filter(v => v !== val)
                                                        setVariant1Values(next)
                                                        if (next.length === 0 && variant2Values.length === 0) setHasVariants(false)
                                                    }}
                                                    className="text-gray-400 hover:text-red-500 font-bold ml-0.5 text-xs leading-none"
                                                >
                                                    ×
                                                </button>
                                            </span>
                                        ))}

                                        <input
                                            ref={variant1InputRef}
                                            type="text"
                                            list="variant1-standard-options"
                                            placeholder={variant1Values.length === 0 ? "Please type or select" : "Type more or select..."}
                                            value={variantInputText}
                                            onChange={(e) => setVariantInputText(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter') {
                                                    e.preventDefault()
                                                    const val = variantInputText.trim()
                                                    if (val && !variant1Values.includes(val)) {
                                                        setVariant1Values([...variant1Values, val])
                                                        setHasVariants(true)
                                                        setVariantInputText('')
                                                    }
                                                }
                                            }}
                                            className="flex-1 min-w-[140px] border-none outline-none text-xs bg-transparent text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 py-1 px-1.5"
                                        />

                                        {variantInputText.trim() && (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const val = variantInputText.trim()
                                                    if (val && !variant1Values.includes(val)) {
                                                        setVariant1Values([...variant1Values, val])
                                                        setHasVariants(true)
                                                        setVariantInputText('')
                                                    }
                                                }}
                                                className="px-2.5 py-1 bg-orange-500 hover:bg-orange-600 text-white rounded text-xs font-medium shrink-0"
                                            >
                                                Add
                                            </button>
                                        )}
                                    </div>

                                    <datalist id="variant1-standard-options">
                                        {availableV1Options
                                            .filter((opt: string) => !variant1Values.includes(opt))
                                            .map((opt: string) => (
                                                <option key={opt} value={opt} />
                                            ))}
                                    </datalist>

                                    {/* Quick Select Chips */}
                                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                        <span className="text-xs text-gray-400 font-normal mr-1">Quick Select:</span>
                                        {availableV1Options
                                            .filter((opt: string) => !variant1Values.includes(opt))
                                            .slice(0, 14)
                                            .map((opt: string) => (
                                                <button
                                                    key={opt}
                                                    type="button"
                                                    onClick={() => {
                                                        setVariant1Values([...variant1Values, opt])
                                                        setHasVariants(true)
                                                    }}
                                                    className="px-2 py-0.5 rounded text-xs bg-gray-50 dark:bg-zinc-800 hover:bg-orange-50 dark:hover:bg-orange-950/20 hover:text-orange-600 hover:border-orange-300 text-gray-600 dark:text-zinc-300 border border-gray-200 dark:border-zinc-700 transition-colors"
                                                >
                                                    + {opt}
                                                </button>
                                            ))}
                                    </div>
                                </div>

                                {/* Per-Variant Image Uploaders (Shown when Add Image is enabled) */}
                                {addVariantImages && variant1Values.length > 0 && (
                                    <div className="pt-3 space-y-3">
                                        <div className="text-xs font-semibold text-gray-700 dark:text-zinc-300">
                                            Variant Images (Max 8 per variant)
                                        </div>
                                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                                            {variant1Values.map(val => {
                                                const currentImgs = variantImages[val] || []
                                                return (
                                                    <div key={val} className="p-3 bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-700 rounded-lg space-y-2">
                                                        <div className="flex items-center justify-between">
                                                            <span className="text-xs font-semibold text-gray-800 dark:text-zinc-200">{val}</span>
                                                            <span className="text-[11px] text-gray-400">{currentImgs.length}/8 images</span>
                                                        </div>
                                                        <div className="flex flex-wrap gap-2">
                                                            {currentImgs.map((imgUrl, imgIdx) => (
                                                                <div key={imgIdx} className="relative w-12 h-12 rounded border dark:border-zinc-700 overflow-hidden group">
                                                                    <img src={getCachedImageUrl(imgUrl, 128)} alt="" className="w-full h-full object-cover" />
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => handleRemoveVariantImage(val, imgIdx)}
                                                                        className="absolute inset-0 bg-black/60 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity text-xs"
                                                                    >
                                                                        ×
                                                                    </button>
                                                                </div>
                                                            ))}
                                                            {currentImgs.length < 8 && (
                                                                <label className="w-12 h-12 border border-dashed border-gray-300 dark:border-zinc-700 rounded flex flex-col items-center justify-center cursor-pointer hover:border-orange-500 text-gray-400 hover:text-orange-500 transition-colors">
                                                                    <Upload size={14} />
                                                                    <span className="text-[9px] mt-0.5">Upload</span>
                                                                    <input
                                                                        type="file"
                                                                        accept="image/*"
                                                                        className="hidden"
                                                                        onChange={(e) => {
                                                                            const file = e.target.files?.[0]
                                                                            if (file) handleVariantImageUpload(val, file)
                                                                        }}
                                                                    />
                                                                </label>
                                                            )}
                                                        </div>
                                                    </div>
                                                )
                                            })}
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Optional Variant 2 Card (e.g. Size) */}
                        {showVariant2 ? (
                            <div className="bg-[#f8f9fa] dark:bg-zinc-850/50 border border-gray-200/90 dark:border-zinc-800 rounded-lg p-5 sm:p-6 space-y-4">
                                <div className="flex items-center justify-between">
                                    <div className="space-y-1">
                                        <div className="text-xs font-semibold text-gray-900 dark:text-zinc-100">
                                            Variant 2
                                        </div>
                                        <div className="text-xs text-gray-500 dark:text-zinc-400">Variant Name: <span className="font-medium text-gray-800 dark:text-zinc-200">{variant2Name || 'Size'}</span></div>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setShowVariant2(false)
                                            setVariant2Values([])
                                        }}
                                        className="text-xs text-red-500 hover:underline font-medium"
                                    >
                                        Remove Variant 2
                                    </button>
                                </div>

                                <div className="border border-dashed border-gray-300 dark:border-zinc-700 rounded-md p-3.5 bg-white dark:bg-zinc-900 space-y-3">
                                    <div className="flex flex-wrap items-center gap-1.5 p-1.5 border border-gray-300 dark:border-zinc-700 rounded-md bg-white dark:bg-zinc-850 focus-within:border-orange-500 focus-within:ring-1 focus-within:ring-orange-500 transition-all min-h-[38px]">
                                        {variant2Values.map(val => (
                                            <span
                                                key={val}
                                                className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-[#f0f2f5] dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 rounded text-xs font-medium text-gray-800 dark:text-zinc-200"
                                            >
                                                {val}
                                                <button
                                                    type="button"
                                                    onClick={() => setVariant2Values(variant2Values.filter(v => v !== val))}
                                                    className="text-gray-400 hover:text-red-500 font-bold ml-0.5 text-xs leading-none"
                                                >
                                                    ×
                                                </button>
                                            </span>
                                        ))}

                                        <input
                                            ref={variant2InputRef}
                                            type="text"
                                            list="variant2-standard-options"
                                            placeholder={variant2Values.length === 0 ? "Please type or select size" : "Type more or select size..."}
                                            value={variant2InputText}
                                            onChange={(e) => setVariant2InputText(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter') {
                                                    e.preventDefault()
                                                    const val = variant2InputText.trim()
                                                    if (val && !variant2Values.includes(val)) {
                                                        setVariant2Values([...variant2Values, val])
                                                        setVariant2InputText('')
                                                    }
                                                }
                                            }}
                                            className="flex-1 min-w-[140px] border-none outline-none text-xs bg-transparent text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 py-1 px-1.5"
                                        />

                                        {variant2InputText.trim() && (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const val = variant2InputText.trim()
                                                    if (val && !variant2Values.includes(val)) {
                                                        setVariant2Values([...variant2Values, val])
                                                        setVariant2InputText('')
                                                    }
                                                }}
                                                className="px-2.5 py-1 bg-orange-500 hover:bg-orange-600 text-white rounded text-xs font-medium shrink-0"
                                            >
                                                Add
                                            </button>
                                        )}
                                    </div>

                                    <datalist id="variant2-standard-options">
                                        {availableV2Options
                                            .filter((opt: string) => !variant2Values.includes(opt))
                                            .map((opt: string) => (
                                                <option key={opt} value={opt} />
                                            ))}
                                    </datalist>

                                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                        <span className="text-xs text-gray-400 font-normal mr-1">Quick Select:</span>
                                        {availableV2Options
                                            .filter((opt: string) => !variant2Values.includes(opt))
                                            .slice(0, 12)
                                            .map((opt: string) => (
                                                <button
                                                    key={opt}
                                                    type="button"
                                                    onClick={() => setVariant2Values([...variant2Values, opt])}
                                                    className="px-2 py-0.5 rounded text-xs bg-gray-50 dark:bg-zinc-800 hover:bg-orange-50 dark:hover:bg-orange-950/20 hover:text-orange-600 hover:border-orange-300 text-gray-600 dark:text-zinc-300 border border-gray-200 dark:border-zinc-700 transition-colors"
                                                >
                                                    + {opt}
                                                </button>
                                            ))}
                                    </div>
                                </div>
                            </div>
                        ) : (
                            <button
                                type="button"
                                onClick={() => setShowVariant2(true)}
                                className="px-3.5 py-2 border border-dashed border-gray-300 dark:border-zinc-700 hover:border-orange-500 text-gray-600 dark:text-zinc-400 hover:text-orange-600 hover:bg-orange-50/40 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors"
                            >
                                <Plus size={14} /> Add Second Variant ({variant2Name || 'Size'})
                            </button>
                        )}

                        {/* Price & Stock Section */}
                        <div className="space-y-3 pt-3">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                <h4 className="text-sm font-semibold text-gray-900 dark:text-zinc-100 flex items-center gap-1">
                                    <span className="text-red-500 font-bold">*</span> Price &amp; Stock
                                </h4>

                                {skuRows.length > 1 && (
                                    <span className="text-xs text-gray-400">
                                        {skuRows.length} variant combinations
                                    </span>
                                )}
                            </div>

                            {/* Batch Edit Bar */}
                            {skuRows.length > 1 && (
                                <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-[#f8f9fa] dark:bg-zinc-850/60 rounded-md border border-gray-200 dark:border-zinc-800">
                                    <div className="flex flex-wrap items-center gap-2.5">
                                        <span className="text-xs font-semibold text-gray-700 dark:text-zinc-300">Batch Edit:</span>
                                        <div className="relative w-32">
                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs font-normal">Rs.</span>
                                            <input
                                                type="number"
                                                placeholder="Price"
                                                value={batchPrice}
                                                onChange={(e) => setBatchPrice(e.target.value)}
                                                className="w-full pl-9 pr-2.5 py-1.5 h-8 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500"
                                            />
                                        </div>
                                        <div className="relative w-32">
                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs font-normal">Rs.</span>
                                            <input
                                                type="number"
                                                placeholder="Special Price"
                                                value={batchSpecialPrice}
                                                onChange={(e) => setBatchSpecialPrice(e.target.value)}
                                                className="w-full pl-9 pr-2.5 py-1.5 h-8 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500"
                                            />
                                        </div>
                                        <div className="w-24">
                                            <input
                                                type="number"
                                                placeholder="Stock"
                                                value={batchStock}
                                                onChange={(e) => setBatchStock(e.target.value)}
                                                className="w-full px-2.5 py-1.5 h-8 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500"
                                            />
                                        </div>
                                        <button
                                            type="button"
                                            onClick={handleBatchApply}
                                            className="px-3.5 py-1.5 h-8 bg-orange-500 hover:bg-orange-600 active:scale-95 text-white rounded text-xs font-semibold shadow-2xs transition-all"
                                        >
                                            Apply to All
                                        </button>
                                    </div>
                                    <span className="text-[11px] text-gray-400 font-normal">Apply common price/stock to all variants</span>
                                </div>
                            )}

                            {/* Daraz Seller Center Style Table */}
                            <div className="border border-gray-200 dark:border-zinc-800 rounded-md overflow-x-auto bg-white dark:bg-zinc-900">
                                <table className="w-full text-left text-xs border-collapse">
                                    <thead className="bg-[#f8f9fa] dark:bg-zinc-800/70 font-semibold border-b border-gray-200 dark:border-zinc-800 text-gray-600 dark:text-zinc-300">
                                        <tr>
                                            {skuRows.length > 0 && (
                                                <th className="py-3 px-3.5 border-r border-gray-200 dark:border-zinc-800 w-44 font-semibold">
                                                    Variant
                                                </th>
                                            )}
                                            <th className="py-3 px-3.5 border-r border-gray-200 dark:border-zinc-800 w-36 font-semibold">
                                                <span className="text-red-500 font-bold mr-0.5">*</span> Price
                                            </th>
                                            <th className="py-3 px-3.5 border-r border-gray-200 dark:border-zinc-800 w-36 font-semibold">
                                                Special Price
                                            </th>
                                            <th className="py-3 px-3.5 border-r border-gray-200 dark:border-zinc-800 w-28 font-semibold">
                                                Stock <span className="text-gray-400 font-normal text-[11px]">ⓘ</span>
                                            </th>
                                            <th className="py-3 px-3.5 border-r border-gray-200 dark:border-zinc-800 min-w-[200px] font-semibold">
                                                SellerSKU
                                            </th>
                                            <th className="py-3 px-3.5 border-r border-gray-200 dark:border-zinc-800 min-w-[160px] font-semibold">
                                                Free Items
                                            </th>
                                            <th className="py-3 px-3.5 text-center w-28 font-semibold">
                                                Availability
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-200 dark:divide-zinc-800 bg-white dark:bg-zinc-900">
                                        {skuRows.length > 0 ? (
                                            /* Multi-variant Rows */
                                            skuRows.map((row, idx) => (
                                                <tr key={idx} className="hover:bg-gray-50/40 dark:hover:bg-zinc-850/30 transition-colors">
                                                    <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                        <div className="flex items-center gap-2.5">
                                                            {row.images && row.images.length > 0 && (
                                                                <img src={getCachedImageUrl(row.images[0], 128)} alt="" className="w-9 h-9 rounded border border-gray-200 dark:border-zinc-750 object-cover shrink-0 bg-gray-50" />
                                                            )}
                                                            <div className="leading-tight">
                                                                <div className="font-semibold text-gray-800 dark:text-zinc-100 text-xs">
                                                                    {row.colorFamily || 'Standard'}
                                                                </div>
                                                                {row.size && (
                                                                    <div className="text-[11px] text-gray-400 font-normal mt-0.5">
                                                                        Size: {row.size}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        </div>
                                                    </td>

                                                    <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                        <div className="relative">
                                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs font-normal">Rs.</span>
                                                            <input
                                                                type="number"
                                                                value={row.price || ''}
                                                                onChange={(e) => {
                                                                    const n = [...skuRows]
                                                                    n[idx].price = Number(e.target.value)
                                                                    setSkuRows(n)
                                                                }}
                                                                placeholder="0"
                                                                className="w-full pl-9 pr-3 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-medium"
                                                                required
                                                            />
                                                        </div>
                                                    </td>

                                                    <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                        {row.specialPrice !== undefined ? (
                                                            <div className="relative">
                                                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs font-normal">Rs.</span>
                                                                <input
                                                                    type="number"
                                                                    value={row.specialPrice || ''}
                                                                    onChange={(e) => {
                                                                        const n = [...skuRows]
                                                                        n[idx].specialPrice = e.target.value ? Number(e.target.value) : undefined
                                                                        setSkuRows(n)
                                                                    }}
                                                                    placeholder="Special"
                                                                    className="w-full pl-9 pr-6 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-medium"
                                                                />
                                                                <button
                                                                    type="button"
                                                                    title="Remove special price"
                                                                    onClick={() => {
                                                                        const n = [...skuRows]
                                                                        n[idx].specialPrice = undefined
                                                                        setSkuRows(n)
                                                                    }}
                                                                    className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-red-500 text-xs font-bold leading-none p-0.5"
                                                                >
                                                                    ×
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    const n = [...skuRows]
                                                                    n[idx].specialPrice = n[idx].price && n[idx].price > 100 ? n[idx].price - 50 : 0
                                                                    setSkuRows(n)
                                                                }}
                                                                className="text-xs text-blue-500 hover:text-blue-600 font-medium hover:underline py-1 px-1.5"
                                                            >
                                                                Add
                                                            </button>
                                                        )}
                                                    </td>

                                                    <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                        <input
                                                            type="number"
                                                            value={row.quantity ?? ''}
                                                            onChange={(e) => {
                                                                const n = [...skuRows]
                                                                n[idx].quantity = Number(e.target.value)
                                                                setSkuRows(n)
                                                            }}
                                                            placeholder="0"
                                                            className="w-full px-3 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-medium"
                                                            required
                                                        />
                                                    </td>

                                                    <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                        <div className="relative">
                                                            <input
                                                                type="text"
                                                                value={row.sellerSku || ''}
                                                                maxLength={200}
                                                                onChange={(e) => {
                                                                    const n = [...skuRows]
                                                                    n[idx].sellerSku = e.target.value
                                                                    setSkuRows(n)
                                                                }}
                                                                placeholder="Seller SKU"
                                                                className="w-full pl-3 pr-14 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-mono"
                                                            />
                                                            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-gray-400 pointer-events-none select-none">
                                                                {(row.sellerSku || '').length}/200
                                                            </span>
                                                        </div>
                                                    </td>

                                                    <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                        <input
                                                            type="text"
                                                            value={row.freeItems || ''}
                                                            onChange={(e) => {
                                                                const n = [...skuRows]
                                                                n[idx].freeItems = e.target.value
                                                                setSkuRows(n)
                                                            }}
                                                            placeholder=""
                                                            className="w-full px-3 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500"
                                                        />
                                                    </td>

                                                    <td className="p-3 text-center align-middle">
                                                        <div className="flex justify-center items-center">
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    const n = [...skuRows]
                                                                    n[idx].available = !(n[idx].available ?? true)
                                                                    setSkuRows(n)
                                                                }}
                                                                className={`w-10 h-5 inline-flex items-center rounded-full p-0.5 transition-colors cursor-pointer ${
                                                                    (row.available ?? true) ? 'bg-orange-500 justify-end' : 'bg-gray-300 dark:bg-zinc-700 justify-start'
                                                                }`}
                                                                title={(row.available ?? true) ? 'Available' : 'Unavailable'}
                                                            >
                                                                <span className="w-4 h-4 rounded-full bg-white shadow-xs" />
                                                            </button>
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))
                                        ) : (
                                            /* Single-Item Row (No Variants Added Yet) */
                                            <tr className="hover:bg-gray-50/40 dark:hover:bg-zinc-850/30 transition-colors">
                                                <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                    <div className="relative">
                                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs font-normal">Rs.</span>
                                                        <input
                                                            type="number"
                                                            value={sellingPrice || ''}
                                                            onChange={(e) => setSellingPrice(Number(e.target.value))}
                                                            placeholder="0"
                                                            className="w-full pl-9 pr-3 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-medium"
                                                            required
                                                        />
                                                    </div>
                                                </td>

                                                <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                    {specialPrice !== undefined ? (
                                                        <div className="relative">
                                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs font-normal">Rs.</span>
                                                            <input
                                                                type="number"
                                                                value={specialPrice || ''}
                                                                onChange={(e) => setSpecialPrice(e.target.value ? Number(e.target.value) : undefined)}
                                                                placeholder="Special"
                                                                className="w-full pl-9 pr-6 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-medium"
                                                            />
                                                            <button
                                                                type="button"
                                                                title="Remove special price"
                                                                onClick={() => setSpecialPrice(undefined)}
                                                                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-red-500 text-xs font-bold leading-none p-0.5"
                                                            >
                                                                ×
                                                            </button>
                                                        </div>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={() => setSpecialPrice(sellingPrice && sellingPrice > 100 ? sellingPrice - 50 : 0)}
                                                            className="text-xs text-blue-500 hover:text-blue-600 font-medium hover:underline py-1 px-1.5"
                                                        >
                                                            Add
                                                        </button>
                                                    )}
                                                </td>

                                                <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                    <input
                                                        type="number"
                                                        value={stock ?? ''}
                                                        onChange={(e) => setStock(Number(e.target.value))}
                                                        placeholder="0"
                                                        className="w-full px-3 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-medium"
                                                        required
                                                    />
                                                </td>

                                                <td className="p-3 border-r border-gray-200 dark:border-zinc-800 align-middle">
                                                    <div className="relative">
                                                        <input
                                                            type="text"
                                                            value={singleSellerSku || (rawName ? `${rawName.replace(/[^a-zA-Z0-9]/g, '-').substring(0, 15).toUpperCase()}` : '')}
                                                            maxLength={200}
                                                            onChange={(e) => setSingleSellerSku(e.target.value)}
                                                            placeholder="Seller SKU"
                                                            className="w-full pl-3 pr-14 py-1.5 h-9 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 font-mono"
                                                        />
                                                        <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-gray-400 pointer-events-none select-none">
                                                            {(singleSellerSku || rawName || '').length}/200
                                                        </span>
                                                    </div>
                                                </td>

                                                <td className="p-3">
                                                    <input
                                                        type="text"
                                                        value={singleFreeItems}
                                                        onChange={(e) => setSingleFreeItems(e.target.value)}
                                                        placeholder=""
                                                        className="w-full px-2.5 py-1.5 border border-gray-300 dark:border-zinc-700 rounded text-xs bg-white dark:bg-zinc-850 focus:outline-none focus:ring-1 focus:ring-orange-500"
                                                    />
                                                </td>

                                                <td className="p-3 text-center">
                                                    <button
                                                        type="button"
                                                        onClick={() => setSingleAvailable(!singleAvailable)}
                                                        className={`w-11 h-6 inline-flex items-center rounded-full p-1 transition-colors cursor-pointer ${
                                                            singleAvailable ? 'bg-orange-500 justify-end' : 'bg-gray-300 dark:bg-zinc-700 justify-start'
                                                        }`}
                                                        title={singleAvailable ? 'Available' : 'Unavailable'}
                                                    >
                                                        <span className="w-4 h-4 rounded-full bg-white shadow-xs" />
                                                    </button>
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </div>

                    {/* Section 4: Product Description */}
                    <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-6 space-y-6 shadow-xs">
                        <div>
                            <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                Product Description
                            </h3>
                            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                                Add rich product details, formatting, specifications, and highlights.
                            </p>
                        </div>

                        {/* Main Description */}
                        <div className="space-y-1.5">
                            <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">
                                Main Description
                            </label>
                            <div className="border border-gray-300 dark:border-zinc-700 rounded-md overflow-hidden bg-white dark:bg-zinc-900 focus-within:border-orange-500 focus-within:ring-1 focus-within:ring-orange-500 transition-colors shadow-xs">
                                {/* Daraz Toolbar */}
                                <div className="bg-[#f8f9fa] dark:bg-zinc-850 border-b border-gray-200 dark:border-zinc-700 px-3 py-2 flex flex-wrap items-center justify-between gap-2 select-none">
                                    <div className="flex items-center gap-2 text-gray-600 dark:text-zinc-400">
                                        {/* Font size */}
                                        <div className="flex items-center gap-1 text-xs px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-zinc-700 text-gray-700 dark:text-zinc-300 cursor-pointer border border-transparent hover:border-gray-200 dark:hover:border-zinc-600">
                                            <span className="font-medium text-xs">11</span>
                                            <ChevronDown size={12} className="text-gray-400" />
                                        </div>

                                        <div className="h-4 w-[1px] bg-gray-200 dark:bg-zinc-700" />

                                        {/* Alignments */}
                                        <button
                                            type="button"
                                            title="Align Left"
                                            onClick={() => setDescAlign('left')}
                                            className={`p-1.5 rounded transition-colors ${descAlign === 'left' ? 'bg-gray-100 dark:bg-zinc-700 text-gray-900 dark:text-zinc-100' : 'text-gray-500 hover:text-gray-800 dark:text-zinc-400 hover:bg-gray-100 dark:hover:bg-zinc-700'}`}
                                        >
                                            <AlignLeft size={15} />
                                        </button>
                                        <button
                                            type="button"
                                            title="Align Center"
                                            onClick={() => setDescAlign('center')}
                                            className={`p-1.5 rounded transition-colors ${descAlign === 'center' ? 'bg-gray-100 dark:bg-zinc-700 text-gray-900 dark:text-zinc-100' : 'text-gray-500 hover:text-gray-800 dark:text-zinc-400 hover:bg-gray-100 dark:hover:bg-zinc-700'}`}
                                        >
                                            <AlignCenter size={15} />
                                        </button>
                                        <button
                                            type="button"
                                            title="Align Right"
                                            onClick={() => setDescAlign('right')}
                                            className={`p-1.5 rounded transition-colors ${descAlign === 'right' ? 'bg-gray-100 dark:bg-zinc-700 text-gray-900 dark:text-zinc-100' : 'text-gray-500 hover:text-gray-800 dark:text-zinc-400 hover:bg-gray-100 dark:hover:bg-zinc-700'}`}
                                        >
                                            <AlignRight size={15} />
                                        </button>

                                        <div className="h-4 w-[1px] bg-gray-200 dark:bg-zinc-700" />

                                        {/* Lists */}
                                        <button
                                            type="button"
                                            title="Bulleted List"
                                            onClick={() => {
                                                setDescription(prev => prev ? prev + '\n<ul>\n  <li></li>\n</ul>' : '<ul>\n  <li></li>\n</ul>')
                                            }}
                                            className="p-1.5 rounded hover:bg-gray-100 dark:hover:bg-zinc-700 text-gray-500 hover:text-gray-800 dark:text-zinc-400 transition-colors"
                                        >
                                            <List size={15} />
                                        </button>
                                        <button
                                            type="button"
                                            title="Numbered List"
                                            onClick={() => {
                                                setDescription(prev => prev ? prev + '\n<ol>\n  <li></li>\n</ol>' : '<ol>\n  <li></li>\n</ol>')
                                            }}
                                            className="p-1.5 rounded hover:bg-gray-100 dark:hover:bg-zinc-700 text-gray-500 hover:text-gray-800 dark:text-zinc-400 transition-colors"
                                        >
                                            <ListOrdered size={15} />
                                        </button>

                                        <div className="h-4 w-[1px] bg-gray-200 dark:bg-zinc-700" />

                                        {/* Image */}
                                        <button
                                            type="button"
                                            title="Insert Image"
                                            onClick={() => {
                                                const url = prompt('Enter image URL:')
                                                if (url) {
                                                    setDescription(prev => prev + `\n<p><img src="${url}" alt="Product" style="max-width:100%;" /></p>`)
                                                }
                                            }}
                                            className="flex items-center gap-0.5 p-1.5 rounded hover:bg-gray-100 dark:hover:bg-zinc-700 text-gray-500 hover:text-gray-800 dark:text-zinc-400 transition-colors"
                                        >
                                            <ImageIcon size={15} />
                                            <ChevronDown size={11} className="text-gray-400" />
                                        </button>
                                    </div>

                                    {/* Right side tools */}
                                    <div className="flex items-center gap-2">
                                        <button
                                            type="button"
                                            onClick={() => setIsAdvancedMode(!isAdvancedMode)}
                                            className={`border text-xs px-2.5 py-1 rounded flex items-center gap-1.5 font-medium transition-colors ${
                                                isAdvancedMode
                                                    ? 'bg-orange-500 text-white border-orange-500 shadow-sm'
                                                    : 'border-orange-500 text-orange-600 dark:text-orange-400 hover:bg-orange-50 dark:hover:bg-orange-950/20'
                                            }`}
                                        >
                                            <Maximize2 size={12} />
                                            <span>Advanced Mode</span>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setPreviewDesc(!previewDesc)}
                                            className={`border text-xs px-3 py-1 rounded font-medium transition-colors ${
                                                previewDesc
                                                    ? 'bg-gray-900 text-white dark:bg-zinc-100 dark:text-zinc-900 border-transparent shadow-sm'
                                                    : 'border-gray-300 dark:border-zinc-600 text-gray-700 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-700'
                                            }`}
                                        >
                                            {previewDesc ? 'Editor' : 'Preview'}
                                        </button>
                                    </div>
                                </div>

                                {/* Textarea or Preview */}
                                {(() => {
                                    const activeStoreId = activeTitleStoreId || selectedStores[0]
                                    const activeDesc = (activeStoreId && descriptionsPerStore[activeStoreId] !== undefined)
                                        ? descriptionsPerStore[activeStoreId]
                                        : description
                                    const updateActiveDesc = (val: string) => {
                                        if (activeStoreId) {
                                            setDescriptionsPerStore(prev => ({ ...prev, [activeStoreId]: val }))
                                            if (activeStoreId === selectedStores[0]) setDescription(val)
                                        } else {
                                            setDescription(val)
                                        }
                                    }
                                    return previewDesc ? (
                                        <div
                                            className={`p-4 prose dark:prose-invert max-w-none text-xs bg-gray-50/50 dark:bg-zinc-900/30 overflow-y-auto ${
                                                isAdvancedMode ? 'min-h-[400px]' : 'min-h-[220px]'
                                            }`}
                                            dangerouslySetInnerHTML={{
                                                __html: activeDesc || '<p class="text-gray-400 dark:text-zinc-500 italic">No description content to preview</p>'
                                            }}
                                        />
                                    ) : (
                                        <textarea
                                            value={activeDesc}
                                            onChange={(e) => updateActiveDesc(e.target.value)}
                                            placeholder="Please input"
                                            style={{ textAlign: descAlign }}
                                            className={`w-full p-3.5 text-xs text-gray-800 dark:text-zinc-100 bg-white dark:bg-zinc-900 placeholder:text-gray-400 dark:placeholder:text-zinc-600 focus:outline-none resize-y leading-relaxed font-sans ${
                                                isAdvancedMode ? 'min-h-[400px]' : 'min-h-[220px]'
                                            }`}
                                            required
                                        />
                                    )
                                })()}
                            </div>
                        </div>

                        {/* Highlights */}
                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                    <span className="text-red-500 font-bold">*</span> Highlights
                                </label>
                                {selectedStores.length > 1 && (
                                    <div className="flex items-center gap-1 flex-wrap">
                                        {selectedStores.map(storeId => {
                                            const storeName = stores.find(s => s.id === storeId)?.seller_account || storeId
                                            const isActive = (activeTitleStoreId || selectedStores[0]) === storeId
                                            return (
                                                <button
                                                    key={storeId}
                                                    type="button"
                                                    onClick={() => setActiveTitleStoreId(storeId)}
                                                    className={`px-2 py-0.5 rounded text-[10px] font-semibold transition-colors cursor-pointer ${
                                                        isActive
                                                            ? 'bg-orange-500 text-white'
                                                            : 'bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-400 hover:bg-gray-200 dark:hover:bg-zinc-700'
                                                    }`}
                                                >
                                                    {storeName}
                                                </button>
                                            )
                                        })}
                                    </div>
                                )}
                            </div>
                            <div className="border border-gray-300 dark:border-zinc-700 rounded-md overflow-hidden bg-white dark:bg-zinc-900 focus-within:border-orange-500 focus-within:ring-1 focus-within:ring-orange-500 transition-colors shadow-xs">
                                {(() => {
                                    const activeStoreId = activeTitleStoreId || selectedStores[0]
                                    const activeHighlights = (activeStoreId && Array.isArray(highlightsPerStore[activeStoreId]))
                                        ? highlightsPerStore[activeStoreId]
                                        : highlights
                                    const updateActiveHighlights = (lines: string[]) => {
                                        if (activeStoreId) {
                                            setHighlightsPerStore(prev => ({ ...prev, [activeStoreId]: lines }))
                                            if (activeStoreId === selectedStores[0]) setHighlights(lines)
                                        } else {
                                            setHighlights(lines)
                                        }
                                    }
                                    return (
                                        <>
                                            {/* Daraz Toolbar */}
                                            <div className="bg-[#f8f9fa] dark:bg-zinc-850 border-b border-gray-200 dark:border-zinc-700 px-3 py-2 flex items-center justify-between select-none">
                                                <button
                                                    type="button"
                                                    title="Bulleted List"
                                                    className="p-1.5 rounded bg-white dark:bg-zinc-700 text-gray-800 dark:text-zinc-200 border border-gray-200 dark:border-zinc-600 cursor-default"
                                                >
                                                    <List size={14} />
                                                </button>
                                                <span className="text-[11px] text-gray-400">
                                                    {activeHighlights.filter(h => h.trim()).length} point{activeHighlights.filter(h => h.trim()).length === 1 ? '' : 's'} (1 per line)
                                                </span>
                                            </div>

                                            {/* Highlights Textarea */}
                                            <textarea
                                                value={activeHighlights.join('\n')}
                                                onChange={(e) => {
                                                    updateActiveHighlights(e.target.value.split('\n'))
                                                }}
                                                placeholder="Please input bullet points..."
                                                rows={6}
                                                className="w-full p-3.5 min-h-[140px] text-xs text-gray-800 dark:text-zinc-100 bg-white dark:bg-zinc-900 placeholder:text-gray-400 dark:placeholder:text-zinc-600 focus:outline-none resize-y leading-relaxed font-sans"
                                            />
                                        </>
                                    )
                                })()}
                            </div>
                        </div>
                    </div>

                    {/* Section 5: Shipping & Package */}
                    <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-6 space-y-6 shadow-xs">
                        <div>
                            <h3 className="text-base font-bold text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                                Shipping &amp; Package
                            </h3>
                            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                                Enter package weight, dimensions, and dangerous goods classification.
                            </p>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                            {[
                                { label: 'Weight (kg)', val: weight, set: setWeight, step: '0.01' },
                                { label: 'Length (cm)', val: length, set: setLength, step: '1' },
                                { label: 'Width (cm)', val: width, set: setWidth, step: '1' },
                                { label: 'Height (cm)', val: height, set: setHeight, step: '1' },
                            ].map(({ label, val, set, step }) => (
                                <div key={label} className="space-y-1.5">
                                    <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                        {label} <span className="text-red-500 font-bold">*</span>
                                    </label>
                                    <input
                                        type="number"
                                        step={step}
                                        value={val}
                                        onChange={(e) => set(Number(e.target.value))}
                                        className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-medium"
                                        required
                                    />
                                </div>
                            ))}
                        </div>

                        <div className="bg-[#f8f9fa] dark:bg-zinc-850/50 border border-gray-200/90 dark:border-zinc-800 rounded-lg p-4 space-y-2">
                            <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 block">Dangerous Goods</label>
                            <div className="flex flex-wrap gap-5">
                                {['None', 'Battery', 'Flammable', 'Liquid'].map(opt => (
                                    <label key={opt} className="flex items-center gap-2 text-xs text-gray-700 dark:text-zinc-300 cursor-pointer select-none">
                                        <input
                                            type="radio"
                                            name="danger"
                                            value={opt}
                                            checked={dangerousGoods === opt}
                                            onChange={() => setDangerousGoods(opt)}
                                            className="w-3.5 h-3.5 text-orange-500 border-gray-300 focus:ring-orange-500 cursor-pointer"
                                        />
                                        <span>{opt}</span>
                                    </label>
                                ))}
                            </div>
                        </div>
                    </div>

                    {/* Floating Sticky Footer Bar (Matching Daraz Seller Center) */}
                    <div className="sticky bottom-0 z-30 -mx-4 px-6 py-3.5 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-sm border-t border-gray-200 dark:border-zinc-800 shadow-[0_-4px_20px_rgba(0,0,0,0.08)] flex items-center justify-between gap-3 mt-6">
                        <button
                            type="button"
                            onClick={handleBackToList}
                            className="px-4 py-2 border border-gray-300 dark:border-zinc-700 rounded text-xs sm:text-sm hover:bg-gray-50 dark:hover:bg-zinc-800 text-gray-700 dark:text-gray-300 transition-all font-medium"
                        >
                            ← Back to List
                        </button>

                        <div className="flex items-center gap-3">
                            {/* Save as Draft Button */}
                            <button
                                type="button"
                                onClick={handleSaveAsDraft}
                                disabled={savingDraft}
                                className={`px-6 py-2 rounded font-semibold text-xs sm:text-sm transition-all flex items-center gap-1.5 border active:scale-95 disabled:opacity-50 ${
                                    draftSavedSuccess
                                        ? 'border-green-500 bg-green-50 text-green-700 dark:bg-green-950/20 dark:text-green-400'
                                        : 'border-orange-500 text-orange-600 dark:text-orange-400 hover:bg-orange-50 dark:hover:bg-orange-950/20'
                                }`}
                            >
                                {savingDraft ? (
                                    <><Loader2 className="animate-spin" size={15} /> Saving...</>
                                ) : draftSavedSuccess ? (
                                    <><CheckCircle2 size={15} className="text-green-600" /> Draft Saved Successfully</>
                                ) : (
                                    'Save Draft'
                                )}
                            </button>

                            {/* Submit Button */}
                            <button
                                type="submit"
                                disabled={submitting}
                                className="px-7 py-2 bg-orange-500 hover:bg-orange-600 active:scale-95 text-white rounded font-semibold text-xs sm:text-sm shadow-xs flex items-center gap-2 disabled:opacity-50 transition-all"
                            >
                                {submitting ? (
                                    <><Loader2 className="animate-spin" size={15} /> Submitting...</>
                                ) : (
                                    <><Send size={15} /> Submit ({selectedStores.length} store{selectedStores.length !== 1 ? 's' : ''})</>
                                )}
                            </button>
                        </div>
                    </div>
            </form>

            {/* ── AI Product Image Studio Modal (Edit / Add Mode) ───────── */}
            <DarazAiStudioModal
                isOpen={isAiStudioOpen}
                onClose={() => setIsAiStudioOpen(false)}
                rawImages={aiStudioDraft?.images || images || []}
                productName={aiStudioDraft?.title || aiStudioDraft?.raw_name || rawName || 'Product'}
                categoryPath={aiStudioDraft?.category_path || categoryPath || ''}
                price={aiStudioDraft?.price || sellingPrice || ''}
                onApplyImages={handleApplyStudioImages}
            />

            {/* ── Large Image Lightbox Preview Modal ───────── */}
            {previewLargeImage && (
                <div 
                    className="fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex flex-col items-center justify-center p-3 sm:p-6 animate-in fade-in duration-200"
                    onClick={() => setPreviewLargeImage(null)}
                >
                    {/* Top Floating Controls Bar */}
                    <div 
                        className="w-full max-w-4xl flex items-center justify-between text-white pb-3 px-2 sm:px-0"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center gap-2.5">
                            <span className="text-xs sm:text-sm font-semibold tracking-wide bg-white/10 px-3 py-1 rounded-full border border-white/15">
                                Image {previewLargeImage.index + 1}
                            </span>
                            {previewLargeImage.index === 0 && (
                                <span className="text-[11px] sm:text-xs bg-gradient-to-r from-orange-600 to-amber-600 text-white font-medium px-2.5 py-0.5 rounded-full shadow-xs">
                                    Primary Listing Cover
                                </span>
                            )}
                        </div>

                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                onClick={() => {
                                    if (previewLargeImage.bulkRowIndex !== undefined) {
                                        const bIdx = previewLargeImage.bulkRowIndex
                                        const imgIdx = previewLargeImage.index
                                        const next = [...bulkRows]
                                        next[bIdx].images = next[bIdx].images.filter((_, i) => i !== imgIdx)
                                        setBulkRows(next)
                                    } else {
                                        removeImage(previewLargeImage.index)
                                    }
                                    setPreviewLargeImage(null)
                                }}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 active:scale-95 rounded-lg transition-all shadow-md cursor-pointer"
                                title="Delete this photo"
                            >
                                <Trash2 size={14} />
                                <span>Delete Photo</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => setPreviewLargeImage(null)}
                                className="w-8 h-8 rounded-full bg-white/15 hover:bg-white/25 active:scale-95 text-white flex items-center justify-center transition-all cursor-pointer"
                                title="Close preview (Esc)"
                            >
                                <X size={18} />
                            </button>
                        </div>
                    </div>

                    {/* Large Image Frame */}
                    <div 
                        className="relative max-w-4xl max-h-[80vh] flex items-center justify-center rounded-2xl overflow-hidden border border-white/15 shadow-2xl bg-black/60"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <img 
                            src={previewLargeImage.url} 
                            alt="Product Preview Large" 
                            className="max-h-[76vh] max-w-full object-contain select-none"
                        />
                    </div>
                </div>
            )}

            <datalist id="variant-color-options">
                {COMMON_COLORS.map(color => (
                    <option key={color} value={color} />
                ))}
            </datalist>

            {/* ── New Listing Settings Modal (Price Set) ───────────────── */}
            {renderPriceSettingsModal()}
        </div>
    )
}
