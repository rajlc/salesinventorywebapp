'use client'

import { useState, useEffect, useMemo } from 'react'
import { RefreshCw, Trash2, X, AlertTriangle } from 'lucide-react'

interface Attribute {
    name: string
    label: string
    input_type: string
    is_mandatory: string | number
    options?: Array<{ name: string }>
    advanced?: {
        is_key_prop?: number
    }
}

interface DynamicAttributesFormProps {
    categoryId: number
    values: Record<string, any>
    onChange: (key: string, value: string, aliasKeysToRemove?: string[]) => void
    onDelete?: (keys: string[]) => void
    onLoadSaleProps: (saleProps: Attribute[]) => void
    onLoadAttributesSchema?: (schema: Attribute[]) => void
}

// Internal metadata stored in draft.attributes JSONB — never treated as user-facing product specifications
const INTERNAL_ATTRIBUTE_KEYS = new Set([
    'product_link',
    'draft_type',
    'campaign_price',
    'mega_campaign_price',
    'mrp_price',
    'qc_passed',
    'qc_passed_at',
    'flagged',
    'flag_reason',
    'flag_reason_code',
    'flagged_at',
    'stock',
    '_images_meta',
    '_deleted_image_ids',
    '_connector_idempotency',
    '_activity_log',
    'skus',
    'sku_rows',
    'variant_images',
    'add_variant_images',
    'has_variants',
    'variant1_name',
    'variant2_name',
    'variant1_values',
    'variant2_values',
    'color_family',
    'size',
    'created_by',
    'descriptions_per_store',
    'highlights_per_store',
    'auto_ai_generated_at',
    'auto_ai_provider',
    'manual_pushed_mappings',
    'manual_pushed_at',
    'source_product_id',
])

const normalizeKey = (k: string) => k.trim().toLowerCase().replace(/[\s\-]+/g, '_')

/**
 * Resolves a saved attribute value case-insensitively by matching either `attr.name` or `attr.label`
 * (fixes issues where saved `"Model"` or `"model_number"` didn't reload into Daraz's `"model"` input).
 */
function resolveAttributeValue(values: Record<string, any>, attr: Attribute): { value: string; matchedKeys: string[] } {
    if (!values || typeof values !== 'object') return { value: '', matchedKeys: [] }

    const targetNorms = new Set<string>([
        normalizeKey(attr.name),
        ...(attr.label ? [normalizeKey(attr.label)] : []),
    ])
    // Also alias model_number -> model
    if (targetNorms.has('model')) {
        targetNorms.add('model_number')
    }

    const matchedKeys: string[] = []
    let resolved = ''

    // Exact match wins first
    if (values[attr.name] !== undefined && values[attr.name] !== null && typeof values[attr.name] !== 'object') {
        resolved = String(values[attr.name])
        matchedKeys.push(attr.name)
    }

    for (const [k, v] of Object.entries(values)) {
        if (k === attr.name) continue
        if (INTERNAL_ATTRIBUTE_KEYS.has(k)) continue
        if (v === undefined || v === null || typeof v === 'object') continue
        if (targetNorms.has(normalizeKey(k))) {
            matchedKeys.push(k)
            if (!resolved && String(v).trim() !== '') {
                resolved = String(v)
            }
        }
    }

    return { value: resolved, matchedKeys }
}

