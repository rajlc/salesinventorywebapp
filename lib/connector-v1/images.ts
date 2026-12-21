import { randomBytes } from 'crypto'
import axios from 'axios'
import sharp from 'sharp'
import type { ImageRole } from './serializer'

const MOBILE_CAPTURES_BUCKET = 'mobile-captures'
const MAX_IMAGE_BYTES = 15 * 1024 * 1024 // 15 MB download/upload limit

export interface IngestedImageResult {
    id: string
    url: string
    role: ImageRole
    width: number
    height: number
}

export async function downloadImageBufferFromUrl(rawUrl: string): Promise<Buffer> {
    const trimmed = rawUrl.trim()
    if (!trimmed) {
        throw new Error('image_url is required')
    }

    if (trimmed.startsWith('data:image/')) {
        const commaIdx = trimmed.indexOf(',')
        if (commaIdx === -1) throw new Error('Invalid base64 image_url')
        const buf = Buffer.from(trimmed.slice(commaIdx + 1), 'base64')
        if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
            throw new Error('Image size is empty or exceeds 15 MB limit')
        }
        return buf
    }

    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        throw new Error('Invalid image_url format')
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('image_url must use http:// or https://')
    }

    const res = await axios.get<ArrayBuffer>(trimmed, {
        responseType: 'arraybuffer',
        timeout: 25_000,
        maxContentLength: MAX_IMAGE_BYTES,
        maxBodyLength: MAX_IMAGE_BYTES,
        headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; SajhaCartConnector/1.0)',
            Accept: 'image/*,*/*;q=0.8',
        },
    })

    const buf = Buffer.from(res.data)
    if (buf.length === 0) {
        throw new Error('Downloaded image is empty')
    }
    return buf
}

/**
 * Processes an image buffer with sharp and stores it permanently in Supabase `mobile-captures`.
 * - `premium_cover` and `white_bg`: crisp square max 1000x1000 (white canvas pad if non-square)
 * - `original` and `other`: resized proportionally to fit inside 1000x1000 without enlargement
 */
export async function processAndStoreConnectorImage(
    supabase: any,
    inputBuffer: Buffer,
    role: ImageRole
): Promise<IngestedImageResult> {
    // Validate buffer is a real image
    const metaCheck = await sharp(inputBuffer).metadata()
    if (!metaCheck.width || !metaCheck.height) {
        throw new Error('Invalid or unsupported image file')
    }

    let pipeline = sharp(inputBuffer).rotate()

    if (role === 'premium_cover' || role === 'white_bg') {
        const targetDim = Math.min(1000, Math.max(metaCheck.width, metaCheck.height, 1000))
        pipeline = pipeline
            .resize(targetDim, targetDim, {
                fit: 'contain',
                background: { r: 255, g: 255, b: 255, alpha: 1 },
            })
            .flatten({ background: { r: 255, g: 255, b: 255 } })
    } else {
        pipeline = pipeline
            .resize(1000, 1000, {
                fit: 'inside',
                withoutEnlargement: true,
            })
            .flatten({ background: { r: 255, g: 255, b: 255 } })
    }

    const outputBuffer = await pipeline.jpeg({ quality: 85, mozjpeg: true }).toBuffer()
    const outMeta = await sharp(outputBuffer).metadata()
    const width = outMeta.width || 1000
    const height = outMeta.height || 1000

    const id = 'img_' + randomBytes(6).toString('hex')
    const filePath = `connector_v1/${role}_${Date.now()}_${randomBytes(4).toString('hex')}.jpg`

    const { error } = await supabase.storage
        .from(MOBILE_CAPTURES_BUCKET)
        .upload(filePath, outputBuffer, {
            contentType: 'image/jpeg',
            upsert: false,
        })

    if (error) {
        throw new Error(`Failed to store image in Supabase storage: ${error.message}`)
    }

    const {
        data: { publicUrl },
    } = supabase.storage.from(MOBILE_CAPTURES_BUCKET).getPublicUrl(filePath)

    return {
        id,
        url: publicUrl,
        role,
        width,
        height,
    }
}
