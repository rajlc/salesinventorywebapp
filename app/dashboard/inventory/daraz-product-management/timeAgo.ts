/** Relative time like "5 mins ago", "3 hrs ago", "2 days ago", "4 months ago". */
export function timeAgo(iso: string | null | undefined): string {
    if (!iso) return ''
    const diff = Date.now() - new Date(iso).getTime()
    if (diff < 0) return 'just now'
    const mins = Math.floor(diff / 60000)
    if (mins < 1) return 'just now'
    if (mins < 60) return `${mins} min${mins > 1 ? 's' : ''} ago`
    const hrs = Math.floor(mins / 60)
    if (hrs < 24) return `${hrs} hr${hrs > 1 ? 's' : ''} ago`
    const days = Math.floor(hrs / 24)
    if (days < 30) return `${days} day${days > 1 ? 's' : ''} ago`
    const months = Math.floor(days / 30)
    if (months < 12) return `${months} month${months > 1 ? 's' : ''} ago`
    const years = Math.floor(days / 365)
    return `${years} yr${years > 1 ? 's' : ''} ago`
}