export default function DynamicAttributesForm({
    categoryId,
    values,
    onChange,
    onDelete,
    onLoadSaleProps,
    onLoadAttributesSchema
}: DynamicAttributesFormProps) {
    const [attributes, setAttributes] = useState<Attribute[]>([])
    const [loading, setLoading] = useState(false)
    const [showAll, setShowAll] = useState(false)

    useEffect(() => {
        if (!categoryId) return

        const fetchAttributes = async () => {
            setLoading(true)
            try {
                const res = await fetch(`/api/daraz/categories/attributes?category_id=${categoryId}`)
                const json = await res.json()
                if (json.success) {
                    const allAttrs: Attribute[] = json.data || []
                    setAttributes(allAttrs)
                    onLoadSaleProps(json.saleProps || [])
                    if (onLoadAttributesSchema) {
                        onLoadAttributesSchema(allAttrs)
                    }
                }
            } catch (err) {
                console.error('Failed to load attributes:', err)
            } finally {
                setLoading(false)
            }
        }
        fetchAttributes()
    }, [categoryId])

    // Collect all keys matched by the current Daraz category schema
    const { sortedAttributes, extraEntries } = useMemo(() => {
        const schemaClaimedKeys = new Set<string>()
        const populatedAttrNames = new Set<string>()

        for (const attr of attributes) {
            const { value, matchedKeys } = resolveAttributeValue(values, attr)
            matchedKeys.forEach(k => schemaClaimedKeys.add(k))
            schemaClaimedKeys.add(attr.name)
            if (value.trim() !== '') {
                populatedAttrNames.add(attr.name)
            }
        }

        // Sort: mandatory first -> key props -> already populated (so saved Model / specs are never hidden!)
        const sorted = [...attributes].sort((a, b) => {
            const aMandatory = a.is_mandatory === '1' || a.is_mandatory === 1 ? 1 : 0
            const bMandatory = b.is_mandatory === '1' || b.is_mandatory === 1 ? 1 : 0
            if (aMandatory !== bMandatory) return bMandatory - aMandatory

            const aKey = a.advanced?.is_key_prop === 1 ? 1 : 0
            const bKey = b.advanced?.is_key_prop === 1 ? 1 : 0
            if (aKey !== bKey) return bKey - aKey

            const aPop = populatedAttrNames.has(a.name) ? 1 : 0
            const bPop = populatedAttrNames.has(b.name) ? 1 : 0
            return bPop - aPop
        })

        // Find any extra/legacy/AI-invented spec keys stored in draft.attributes that aren't in this category's schema
        const extras: Array<[string, string]> = []
        if (values && typeof values === 'object') {
            for (const [k, v] of Object.entries(values)) {
                if (k.startsWith('_') || INTERNAL_ATTRIBUTE_KEYS.has(k)) continue
                if (schemaClaimedKeys.has(k)) continue
                if (v === undefined || v === null || typeof v === 'object') continue
                const strVal = String(v).trim()
                if (!strVal) continue
                extras.push([k, strVal])
            }
        }

        return { sortedAttributes: sorted, extraEntries: extras }
    }, [attributes, values])

    if (loading) {
        return (
            <div className="p-8 text-center text-gray-500 flex items-center justify-center gap-2">
                <RefreshCw className="animate-spin text-orange-500" size={16} />
                Loading dynamic specifications for this category...
            </div>
        )
    }

    // Ensure all mandatory, key, and populated fields are visible by default (min 6)
    const defaultVisibleCount = Math.max(
        6,
        sortedAttributes.filter(a => {
            const isMand = a.is_mandatory === '1' || a.is_mandatory === 1
            const isKey = a.advanced?.is_key_prop === 1
            const hasVal = resolveAttributeValue(values, a).value.trim() !== ''
            return isMand || isKey || hasVal
        }).length
    )
    const visibleAttributes = showAll ? sortedAttributes : sortedAttributes.slice(0, defaultVisibleCount)

    const handleDeleteKey = (keys: string[]) => {
        if (keys.length === 0) return
        if (onDelete) {
            onDelete(keys)
        } else {
            // Fallback: clear via onChange
            keys.forEach(k => onChange(k, ''))
        }
    }

    return (
        <div className="space-y-4">
            {sortedAttributes.length === 0 ? (
                <p className="text-sm text-gray-400 italic">No specifications required for this category.</p>
            ) : (
                <>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {visibleAttributes.map((attr) => {
                            const isMandatory = attr.is_mandatory === '1' || attr.is_mandatory === 1
                            const isKey = attr.advanced?.is_key_prop === 1
                            const { value, matchedKeys } = resolveAttributeValue(values, attr)
                            const aliasKeys = matchedKeys.filter(k => k !== attr.name)

                            return (
                                <div key={attr.name} className="space-y-1.5">
                                    <div className="flex items-center justify-between gap-1">
                                        <label className="text-xs font-medium text-gray-700 dark:text-zinc-300 flex items-center gap-1">
                                            {isMandatory && <span className="text-red-500 font-bold">*</span>}
                                            <span>{attr.label || attr.name}</span>
                                            {isKey && (
                                                <span className="text-[9px] bg-orange-100 text-orange-700 dark:bg-orange-950/40 dark:text-orange-400 px-1.5 py-0.5 rounded font-bold uppercase tracking-wider">
                                                    KEY
                                                </span>
                                            )}
                                        </label>
                                        {value && !isMandatory && (
                                            <button
                                                type="button"
                                                onClick={() => handleDeleteKey(Array.from(new Set([attr.name, ...aliasKeys])))}
                                                className="p-0.5 text-gray-400 hover:text-rose-600 dark:hover:text-rose-400 rounded transition-colors cursor-pointer"
                                                title={`Clear ${attr.label || attr.name}`}
                                            >
                                                <X size={12} />
                                            </button>
                                        )}
                                    </div>

                                    {/* Dropdown Select Attributes */}
                                    {attr.input_type === 'singleSelect' && attr.options ? (
                                        <div className="relative">
                                            <select
                                                value={value}
                                                onChange={(e) => onChange(attr.name, e.target.value, aliasKeys)}
                                                className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors cursor-pointer"
                                            >
                                                <option value="">Please Select</option>
                                                {value && !attr.options.some(o => o.name === value) && (
                                                    <option value={value}>{value}</option>
                                                )}
                                                {attr.options.map(opt => (
                                                    <option key={opt.name} value={opt.name}>{opt.name}</option>
                                                ))}
                                            </select>
                                        </div>
                                    ) : (
                                        /* Free Text Input Attributes */
                                        <input
                                            type="text"
                                            placeholder="Please Input or select option"
                                            value={value}
                                            onChange={(e) => onChange(attr.name, e.target.value, aliasKeys)}
                                            className="w-full h-9 px-3 border border-gray-300 dark:border-zinc-700 rounded-md text-xs text-gray-800 dark:text-zinc-100 placeholder:text-gray-400 bg-white dark:bg-zinc-850 focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition-colors font-normal"
                                        />
                                    )}
                                </div>
                            )
                        })}
                    </div>

                    {/* Toggle visibility */}
                    {sortedAttributes.length > defaultVisibleCount && (
                        <div className="text-center pt-2">
                            <button
                                type="button"
                                onClick={() => setShowAll(!showAll)}
                                className="text-xs font-semibold text-orange-600 hover:text-orange-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
                            >
                                {showAll ? 'Show Less ∧' : `Show More (${sortedAttributes.length - defaultVisibleCount} fields) ∨`}
                            </button>
                        </div>
                    )}
                </>
            )}

            {/* Extra / Legacy / Unmatched Saved Attributes (Editable & Deletable) */}
            {extraEntries.length > 0 && (
                <div className="mt-4 pt-4 border-t border-amber-200/80 dark:border-amber-900/50">
                    <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 p-3.5 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 text-xs font-bold text-amber-800 dark:text-amber-300">
                                <AlertTriangle size={13} className="shrink-0 text-amber-600 dark:text-amber-400" />
                                <span>Extra / Unmatched Saved Attributes ({extraEntries.length})</span>
                            </div>
                            {extraEntries.length > 1 && (
                                <button
                                    type="button"
                                    onClick={() => handleDeleteKey(extraEntries.map(([k]) => k))}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/60 border border-rose-200 dark:border-rose-800/60 transition-colors cursor-pointer"
                                    title="Delete all extra attributes that are not part of this category's Daraz schema"
                                >
                                    <Trash2 size={11} />
                                    Delete All Extra
                                </button>
                            )}
                        </div>
                        <p className="text-[11px] text-amber-700/90 dark:text-amber-300/80">
                            These saved attributes are not part of the selected category&apos;s Daraz schema (often left over from AI generation or an earlier category). Edit or delete any unverified specs below.
                        </p>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {extraEntries.map(([key, val]) => (
                                <div key={key} className="space-y-1">
                                    <label className="text-[11px] font-semibold text-gray-700 dark:text-zinc-300 capitalize block">
                                        {key.replace(/_/g, ' ')}
                                    </label>
                                    <div className="flex items-center gap-1.5">
                                        <input
                                            type="text"
                                            value={val}
                                            onChange={(e) => onChange(key, e.target.value)}
                                            className="flex-1 h-8 px-2.5 border border-amber-300/80 dark:border-amber-800/70 rounded-md text-xs text-gray-800 dark:text-zinc-100 bg-white dark:bg-zinc-900 focus:outline-none focus:border-orange-500"
                                        />
                                        <button
                                            type="button"
                                            onClick={() => handleDeleteKey([key])}
                                            className="h-8 w-8 shrink-0 flex items-center justify-center rounded-md border border-rose-200 dark:border-rose-800/60 bg-white dark:bg-zinc-900 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                                            title={`Delete "${key.replace(/_/g, ' ')}" attribute`}
                                        >
                                            <Trash2 size={13} />
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
