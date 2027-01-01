import { createAdminClient } from '@/lib/supabase/server'
import axios from 'axios'
import { getValidAccessToken, buildSignedParams, API_URL } from '@/lib/daraz/client'
import { fetchAndOptimizeImage } from '@/lib/claude/image-helper'
import { resolveBestCategory } from '@/lib/daraz/category-service'

export interface CategoryAttributeSchema {
    name: string
    label?: string
    input_type?: string
    is_mandatory?: string | number | boolean
    options?: Array<{ name: string }>
}

export interface GenerateDarazListingInput {
    productName?: string | null
    price?: number | string | null
    imageUrl?: string | null
    /** Optional full list of product / packaging raw images (up to 8) so Vision AI can read specs across every photo. */
    imageUrls?: string[] | null
    storeNames?: string[]
    categoryPath?: string | null
    attributesSchema?: CategoryAttributeSchema[]
    model?: string | null
    /** Skip Daraz category suggestion + mandatory attribute filling (used when only rewriting text). */
    skipCategoryResolution?: boolean
    /** Optional extra instructions/reference context (e.g. source listing details when cross-listing). */
    extraContext?: string | null
}

export interface GenerateDarazListingResult {
    success: true
    titles: Record<string, string>
    descriptions?: Record<string, string>
    highlights_per_store?: Record<string, string[]>
    description: string
    highlights: string[]
    attributes: Record<string, unknown>
    category_id?: number | null
    category_suggestion?: string
    usedProvider: 'gemini' | 'openai'
    usedKeyIndex?: number
}

export class AiGenerationError extends Error {
    statusCode: number
    isRateLimited: boolean

    constructor(message: string, statusCode = 500, isRateLimited = false) {
        super(message)
        this.name = 'AiGenerationError'
        this.statusCode = statusCode
        this.isRateLimited = isRateLimited
    }
}

async function getDarazCategorySuggestion(productName: string, accessToken: string) {
    try {
        const params = buildSignedParams('/product/category/suggestion/get', accessToken, {
            product_name: productName
        })
        const res = await axios.get(`${API_URL}/product/category/suggestion/get`, { params })
        const suggestions = res.data?.data?.categorySuggestions || []
        if (suggestions.length > 0) {
            return {
                categoryId: Number(suggestions[0].categoryId),
                categoryPath: suggestions[0].categoryPath
            }
        }
    } catch (err: unknown) {
        console.error('[DarazCategorySuggestionHelper] Error:', err instanceof Error ? err.message : err)
    }
    return null
}

async function getMandatoryAttributes(categoryId: number, accessToken: string): Promise<CategoryAttributeSchema[]> {
    try {
        const params = buildSignedParams('/category/attributes/get', accessToken, {
            primary_category_id: categoryId,
            language_code: 'en_US'
        })
        const res = await axios.get(`${API_URL}/category/attributes/get`, { params })
        if (res.data?.code === '0' || res.data?.code === 0) {
            const allAttributes: CategoryAttributeSchema[] = res.data?.data || []
            const EXCLUDED_SYSTEM_KEYS = new Set([
                'name', 'title', 'short_description', 'description',
                'price', 'special_price', 'quantity', 'sellersku', 'seller_sku',
                'package_weight', 'package_length', 'package_width', 'package_height',
                'package_content', 'images', 'video', 'primary_category', 'warranty_type', 'brand'
            ])
            return allAttributes.filter((a) => {
                const isMandatory = a.is_mandatory === '1' || a.is_mandatory === 1
                const isSystem = EXCLUDED_SYSTEM_KEYS.has(a.name.toLowerCase())
                return isMandatory && !isSystem
            })
        }
    } catch (err: unknown) {
        console.error('[DarazMandatoryAttributes] Error:', err instanceof Error ? err.message : err)
    }
    return []
}

