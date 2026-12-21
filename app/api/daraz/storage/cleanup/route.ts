import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import { scanMobileCapturesStorage } from '@/lib/supabase/storage-cleanup'

export const maxDuration = 60

// GET /api/daraz/storage/cleanup — Scan `mobile-captures` bucket for unreferenced/orphaned files
export async function GET() {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
        }

        const supabase = await createAdminClient()
        const report = await scanMobileCapturesStorage(supabase)

        return NextResponse.json({
            success: true,
            totalFiles: report.totalFiles,
            totalBytes: report.totalBytes,
            inUseCount: report.inUseCount,
            unusedCount: report.unusedFiles.length,
            unusedBytes: report.unusedBytes,
        })
    } catch (err: any) {
        console.error('[StorageCleanup API] GET error:', err?.message || err)
        return NextResponse.json({ error: err?.message || 'Failed to scan storage' }, { status: 500 })
    }
}

// POST /api/daraz/storage/cleanup — Safely delete ONLY unreferenced/orphaned files from `mobile-captures`
export async function POST() {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
        }
        if (!scope.canEdit) {
            return NextResponse.json({ error: 'You have view-only access to Daraz Listing' }, { status: 403 })
        }

        const supabase = await createAdminClient()
        const report = await scanMobileCapturesStorage(supabase)

        if (report.unusedFiles.length === 0) {
            return NextResponse.json({
                success: true,
                deletedCount: 0,
                freedBytes: 0,
                remainingFiles: report.totalFiles,
                remainingBytes: report.totalBytes,
            })
        }

        let deletedCount = 0
        let freedBytes = 0

        for (let i = 0; i < report.unusedFiles.length; i += 100) {
            const batch = report.unusedFiles.slice(i, i + 100)
            const names = batch.map(f => f.name)
            const { error } = await supabase.storage.from('mobile-captures').remove(names)
            if (error) {
                console.warn('[StorageCleanup API] Batch delete error:', error.message)
                continue
            }
            deletedCount += batch.length
            freedBytes += batch.reduce((sum, f) => sum + f.size, 0)
        }

        return NextResponse.json({
            success: true,
            deletedCount,
            freedBytes,
            remainingFiles: Math.max(0, report.totalFiles - deletedCount),
            remainingBytes: Math.max(0, report.totalBytes - freedBytes),
        })
    } catch (err: any) {
        console.error('[StorageCleanup API] POST error:', err?.message || err)
        return NextResponse.json({ error: err?.message || 'Failed to clean up storage' }, { status: 500 })
    }
}
