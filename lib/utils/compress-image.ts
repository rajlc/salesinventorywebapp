/**
 * Compresses and resizes an image File/Blob in the browser to a clean Daraz-ready JPEG.
 * - Caps dimensions to `maxDimension` (default 1200px, preserving aspect ratio, never upscaling)
 * - Fills white background for transparent PNG/WebP images
 * - Compresses to JPEG at `quality` (default 0.82 -> ~100-180 KB instead of 2-5 MB phone photos)
 * - Falls back safely to the original file if decoding fails
 */
export async function compressImageForUpload(
    file: Blob | File,
    options?: { maxDimension?: number; quality?: number }
): Promise<Blob> {
    const maxDimension = options?.maxDimension ?? 1200
    const quality = options?.quality ?? 0.82

    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return file
    }

    return new Promise((resolve) => {
        const img = new Image()
        const objectUrl = URL.createObjectURL(file)

        img.onload = () => {
            URL.revokeObjectURL(objectUrl)

            let width = img.naturalWidth || img.width || 800
            let height = img.naturalHeight || img.height || 800
            const wasWithinBounds = width <= maxDimension && height <= maxDimension

            if (width > maxDimension || height > maxDimension) {
                if (width >= height) {
                    height = Math.max(1, Math.round((height / width) * maxDimension))
                    width = maxDimension
                } else {
                    width = Math.max(1, Math.round((width / height) * maxDimension))
                    height = maxDimension
                }
            }

            const canvas = document.createElement('canvas')
            canvas.width = width
            canvas.height = height
            const ctx = canvas.getContext('2d')
            if (!ctx) return resolve(file)

            // Clean white background for transparent PNG / WebP
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, width, height)
            ctx.imageSmoothingEnabled = true
            ctx.imageSmoothingQuality = 'high'
            ctx.drawImage(img, 0, 0, width, height)

            canvas.toBlob(
                (blob) => {
                    if (!blob) return resolve(file)
                    const isAlreadyJpeg = file.type === 'image/jpeg' || file.type === 'image/jpg'
                    // Keep original if already a compact JPEG within maxDimension and re-encoding made it bigger
                    if (isAlreadyJpeg && wasWithinBounds && blob.size >= file.size) {
                        return resolve(file)
                    }
                    resolve(blob)
                },
                'image/jpeg',
                quality
            )
        }

        img.onerror = () => {
            URL.revokeObjectURL(objectUrl)
            resolve(file)
        }

        img.src = objectUrl
    })
}