async function fillMandatoryAttributes(
    productName: string,
    description: string,
    highlights: string[],
    mandatoryAttrs: CategoryAttributeSchema[],
    apiKeys: string[],
    model: string,
    isGemini: boolean
): Promise<Record<string, unknown>> {
    if (mandatoryAttrs.length === 0 || apiKeys.length === 0) return {}

    const schemaStr = JSON.stringify(
        mandatoryAttrs.map((a) => ({
            name: a.name,
            label: a.label,
            input_type: a.input_type,
            options: a.options?.slice(0, 20).map((o) => o.name)
        })),
        null,
        2
    )

    const highlightsSummary = (highlights || []).slice(0, 12).join('\n')

    const prompt = `You are a product attribute extraction expert for Daraz Nepal.
Given the product name, highlights (including specifications read from product/box photos), and description, select or fill the correct value for each of the following required attributes.

PRODUCT: ${productName}
HIGHLIGHTS & EXTRACTED SPECS:
${highlightsSummary || 'None'}
DESCRIPTION SUMMARY: ${description.replace(/<[^>]*>/g, '').slice(0, 600)}

REQUIRED ATTRIBUTES SCHEMA:
${schemaStr}

INSTRUCTIONS:
1. For singleSelect attributes, ONLY choose an option from the provided options array if it is clearly supported by the product name/highlights/description. If completely unknown, OMIT the key.
2. For text attributes, ONLY fill values explicitly present in the product name/highlights/description. NEVER invent or guess wattage, power, voltage, capacity (L/ml), material, battery mAh, dimensions, weight, or model numbers.
3. Return ONLY a valid JSON object mapping the attribute "name" to its verified value (omit uncertain keys):
{
  "attribute_name_1": "verified_value"
}`

    try {
        if (isGemini) {
            const attrModels = Array.from(new Set([
                'gemini-3.5-flash-lite',
                'gemini-2.5-flash-lite',
                model.startsWith('gemini') ? model : 'gemini-3.5-flash',
            ]))

            for (const candModel of attrModels) {
                const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${candModel}:generateContent`
                for (const apiKey of apiKeys) {
                    try {
                        const res = await fetch(geminiUrl, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'x-goog-api-key': apiKey
                            },
                            body: JSON.stringify({
                                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                                generationConfig: {
                                    temperature: 0.1,
                                    responseMimeType: 'application/json'
                                }
                            })
                        })
                        if (res.ok) {
                            const result = await res.json()
                            const rawContent = result.candidates?.[0]?.content?.parts?.[0]?.text || '{}'
                            return JSON.parse(rawContent)
                        }
                    } catch {
                        // try next key/model
                    }
                }
            }
        } else {
            const response = await fetch('https://api.openai.com/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKeys[0]}`,
                },
                body: JSON.stringify({
                    model,
                    messages: [
                        { role: 'system', content: 'You always return valid JSON only.' },
                        { role: 'user', content: prompt }
                    ],
                    temperature: 0.2,
                    response_format: { type: 'json_object' }
                })
            })

            if (response.ok) {
                const result = await response.json()
                const rawContent = result.choices?.[0]?.message?.content || '{}'
                return JSON.parse(rawContent)
            }
        }
    } catch (err: unknown) {
        console.error('[FillMandatoryAttributes] Error:', err instanceof Error ? err.message : err)
    }
    return {}
}

const DEFAULT_PROMPT_TEMPLATE = `You are an expert e-commerce product listing optimizer for Daraz Nepal.

Given the following product details and image (if provided), generate a complete product listing in a SINGLE JSON response:

PRODUCT: {productName}
PRICE: NPR {price}
STORE ACCOUNTS: {storeNames}
CATEGORY PATH: {categoryPath}
CATEGORY ATTRIBUTES SCHEMA: {attributesSchema}
IMAGE AVAILABLE: {hasImage}
IMAGE URL: {imageUrl}

CRITICAL FOR IMAGE-ONLY OR MINIMAL INPUT:
If the product name is generic (such as "[Image Only]", "New Product", "Product from uploaded image", or similar), carefully analyze the attached product image. Determine what the product is (item type, design, materials, color, branding if any, key features), and generate a real, high-converting product title, description, bullet points, and category suggestion directly reflecting the image!

INSTRUCTIONS:
1. TITLES: Generate one unique SEO-optimized title for EACH store account name listed in "STORE ACCOUNTS". Each title must be different — use different keyword arrangements, keyword-rich descriptors, and angles. Max 255 characters each. Use the "|" character to separate title segments/keywords. Key format: exact store account name as the JSON key.
2. CATEGORY: Suggest the best matching Daraz category path from common Daraz Nepal categories (e.g. "Men's Shoes & Clothing > Men's Bags > Wallets & Accessories > Wallets").
3. DESCRIPTION: Generate a beautiful, rich product description using clean HTML tags.
   Structure:
   - Start with "<p><strong>Perfect for:</strong></p>"
   - Follow with an HTML unordered list "<ul>" containing exactly 3 bullet points "<li>" describing the ideal buyer or use case.
   - Below the list, if a product image is available, add the image using: "<p><img src=\\"{imageUrl}\\" alt=\\"{productName}\\" /></p>". (Use the primary image from the added images represented by {imageUrl}).
   - Underneath the image, write approximately 200 words of a compelling, beautifully-written product description using paragraphs "<p>" and lists "<ul><li>" where appropriate to highlight details.
4. HIGHLIGHTS: Write exactly 8 to 10 specific bullet points as complete sentences. Each point MUST start with the bullet symbol '• ' (e.g. "• Premium durable material designed for everyday resilience."). Cover: product material/quality, key design features, dimensions/weight if relevant, use cases, compatibility, care instructions, and value proposition. Make each point unique and informative.
5. ATTRIBUTES: Fill ONLY verified attributes from CATEGORY ATTRIBUTES SCHEMA. Rules: (a) "brand" attribute MUST always be "No Brand", (b) NEVER invent, guess, or fabricate technical specs (wattage, power, voltage, capacity, liters/ml, material, dimensions, weight, battery mAh, warranty, or model numbers) unless explicitly stated in the product name or visibly readable on the product/box photo, (c) if a non-mandatory spec is not explicitly known, OMIT it completely — do not add extra custom keys outside CATEGORY ATTRIBUTES SCHEMA.

CRITICAL RULES:
- Absolutely DO NOT use direct promotional phrases or sales pitches in the titles, description, or highlights.
- Forbidden words/phrases to NEVER use: "buy now", "buy", "online shopping", "cash on delivery", "daraz", "order now", "free shipping", "cod", "delivery charge".
- Do not pressure or force the buyer to purchase; focus purely on the product features, quality, and organic content.

Return ONLY a valid JSON object — no markdown, no extra text, no code fences:
{
  "titles": { "StoreName1": "Unique SEO title | Key Features | Store 1", "StoreName2": "Different SEO title | Key Features | Store 2" },
  "category_suggestion": "Parent Category > Sub Category > Leaf Category",
  "description": "<p><strong>Perfect for:</strong></p><ul><li>Use Case 1</li><li>Use Case 2</li><li>Use Case 3</li></ul><p><img src=\\"{imageUrl}\\" alt=\\"Product\\" /></p><p>Beautifully written description here...</p>",
  "highlights": ["• Highlight sentence 1.", "• Highlight sentence 2.", "..."],
  "attributes": { "brand": "No Brand", "other_attr": "value" }
}`

export function resolveGeminiApiKeys(aiSettings: Record<string, unknown>): string[] {
    const rawList: string[] = []
    if (Array.isArray(aiSettings.geminiApiKeys)) {
        for (const k of aiSettings.geminiApiKeys) {
            if (typeof k === 'string' && k.trim()) rawList.push(k.trim())
        }
    }
    if (typeof aiSettings.geminiApiKey === 'string' && aiSettings.geminiApiKey.trim()) {
        rawList.push(aiSettings.geminiApiKey.trim())
    }
    if (typeof process.env.GEMINI_API_KEY === 'string' && process.env.GEMINI_API_KEY.trim()) {
        rawList.push(process.env.GEMINI_API_KEY.trim())
    }
    return Array.from(new Set(rawList))
}

const DEFAULT_FORBIDDEN_WORDS = [
    'buy now',
    'online shopping',
    'cash on delivery',
    'order now',
    'free shipping',
    'delivery charge',
    'daraz',
    'cod',
    'buy',
]

/**
 * Extracts quoted forbidden words/phrases from the user's saved AI Instruction
 * (specifically from any "FORBIDDEN WORDS" section or "Never use:" lines).
 */
export function extractForbiddenWordsFromInstruction(instruction: string): string[] {
    const found = new Map<string, string>()
    for (const w of DEFAULT_FORBIDDEN_WORDS) found.set(w.toLowerCase(), w)
    if (!instruction) return Array.from(found.values())

    const lines = instruction.split(/\r?\n/)
    let inForbiddenSection = false

    for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue

        if (/forbidden\s*words|banned\s*words|restricted\s*words|do\s*not\s*use/i.test(line)) {
            inForbiddenSection = true
        } else if (inForbiddenSection && /^\d+\.\s+[A-Z]/.test(line)) {
            inForbiddenSection = false
        }

        const relevantLine = inForbiddenSection || /never\s+use\s*:/i.test(line)
        if (!relevantLine) continue

        const quoteRegex = /["'“”]([^"'“”]{2,40})["'“”]/g
        let m: RegExpExecArray | null
        while ((m = quoteRegex.exec(line)) !== null) {
            const phrase = m[1].trim()
            if (phrase.length >= 2 && !found.has(phrase.toLowerCase())) {
                found.set(phrase.toLowerCase(), phrase)
            }
        }
    }

    // Sort longest phrases first so multi-word phrases ("buy now") match before single words ("buy")
    return Array.from(found.values()).sort((a, b) => b.length - a.length)
}

function escapeRegex(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sanitizePlainText(text: string, forbiddenWords: string[]): string {
    if (!text || forbiddenWords.length === 0) return text
    const lowerSet = new Set(forbiddenWords.map((w) => w.toLowerCase()))
    let out = text

    // Context-aware safe replacements for common Daraz-restricted toy/tool keywords
    if (lowerSet.has('police')) {
        out = out.replace(/\bpolice\s+car\b/gi, 'Patrol Rescue Car')
        out = out.replace(/\bpolice\b/gi, 'Patrol')
    }
    if (lowerSet.has('gun') || lowerSet.has('guns')) {
        out = out.replace(/\bmassage\s+guns?\b/gi, 'Percussion Massager')
        out = out.replace(/\bspray\s+guns?\b/gi, 'Spray Nozzle')
        out = out.replace(/\bwater\s+guns?\b/gi, 'Water Blaster')
        out = out.replace(/\bglue\s+guns?\b/gi, 'Glue Applicator')
        out = out.replace(/\bguns\b/gi, 'Blasters')
        out = out.replace(/\bgun\b/gi, 'Blaster')
    }

    // Strip any remaining forbidden words/phrases cleanly
    for (const word of forbiddenWords) {
        const re = new RegExp(`\\b${escapeRegex(word)}\\b`, 'gi')
        out = out.replace(re, '')
    }

    // Clean up extra whitespace / dangling separators caused by removals
    return out
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([,.;:!?|])/g, '$1')
        .replace(/\|\s*\|/g, '|')
        .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
        .trim()
}

/**
 * Sanitizes HTML text nodes AND img alt="..." attributes while keeping HTML tags & image URLs untouched.
 */
function sanitizeHtmlText(html: string, forbiddenWords: string[]): string {
    if (!html || forbiddenWords.length === 0) return html
    // Split on HTML tags so we never corrupt URLs like slatic.net / daraz.com inside <img src="...">
    const parts = html.split(/(<[^>]+>)/g)
    return parts
        .map((part) => {
            if (!part) return part
            if (part.startsWith('<') && part.endsWith('>')) {
                // Also sanitize alt="..." inside <img> tags because Daraz MTEE scans alt attributes!
                return part.replace(/\balt=(["'])([^"']*)\1/gi, (_m, quote, altVal) => {
                    return `alt=${quote}${sanitizePlainText(altVal, forbiddenWords)}${quote}`
                })
            }
            return sanitizePlainText(part, forbiddenWords)
        })
        .join('')
}

export async function generateDarazListingContent(
    input: GenerateDarazListingInput
): Promise<GenerateDarazListingResult> {
    const {
        productName,
        price,
        imageUrl,
        imageUrls,
        storeNames,
        categoryPath,
        attributesSchema,
        model
    } = input

    // Collect & deduplicate ALL product/packaging images (up to 8) so Vision AI reads specs from every photo
    const MAX_VISION_IMAGES = 8
    const allImageUrls: string[] = []
    const seenUrls = new Set<string>()
    const addUrl = (u?: string | null) => {
        if (typeof u !== 'string') return
        const clean = u.trim()
        if (!clean || seenUrls.has(clean)) return
        if (!clean.startsWith('http') && !clean.startsWith('data:image/')) return
        seenUrls.add(clean)
        allImageUrls.push(clean)
    }
    if (Array.isArray(imageUrls)) {
        for (const u of imageUrls) addUrl(u)
    }
    addUrl(imageUrl)
    const visionImageUrls = allImageUrls.slice(0, MAX_VISION_IMAGES)
    const primaryImageUrl = visionImageUrls[0] || (typeof imageUrl === 'string' && imageUrl.trim() ? imageUrl.trim() : null)

    if (!productName && visionImageUrls.length === 0) {
        throw new AiGenerationError('productName or imageUrl is required', 400)
    }

    const effectiveProductName = productName?.trim() || 'Product from uploaded image'
    const supabase = await createAdminClient()

    // ── Load AI settings (provider, api keys + default model) ─────────────
    const { data: aiSettingsRow } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', 'daraz_ai_settings')
        .maybeSingle()

    const aiSettings = aiSettingsRow?.value || {}

    // Strict provider isolation:
    // Respect configured provider first so selecting OpenAI NEVER calls Gemini API.
    const configuredProvider: 'gemini' | 'openai' =
        aiSettings.provider === 'openai'
            ? 'openai'
            : aiSettings.provider === 'gemini'
                ? 'gemini'
                : (aiSettings.model?.startsWith('gpt') ? 'openai' : 'gemini')

    const isGemini = configuredProvider === 'gemini'

    // Resolve model strictly within the selected provider
    const rawModel = isGemini
        ? (model && model.startsWith('gemini') ? model : (aiSettings.model?.startsWith('gemini') ? aiSettings.model : 'gemini-3.5-flash'))
        : (model && !model.startsWith('gemini') ? model : (aiSettings.model && !aiSettings.model.startsWith('gemini') ? aiSettings.model : 'gpt-4o-mini'))

    let preferredModel = rawModel
    if (isGemini) {
        if (['gemini-1.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash'].includes(rawModel)) {
            preferredModel = 'gemini-3.5-flash'
        } else if (['gemini-1.5-pro', 'gemini-2.0-pro', 'gemini-2.5-pro'].includes(rawModel)) {
            preferredModel = 'gemini-3.7-flash'
        }
    }

    const geminiKeys = isGemini ? resolveGeminiApiKeys(aiSettings) : []
    const openaiApiKey = !isGemini
        ? (aiSettings.openaiApiKey || aiSettings.apiKey || process.env.OPENAI_API_KEY || '').trim()
        : ''

    if (isGemini && geminiKeys.length === 0) {
        throw new AiGenerationError(
            'Google Gemini API key not configured. Please enter your free key in Settings > AI Integration (free at aistudio.google.com/app/apikey).',
            400
        )
    }

    if (!isGemini && !openaiApiKey) {
        throw new AiGenerationError(
            'OpenAI API key not configured. Please configure it in Settings > AI Integration or switch to Free Google Gemini.',
            400
        )
    }

    // ── Load editable prompt template AND custom AI Instruction ("AI Instruction" modal) from DB ──
    const [{ data: promptRow }, { data: customInstrRow }] = await Promise.all([
        supabase.from('app_settings').select('value').eq('key', 'daraz_listing_prompt').maybeSingle(),
        supabase.from('app_settings').select('value').eq('key', 'daraz_connector_instruction').maybeSingle(),
    ])

    const promptTemplate: string = promptRow?.value?.prompt || DEFAULT_PROMPT_TEMPLATE
    const customAiInstruction: string =
        typeof customInstrRow?.value?.instruction === 'string'
            ? customInstrRow.value.instruction.trim()
            : ''
    const forbiddenWords = extractForbiddenWordsFromInstruction(`${promptTemplate}\n${customAiInstruction}`)

    // ── Build attributes schema string ───────────────────────────────────
    let attributesSchemaStr = 'No specific attributes required.'
    if (attributesSchema && attributesSchema.length > 0) {
        attributesSchemaStr = JSON.stringify(
            attributesSchema.map((a) => ({
                name: a.name,
                label: a.label,
                input_type: a.input_type,
                is_mandatory: a.is_mandatory,
                options: a.options?.slice(0, 20).map((o) => o.name)
            })),
            null,
            2
        )
    }

    // ── Substitute template variables ────────────────────────────────────
    const storeNamesStr = storeNames && storeNames.length > 0
        ? storeNames.join(', ')
        : 'Default Store'

    let filledPrompt = promptTemplate
        .replace(/{productName}/g, effectiveProductName)
        .replace(/{price}/g, String(price || 'Not specified'))
        .replace(/{storeNames}/g, storeNamesStr)
        .replace(/{categoryPath}/g, categoryPath || 'General')
        .replace(/{attributesSchema}/g, attributesSchemaStr)
        .replace(/{hasImage}/g, visionImageUrls.length > 0 ? `Yes (${visionImageUrls.length} image${visionImageUrls.length === 1 ? '' : 's'} attached)` : 'No')
        .replace(/{imageUrl}/g, primaryImageUrl || '')

    if (Array.isArray(storeNames) && storeNames.length > 1) {
        filledPrompt += `\n\nMULTI-STORE REQUIREMENT:
Because multiple stores are listed in STORE ACCOUNTS (${storeNamesStr}), you MUST ALSO generate a UNIQUE HTML "description" and UNIQUE 8-10 "highlights" for EACH store account (using different wording, structure, and buyer angles so the stores do not have duplicate content).
Include these additional keys in your JSON response (using the exact store account names as keys):
- "descriptions": { "${storeNames[0]}": "<p>...</p>", ... }
- "highlights_per_store": { "${storeNames[0]}": ["Highlight 1.", ...], ... }
Keep "description" and "highlights" populated with the first store's content as well.`
    }

    if (customAiInstruction) {
        filledPrompt += `\n\nUSER'S SAVED AI INSTRUCTION (HIGHEST PRIORITY — FOLLOW EVERY RULE STRICTLY):
${customAiInstruction}`
    }

    if (forbiddenWords.length > 0) {
        filledPrompt += `\n\nFORBIDDEN WORDS — ZERO TOLERANCE (MANDATORY):
You MUST NEVER include ANY of these forbidden words/phrases ANYWHERE in titles, highlights, description, or image alt text — EVEN IF the input product name contains them:
${forbiddenWords.map((w) => `"${w}"`).join(', ')}
If the input product name contains a forbidden word (such as "Police" or "Gun"), rewrite it naturally using safe, Daraz-compliant terms (for example: "Police Car" -> "Patrol Rescue Car" / "Emergency Patrol Vehicle", "Water Gun" -> "Water Blaster", "Spray Gun" -> "Spray Nozzle", "Massage Gun" -> "Percussion Massager").`
    }

    if (input.extraContext && input.extraContext.trim()) {
        filledPrompt += `\n\n${input.extraContext.trim()}`
    }

    // Always append strict anti-hallucination + multi-image specification reading rules
    filledPrompt += `\n\nMULTI-IMAGE INSPECTION & SPECIFICATION EXTRACTION INTO HIGHLIGHTS (MANDATORY):
- ${visionImageUrls.length > 1
        ? `ALL ${visionImageUrls.length} uploaded raw/product images are attached below (Image 1 through Image ${visionImageUrls.length}). Carefully inspect AND read EVERY SINGLE image — including box backs, side panels, packaging labels, size/dimension diagrams, spec tables, stickers, and close-up photos.`
        : visionImageUrls.length === 1
            ? 'Carefully inspect AND read all visible text, labels, packaging prints, and markings on the attached product image.'
            : 'Use only the verified product details provided above.'}
- Extract every clearly readable specification from the attached image(s), including when visible:
  • Size / Dimensions (e.g. L × W × H in cm/mm/inches, length, diameter)
  • Weight (g / kg)
  • Material / Build (e.g. ABS plastic, 304 Stainless Steel, Silicone, Glass, Aluminum, Cotton)
  • Power / Wattage / Voltage / Frequency (W, V, Hz)
  • Capacity / Volume (ml, L, pcs)
  • Battery / Charging / Runtime (mAh, USB-C, AA/AAA, charging time)
  • Model Number / Code, Color / Finish, Package Contents / What's in the box, Age Rating / Care specs
- HIGHLIGHTS REQUIREMENT: Every readable specification found in ANY of the attached images MUST be explicitly included inside "highlights" (and "highlights_per_store" when multi-store) with its exact numbers and units (for example: "• Compact Size & Lightweight: Measures 22 × 14 × 8 cm and weighs 450 g for convenient storage and portability.", "• Durable Material: Built with food-grade 304 stainless steel and heat-resistant ABS body.", "• Powerful Performance: Rated at 1200W / 220V for quick and consistent operation."). Also weave these verified specs naturally into the "description".
- STRICT SPECIFICATION & BRAND ACCURACY RULES:
  • "attributes.brand" MUST ALWAYS be "No Brand".
  • NEVER invent, guess, or fabricate technical specifications (dimensions, weight, material, wattage, power, voltage, capacity, liters/ml, battery mAh, warranty, or model numbers) that are NOT explicitly written in the product name or clearly readable on at least one of the attached product/packaging images.
  • Only include attribute keys from CATEGORY ATTRIBUTES SCHEMA (plus "brand": "No Brand", and "model" ONLY if a model code is explicitly written in the product name or visibly readable on a photo). Omit any uncertain or unverified attribute.`

    // ── Fetch & optimize ALL attached images in parallel (1280px crisp for reading box text/specs) ──
    const fetchedImages = visionImageUrls.length > 0
        ? await Promise.all(
            visionImageUrls.map(async (u, idx) => {
                try {
                    const opt = await fetchAndOptimizeImage(u, 1280)
                    return { index: idx + 1, url: u, opt }
                } catch (imgErr) {
                    console.warn(`[DarazAIGenerate] Image #${idx + 1} fetch warning:`, imgErr)
                    return { index: idx + 1, url: u, opt: null }
                }
            })
        )
        : []

    let rawContent = '{}'
    let workingGeminiKey = geminiKeys[0] || ''
    let usedKeyIndex = 0

    // ── Call AI Provider (Strict Provider Isolation) ─────────────────────
    if (isGemini) {
        const geminiParts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [{ text: filledPrompt }]
        const validGeminiImgs = fetchedImages.filter((item) => item.opt !== null)
        for (const item of validGeminiImgs) {
            if (validGeminiImgs.length > 1) {
                geminiParts.push({
                    text: item.index === 1
                        ? `Image 1 of ${validGeminiImgs.length} (Primary / Front View):`
                        : `Image ${item.index} of ${validGeminiImgs.length} (Additional View / Packaging / Specifications):`,
                })
            }
            geminiParts.push({
                inlineData: {
                    mimeType: item.opt!.mimeType,
                    data: item.opt!.base64,
                },
            })
        }

        const candidateModels = Array.from(new Set([
            preferredModel,
            'gemini-3.5-flash-lite',
            'gemini-3.5-flash',
            'gemini-2.5-flash-lite',
            'gemini-2.5-flash',
            'gemini-3.1-flash-lite',
            'gemini-3.6-flash',
            'gemini-3.7-flash',
            'gemini-flash-latest'
        ]))

        let success = false
        let lastError = ''
        let sawRateLimit = false
        const invalidKeyIndices = new Set<number>()

        // Outer loop over models, inner loop over keys:
        // 1) Try preferredModel across ALL configured Gemini keys first (Key #1 -> Key #2 -> Key #3).
        // 2) If all keys hit 429 (daily/RPM quota) on that model, automatically fall back to the
        //    next Gemini model (each model has its own separate Free Tier RPD quota bucket!).
        // 3) If a key returns 401/403 (invalid/revoked), mark it dead so we skip it on remaining models.
        for (const candModel of candidateModels) {
            if (success) break

            for (let kIdx = 0; kIdx < geminiKeys.length && !success; kIdx++) {
                if (invalidKeyIndices.has(kIdx)) continue
                const currentKey = geminiKeys[kIdx]

                try {
                    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${candModel}:generateContent`
                    const geminiRes = await fetch(geminiUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-goog-api-key': currentKey
                        },
                        body: JSON.stringify({
                            contents: [{ role: 'user', parts: geminiParts }],
                            systemInstruction: {
                                parts: [{ text: "You are a professional Daraz Nepal product listing expert. You ALWAYS respond with valid JSON only — no markdown code fences, no extra commentary. Your JSON keys for 'titles' must exactly match the store account names provided." }]
                            },
                            generationConfig: {
                                temperature: 0.3,
                                responseMimeType: 'application/json'
                            }
                        })
                    })

                    if (geminiRes.ok) {
                        const geminiData = await geminiRes.json()
                        rawContent = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '{}'
                        workingGeminiKey = currentKey
                        usedKeyIndex = kIdx
                        success = true
                        break
                    } else {
                        const errData = await geminiRes.json().catch(() => ({}))
                        const msg = errData.error?.message || `Google Gemini error (${geminiRes.status})`
                        lastError = msg

                        if (geminiRes.status === 401 || geminiRes.status === 403) {
                            invalidKeyIndices.add(kIdx)
                            console.warn(`[Gemini] Key #${kIdx + 1} auth error (${geminiRes.status}). Skipping this key.`)
                        } else if (geminiRes.status === 429 || /quota|rate|limit/i.test(msg)) {
                            sawRateLimit = true
                            console.warn(`[Gemini] Key #${kIdx + 1} hit quota on ${candModel} (429). Trying next key/model...`)
                        } else if (geminiRes.status === 404) {
                            console.warn(`[Gemini] Model ${candModel} not available (404). Trying next model...`)
                            break // Same model won't exist on other keys either
                        } else {
                            console.warn(`[Gemini] Key #${kIdx + 1} model ${candModel} returned ${geminiRes.status}. Trying next...`)
                        }
                    }
                } catch (candErr: unknown) {
                    lastError = candErr instanceof Error ? candErr.message : String(candErr)
                    console.warn(`[Gemini] Key #${kIdx + 1} model ${candModel} fetch error:`, lastError)
                }
            }
        }

        if (!success) {
            throw new AiGenerationError(
                lastError || 'Google Gemini API error across all configured keys',
                sawRateLimit ? 429 : 500,
                sawRateLimit
            )
        }
    } else {
        // Strictly OpenAI — NEVER calls Gemini API
        const systemMessage = `You are a professional Daraz Nepal product listing expert. You ALWAYS respond with valid JSON only — no markdown code fences, no extra commentary. Your JSON keys for "titles" must exactly match the store account names provided.`
        const userContent: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail: 'high' | 'low' | 'auto' } }> = [{ type: 'text', text: filledPrompt }]

        const supportsOpenAiVision = /gpt-4o|gpt-4\.1|gpt-5|o3|o4|vision/i.test(preferredModel)
        if (supportsOpenAiVision && fetchedImages.length > 0) {
            for (const item of fetchedImages) {
                const imgTarget = item.opt?.dataUrl || (item.url.startsWith('http') ? item.url : null)
                if (!imgTarget) continue
                if (fetchedImages.length > 1) {
                    userContent.push({
                        type: 'text',
                        text: item.index === 1
                            ? `Image 1 of ${fetchedImages.length} (Primary / Front View):`
                            : `Image ${item.index} of ${fetchedImages.length} (Additional View / Packaging / Specifications):`,
                    })
                }
                userContent.push({
                    type: 'image_url',
                    image_url: { url: imgTarget, detail: 'high' },
                })
            }
        }

        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${openaiApiKey}`,
            },
            body: JSON.stringify({
                model: preferredModel,
                messages: [
                    { role: 'system', content: systemMessage },
                    { role: 'user', content: userContent },
                ],
                temperature: 0.75,
                response_format: { type: 'json_object' },
                max_tokens: 2000,
            }),
        })

        if (!response.ok) {
            const errData = await response.json().catch(() => ({}))
            throw new AiGenerationError(
                errData.error?.message || 'OpenAI API error',
                response.status,
                response.status === 429
            )
        }

        const result = await response.json()
        rawContent = result.choices?.[0]?.message?.content || '{}'
    }

    interface ParsedAiPayload {
        titles?: Record<string, string> | string[]
        descriptions?: Record<string, string>
        highlights_per_store?: Record<string, string[]>
        description?: string
        highlights?: string[]
        attributes?: Record<string, unknown>
        category_id?: number
        category_suggestion?: string
    }

    let parsed: ParsedAiPayload = {}
    try {
        const cleaned = rawContent
            .replace(/^```json\s*/i, '')
            .replace(/^```\s*/i, '')
            .replace(/```\s*$/i, '')
            .trim()
        parsed = JSON.parse(cleaned) as ParsedAiPayload
    } catch {
        throw new AiGenerationError('AI returned invalid JSON. Try again.', 500)
    }

    // ── Enforce brand = "No Brand" & strip unverified / non-schema AI-invented attributes ──
    const rawAiAttrs: Record<string, unknown> = (parsed.attributes && typeof parsed.attributes === 'object')
        ? parsed.attributes
        : {}

    const JUNK_SPEC_VALUES = new Set(['n/a', 'na', 'none', 'unknown', 'not specified', 'generic', 'null', 'undefined', '-'])
    const schemaByNorm = new Map<string, string>()
    if (Array.isArray(attributesSchema)) {
        for (const a of attributesSchema) {
            if (a?.name) {
                schemaByNorm.set(a.name.trim().toLowerCase(), a.name)
                if (a.label) schemaByNorm.set(a.label.trim().toLowerCase(), a.name)
            }
        }
    }

    const sanitizedAttrs: Record<string, unknown> = { brand: 'No Brand' }
    for (const [rawKey, rawVal] of Object.entries(rawAiAttrs)) {
        if (rawVal === undefined || rawVal === null || typeof rawVal === 'object') continue
        const strVal = String(rawVal).trim()
        if (!strVal || JUNK_SPEC_VALUES.has(strVal.toLowerCase())) continue

        const keyNorm = rawKey.trim().toLowerCase()
        if (keyNorm === 'brand') continue // Always "No Brand"

        // If a category schema was supplied, only keep keys belonging to that schema (canonicalized)
        if (schemaByNorm.size > 0) {
            const canonical = schemaByNorm.get(keyNorm)
            if (canonical) {
                sanitizedAttrs[canonical] = strVal
            }
        } else if (keyNorm === 'model' || keyNorm === 'model_number') {
            // Without a schema, only keep model (mandatory attributes will be added from Daraz schema below)
            sanitizedAttrs.model = strVal
        }
    }
    parsed.attributes = sanitizedAttrs

    // ── Normalize titles if model returned array instead of object ────────
    if (Array.isArray(parsed.titles)) {
        const titlesArr = parsed.titles
        const titlesObj: Record<string, string> = {}
        storeNames?.forEach((name: string, i: number) => {
            titlesObj[name] = titlesArr[i] || titlesArr[0] || effectiveProductName
        })
        parsed.titles = titlesObj
    }

    const normalizeHighlightList = (arr: unknown): string[] => {
        if (!Array.isArray(arr)) return []
        return arr.map((h: unknown) => {
            const str = String(h || '').trim()
            if (!str) return ''
            return str.startsWith('•') ? str : `• ${str.replace(/^[-*•\s]+/, '')}`
        }).filter(Boolean)
    }

    // ── Normalize per-store descriptions & highlights ─────────────────────
    if (parsed.descriptions && typeof parsed.descriptions === 'object' && !Array.isArray(parsed.descriptions)) {
        if (!parsed.description) {
            parsed.description = Object.values(parsed.descriptions).find(v => typeof v === 'string' && v.trim()) || ''
        }
    }
    if (parsed.highlights_per_store && typeof parsed.highlights_per_store === 'object' && !Array.isArray(parsed.highlights_per_store)) {
        const normalizedPerStore: Record<string, string[]> = {}
        Object.entries(parsed.highlights_per_store).forEach(([k, v]) => {
            normalizedPerStore[k] = normalizeHighlightList(v)
        })
        parsed.highlights_per_store = normalizedPerStore
        if (!Array.isArray(parsed.highlights) || parsed.highlights.length === 0) {
            parsed.highlights = Object.values(normalizedPerStore).find(v => v.length > 0) || []
        }
    }

    parsed.highlights = normalizeHighlightList(parsed.highlights)

    // ── Enforce forbidden words from the user's saved AI Instruction deterministically ──
    if (forbiddenWords.length > 0) {
        if (parsed.titles && typeof parsed.titles === 'object' && !Array.isArray(parsed.titles)) {
            const cleanTitles: Record<string, string> = {}
            for (const [k, v] of Object.entries(parsed.titles)) {
                cleanTitles[k] = sanitizePlainText(String(v || ''), forbiddenWords)
            }
            parsed.titles = cleanTitles
        }
        if (typeof parsed.description === 'string') {
            parsed.description = sanitizeHtmlText(parsed.description, forbiddenWords)
        }
        if (parsed.descriptions && typeof parsed.descriptions === 'object' && !Array.isArray(parsed.descriptions)) {
            const cleanDescs: Record<string, string> = {}
            for (const [k, v] of Object.entries(parsed.descriptions)) {
                cleanDescs[k] = sanitizeHtmlText(String(v || ''), forbiddenWords)
            }
            parsed.descriptions = cleanDescs
        }
        if (Array.isArray(parsed.highlights)) {
            parsed.highlights = parsed.highlights
                .map((h: string) => sanitizePlainText(h, forbiddenWords))
                .filter((h: string) => h.replace(/^•\s*/, '').trim().length > 0)
        }
        if (parsed.highlights_per_store && typeof parsed.highlights_per_store === 'object' && !Array.isArray(parsed.highlights_per_store)) {
            const cleanPerStore: Record<string, string[]> = {}
            for (const [k, v] of Object.entries(parsed.highlights_per_store)) {
                cleanPerStore[k] = (Array.isArray(v) ? v : [])
                    .map((h: any) => sanitizePlainText(String(h || ''), forbiddenWords))
                    .filter((h: string) => h.replace(/^•\s*/, '').trim().length > 0)
            }
            parsed.highlights_per_store = cleanPerStore
        }
    }

    // ── Fetch actual category recommendation from Daraz & resolve mandatory attributes ──
    const primaryTitle = (Object.values(parsed.titles || {})[0] as string) || effectiveProductName
    let categoryId: number | null = null
    let resolvedCategoryPath = ''
    let mandatoryAttributesFilled = {}

    try {
        const { data: activeStores } = await supabase
            .from('online_stores')
            .select('id')
            .eq('is_active', true)
            .limit(1)

        if (!input.skipCategoryResolution && activeStores && activeStores.length > 0) {
            const accessToken = await getValidAccessToken(activeStores[0].id, 'order')
            const categorySuggestion = await getDarazCategorySuggestion(primaryTitle, accessToken)
            if (categorySuggestion) {
                categoryId = categorySuggestion.categoryId
                resolvedCategoryPath = categorySuggestion.categoryPath

                const mandatoryAttrs = await getMandatoryAttributes(categoryId, accessToken)
                if (mandatoryAttrs.length > 0) {
                    const orderedKeys = isGemini
                        ? [workingGeminiKey, ...geminiKeys.filter(k => k !== workingGeminiKey)]
                        : [openaiApiKey]
                    mandatoryAttributesFilled = await fillMandatoryAttributes(
                        primaryTitle,
                        parsed.description || '',
                        parsed.highlights || [],
                        mandatoryAttrs,
                        orderedKeys,
                        preferredModel,
                        isGemini
                    )
                }
            }
        }
    } catch (catErr: unknown) {
        console.error('[DarazAIGenerate] Category suggestion/attribute resolution failed:', catErr instanceof Error ? catErr.message : catErr)
    }

    // Fallback category matching if Daraz token is not available or didn't match
    if (!categoryId && !input.skipCategoryResolution) {
        try {
            const localMatch = await resolveBestCategory(primaryTitle, parsed.category_suggestion)
            if (localMatch) {
                categoryId = localMatch.id
                resolvedCategoryPath = localMatch.path
            }
        } catch (resolveErr: unknown) {
            console.error('[DarazAIGenerate] Local category resolution failed:', resolveErr instanceof Error ? resolveErr.message : resolveErr)
        }
    }

    if (categoryId) {
        parsed.category_id = categoryId
    }
    if (resolvedCategoryPath) {
        parsed.category_suggestion = resolvedCategoryPath
    }

    // Merge only non-empty verified mandatory attributes (always keeping brand = "No Brand")
    const cleanedMandatory: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(mandatoryAttributesFilled || {})) {
        if (v === undefined || v === null || typeof v === 'object') continue
        const s = String(v).trim()
        if (!s || JUNK_SPEC_VALUES.has(s.toLowerCase())) continue
        if (k.trim().toLowerCase() === 'brand') continue
        cleanedMandatory[k] = s
    }

    parsed.attributes = {
        ...parsed.attributes,
        ...cleanedMandatory,
        brand: 'No Brand'
    }

    return {
        success: true,
        titles: (parsed.titles && !Array.isArray(parsed.titles) ? parsed.titles : {}) as Record<string, string>,
        descriptions: parsed.descriptions,
        highlights_per_store: parsed.highlights_per_store,
        description: parsed.description || '',
        highlights: parsed.highlights || [],
        attributes: parsed.attributes,
        category_id: parsed.category_id ?? null,
        category_suggestion: parsed.category_suggestion,
        usedProvider: configuredProvider,
        usedKeyIndex: isGemini ? usedKeyIndex : undefined,
    }
}
