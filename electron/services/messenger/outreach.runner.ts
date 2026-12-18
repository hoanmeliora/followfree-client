import type { BrowserContext, Page } from 'playwright'
import type { AiService } from '../ai.service'
import {
  type AiConfig,
  type AiVerdictOutcome,
  type SocialAccount,
  type StoreService,
  DEFAULT_OUTREACH_COMMENT_TEMPLATES,
  normalizeFacebookPostDedupKey,
  normalizeFacebookProfileLink,
} from '../store.service'
import {
  humanClick,
  humanMoveTo,
  humanPauseBeforeSend,
  humanScrollUpToTop,
  humanType,
  normalizeThreadKey,
  randomInt,
  sleep,
} from './human-browser.utils'
import { checkLoginScreen, recoverMessengerHistory } from './messenger-dom.helpers'

type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>
type PushEvent = (channel: string, data: unknown) => void

/**
 * Strips scanner badges (leading "📌"/"💬" and trailing "(3 cmt xin việc)")
 * from a scraped author name so DOM link matching, AI prompts, and Inbox labels stay clean.
 */
export function cleanLeadAuthorName(rawName?: string): string {
  return (rawName || '')
    .replace(/^[💬📌]\s*/gu, '')
    .replace(/\s*\(\d+\s*cmt\s*xin\s*việc\)\s*$/iu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Converts a group-scoped member link ("/groups/<gid>/user/<uid>/") into the user's
 * real personal profile URL so "Add friend" and "Message" buttons are reliably visible.
 */
export function resolvePersonalProfileUrl(authorUrl?: string): string {
  const raw = (authorUrl || '').trim()
  if (!raw) return ''
  const normalized = raw.replace(/^https?:\/\/(?:m|web|mbasic|touch)\.facebook\.com/i, 'https://www.facebook.com')
  const groupMemberMatch = normalized.match(/facebook\.com\/groups\/[^/?#]+\/user\/([^/?#]+)/i)
  if (groupMemberMatch?.[1]) {
    const token = groupMemberMatch[1].trim()
    return /^\d+$/.test(token)
      ? `https://www.facebook.com/profile.php?id=${token}`
      : `https://www.facebook.com/${token}`
  }
  return normalized
}

/**
 * Returns true when the lead came from a candidate commenting under someone else's post
 * (either an HR post in a group `fb_cmt_` or a competitor Fanpage ad/post `fb_page_cmt_`).
 * Outreach must NEVER post a fallback public comment under another recruiter's or competitor's post.
 */
export function isCommentLeadFromOtherPost(leadId?: string): boolean {
  if (!leadId) return false
  return leadId.startsWith('fb_cmt_') || leadId.startsWith('fb_page_cmt_')
}

/**
 * Returns true if a lead's author matches one of our own managed Facebook accounts
 * so outreach never spends AI tokens or sends DMs to our own accounts.
 */
export function isOwnManagedAccountLead(
  authorName: string | undefined,
  authorUrl: string | undefined,
  accounts: readonly Pick<SocialAccount, 'username' | 'displayName'>[],
): boolean {
  const norm = (s?: string) =>
    cleanLeadAuthorName(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  const leadName = norm(authorName)
  const canonicalUrl = normalizeFacebookProfileLink(authorUrl)
  const leadUid = canonicalUrl?.match(/[?&]id=(\d{8,})/i)?.[1]

  for (const acc of accounts) {
    const accDisplay = norm(acc.displayName)
    if (accDisplay.length >= 3 && leadName && accDisplay === leadName) return true
    const rawUser = (acc.username || '').trim()
    if (/^\d{8,}$/.test(rawUser)) {
      if (leadUid && rawUser === leadUid) return true
    } else if (rawUser && !rawUser.includes('@')) {
      const accUser = norm(rawUser)
      if (accUser.length >= 3 && leadName && accUser === leadName) return true
    }
  }
  return false
}

/**
 * Computes outreach priority tier (lower number = contacted first) so fresh candidates
 * who just posted or commented while still holding their phone are messaged before stale leads.
 */
export function computeLeadOutreachPriority(
  lead: {
    id?: string
    authorName?: string
    authorUrl?: string
    content?: string
    postTimeText?: string
    matchedKeywords?: string[]
    timestamp: number
  },
  now = Date.now(),
): number {
  const isOwnPostComment =
    /\[Ứng viên bình luận bài nhà mình\]/i.test(lead.content || '') ||
    (lead.matchedKeywords || []).some((k) => /bài nhà mình/i.test(k))
  const isAnon = isAnonymousLead(lead.authorName, lead.authorUrl)

  const timeText = (lead.postTimeText || '').toLowerCase().trim()
  const scrapedAgeMs = Math.max(0, now - (lead.timestamp || 0))
  const isHotByText =
    /(?:vừa xong|vua xong|just now|\b\d+\s*(?:phút|phut|mins?|m)\b|\b[12]\s*(?:giờ|gio|tiếng|tieng|hrs?|h)\b)/i.test(
      timeText,
    )
  const isSameDayByText =
    isHotByText || /\b\d{1,2}\s*(?:giờ|gio|tiếng|tieng|hrs?|h)\b/i.test(timeText)
  const isExplicitlyOldByText =
    /(?:hôm qua|hom qua|yesterday|\b\d+\s*(?:ngày|ngay|tuần|tuan|tháng|thang|days?|weeks?|months?|d|w)\b|\d{1,2}\s+(?:tháng|thg\.?)\s+\d{1,2})/i.test(
      timeText,
    )

  const isHot = isHotByText || (!timeText && scrapedAgeMs <= 2 * 60 * 60 * 1000)
  const isFreshToday = isSameDayByText || (!isExplicitlyOldByText && scrapedAgeMs <= 12 * 60 * 60 * 1000)

  if (isOwnPostComment && !isAnon && isFreshToday) return 0
  if (!isAnon && isHot) return 1
  if (isOwnPostComment && !isAnon) return 2
  if (!isAnon && isFreshToday) return 2
  if (isAnon && isHot) return 3
  if (!isAnon) return 4
  return 5
}

/** Sorts eligible new leads by outreach priority tier first, then newest timestamp first. */
export function rankLeadsForOutreach<
  T extends {
    id: string
    authorName?: string
    authorUrl?: string
    content?: string
    postTimeText?: string
    matchedKeywords?: string[]
    timestamp: number
  },
>(leads: readonly T[], now = Date.now()): T[] {
  return [...leads].sort((a, b) => {
    const prioDiff = computeLeadOutreachPriority(a, now) - computeLeadOutreachPriority(b, now)
    if (prioDiff !== 0) return prioDiff
    return b.timestamp - a.timestamp || a.id.localeCompare(b.id)
  })
}

/**
 * Deterministic pre-filter blocking rival HR / job-broker leads BEFORE spending LLM tokens
 * (also cleans up any HR comments already queued in local storage from older scans, such as
 * "Ib mình nhé 0867623893", "Kb zalo 09...", "Check ib nhé", "Bên mình đang tuyển...").
 */
export function isRecruiterOutreachLead(rawContent?: string, authorName?: string): boolean {
  const stripAccents = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/\s+/g, ' ')
      .trim()

  const normAuthor = stripAccents(cleanLeadAuthorName(authorName || ''))
  if (
    normAuthor &&
    /\b(?:tuyen\s*dung|nhan\s*su|viec\s*lam|\bhr\b|cung\s*ung|nha\s*thau|van\s*phong\s*tuyen)\b/i.test(normAuthor)
  ) {
    return true
  }

  const raw = (rawContent || '').trim()
  if (!raw) return false
  // Unwrap scanner comment wrapper `[Ứng viên bình luận xin việc]: "..."` so we inspect the real comment body
  const wrappedMatch = raw.match(/^\[[^\]]+\]:\s*"([\s\S]*?)"(?:\s*\n|$)/)
  const coreText = (wrappedMatch?.[1] ?? raw).trim()
  const norm = stripAccents(coreText)

  const hrSignal =
    /\b(?:check\s*(?:ib|inbox|tin\s*nhan|tn)|da\s*(?:ib|inbox|nhan\s*tin)|(?:minh|em|e|anh|chi)\s*da\s*(?:ib|inbox|nhan)|(?:ib|inbox|nhan\s*tin|nt)\s*(?:cho\s*)?(?:minh|em|e|anh|chi|a|c|ad|ben\s*(?:minh|em|e))?\s*(?:tu\s*van|de\s*trao\s*doi|gui\s*(?:tt|thong\s*tin|bang\s*luong|cv)|ho\s*tro|dang\s*ky|nhe|nha|nha\s*ban|nhe\s*ban|nha\s*em|nhe\s*em)|(?:ket\s*ban|kb|nhan|nt|lien\s*he|lh|add|ib|inbox)\s*(?:zalo|zl)|(?:lien\s*he|lh|goi|alo|call)\s*(?:minh|em|e|anh|chi|hotline|truc\s*tiep)?\s*(?:0|\+84)|ben\s*(?:minh|em|e|anh|chi)\s*(?:dang|can|co)?\s*(?:tuyen|nhan|viec|slot|don)|(?:tuyen\s*(?:gap|cong\s*nhan|nam\s*nu)|mien\s*phi\s*ktx|khong\s*mat\s*phi|huong\s*dan\s*di\s*lam|ho\s*tro\s*di\s*lam))\b/i
  if (hrSignal.test(norm)) return true

  const hasPhone = /(?<!\d)(?:0|\+?84)[\s.-]*[35789](?:[\s.-]*\d){8}(?!\d)/.test(coreText)
  const explicitJobSeeker =
    /\b(?:tim\s*viec|xin\s*viec|can\s*tim\s*viec|can\s*viec|muon\s*di\s*lam|xin\s*di\s*lam|xin\s*slot|xin\s*1\s*slot|con\s*tuyen\s*(?:ko|k|khong|kh)|nam\s*\d{2}\s*t|nu\s*\d{2}\s*t|sinh\s*nam\s*(?:19|20)\d{2}|2k\d|9x|8x)\b/i
  if (hasPhone && !explicitJobSeeker.test(norm)) {
    return true
  }

  return false
}

/**
 * Returns true when a scraped lead belongs to an anonymous group participant
 * (e.g. "Thành viên ẩn danh", "Người tham gia ẩn danh", "Anonymous participant")
 * or has no valid personal Facebook profile URL to send a direct message to.
 */
export function isAnonymousLead(authorName?: string, authorUrl?: string): boolean {
  const cleanName = cleanLeadAuthorName(authorName)
  const normName = cleanName
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim()

  if (
    !normName ||
    /^(?:nguoi\s*tham\s*gia\s*an\s*danh|thanh\s*vien\s*an\s*danh|an\s*danh|anonymous\s*participant|anonymous\s*member|anonymous|thanh\s*vien\s*nhom|group\s*member)(?:\s+\d+)?$/i.test(
      normName,
    )
  ) {
    return true
  }

  const rawUrl = (authorUrl || '').trim()
  if (!rawUrl || !rawUrl.includes('facebook.com')) return true
  if (/\/(?:posts|permalink|photo|videos|reel|hashtag)\b/i.test(rawUrl)) return true
  if (/\/groups\/[^/?#]+\/?(?:\?.*)?$/i.test(rawUrl)) return true
  return !normalizeFacebookProfileLink(rawUrl)
}

/**
 * Validates aria-label / placeholder of a contenteditable textbox to ensure it is
 * a genuine public Facebook post comment composer (strictly excluding Messenger chat,
 * wall post creation, and Facebook search inputs).
 */
export function isPostCommentComposerLabel(ariaLabel?: string, placeholder?: string): boolean {
  const combined = `${ariaLabel || ''} ${placeholder || ''}`.replace(/\s+/g, ' ').trim()
  if (!combined) return false
  const excluded =
    /tìm\s*kiếm|search|tin\s*nhắn|nhắn\s*tin|message|\baa\b|bạn\s*đang\s*nghĩ|bạn\s*viết\s*gì\s*đi|tạo\s*bài|what's\s*on\s*your\s*mind|write\s*something|create\s*a\s*post/i
  if (excluded.test(combined)) return false
  return /viết\s*bình\s*luận|bình\s*luận\s*dưới\s*tên|viết\s*câu\s*trả\s*lời|bình\s*luận\s*công\s*khai|write\s*a\s*(?:public\s*)?comment|comment\s*as|write\s*an\s*answer/i.test(
    combined,
  )
}

/**
 * Replaces the full word "Zalo" with "zl" in public Facebook comments so Facebook's
 * off-platform keyword filter does not hide or throttle recruitment comments.
 */
export function sanitizePublicCommentText(text: string): string {
  return (text || '')
    .replace(/(?<!\p{L})zalo(?!\p{L})/giu, 'zl')
    .replace(/\bzl\s+zl\b/gi, 'zl')
    .replace(/\s+/g, ' ')
    .trim()
}

export const MIN_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY = 8
export const MAX_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY = 12
export const MIN_MAIN_ACCOUNT_GROUP_JOIN_INTERVAL_MS = 15 * 60 * 1000
export const MAX_ANONYMOUS_LEAD_DEFER_ATTEMPTS = 3
export const PENDING_GROUP_APPROVAL_RETRY_MS = 60 * 60 * 1000
export const RATE_LIMITED_GROUP_JOIN_RETRY_MS = 16 * 60 * 1000

/**
 * Computes a deterministic daily group-join cap in [8, 12] per account & Vietnam day
 * so every main account varies naturally day-to-day without rigid bot patterns.
 */
export function getDailyGroupJoinCapForAccount(accountId?: string, dayKey?: string): number {
  const span = MAX_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY - MIN_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY + 1
  if (!accountId) return MAX_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY
  const seed = `${accountId}|${dayKey || 'default'}`
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return MIN_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY + (Math.abs(hash) % span)
}

/**
 * Decides whether an anonymous/fallback post that could not be commented on right now
 * (because the group requires admin approval or the main account hit its join-safety cap)
 * should be handed off to another active main account or retried after a cooldown,
 * instead of discarding the job seeker immediately.
 */
export function computeAnonymousLeadDeferPlan(params: {
  reason: 'pending_approval' | 'rate_limited'
  attemptsSoFar: number
  hasOtherUntriedActiveAccount: boolean
  hitDailyJoinCap?: boolean
}): { shouldDefer: boolean; retryAfterMs: number; clearTriedAccounts: boolean } {
  if (params.attemptsSoFar >= MAX_ANONYMOUS_LEAD_DEFER_ATTEMPTS) {
    return { shouldDefer: false, retryAfterMs: 0, clearTriedAccounts: false }
  }
  if (params.hasOtherUntriedActiveAccount) {
    return { shouldDefer: true, retryAfterMs: 0, clearTriedAccounts: false }
  }
  if (params.reason === 'pending_approval') {
    return { shouldDefer: true, retryAfterMs: PENDING_GROUP_APPROVAL_RETRY_MS, clearTriedAccounts: true }
  }
  return {
    shouldDefer: true,
    retryAfterMs: params.hitDailyJoinCap ? 2 * 60 * 60 * 1000 : RATE_LIMITED_GROUP_JOIN_RETRY_MS,
    clearTriedAccounts: true,
  }
}

/** Extracts the canonical Facebook group root URL from a group post/permalink URL. */
export function extractGroupRootUrlFromPostUrl(postUrl?: string): string | null {
  const raw = (postUrl || '').trim()
  if (!raw) return null
  const match = raw.match(/facebook\.com\/groups\/([^/?#]+)/i)
  if (!match?.[1]) return null
  const slug = match[1].trim()
  if (!slug || /^(?:feed|discover|joins|notifications|search)$/i.test(slug)) return null
  return `https://www.facebook.com/groups/${slug}/`
}

/**
 * Enforces human-paced group-join safety caps for main accounts so joining a group
 * to comment on an anonymous job seeker never triggers Facebook join-spam restrictions.
 */
export function canAccountJoinGroupNow(
  stats: { groupJoinsToday?: number; lastGroupJoinAt?: number; dayKey?: string },
  now = Date.now(),
  accountId?: string,
): { allowed: boolean; reason?: string; dailyCap: number } {
  const dailyCap = getDailyGroupJoinCapForAccount(accountId, stats.dayKey)
  const joinsToday = stats.groupJoinsToday ?? 0
  if (joinsToday >= dailyCap) {
    return {
      allowed: false,
      dailyCap,
      reason: `Nick chính đã tham gia đủ ${joinsToday}/${dailyCap} nhóm hôm nay (giới hạn an toàn 8-12 nhóm/ngày)`,
    }
  }
  const lastJoinAt = stats.lastGroupJoinAt ?? 0
  if (lastJoinAt > 0 && now - lastJoinAt < MIN_MAIN_ACCOUNT_GROUP_JOIN_INTERVAL_MS) {
    const remainMins = Math.max(1, Math.ceil((MIN_MAIN_ACCOUNT_GROUP_JOIN_INTERVAL_MS - (now - lastJoinAt)) / 60_000))
    return {
      allowed: false,
      dailyCap,
      reason: `Nick chính vừa tham gia nhóm khác, chờ giãn cách thêm ~${remainMins} phút cho an toàn`,
    }
  }
  return { allowed: true, dailyCap }
}

/**
 * Selects and formats a natural public comment for anonymous job-seeker posts
 * (or fallback comments when DM is unavailable), avoiding nonsensical
 * "check tin nhắn chờ" wording on anonymous posts and never outputting the word "Zalo".
 */
export function formatOutreachCommentText(
  templates: readonly string[] | undefined,
  pronoun: string,
  fallbackMessage: string,
  options?: { isAnonymous?: boolean; randomIndex?: (length: number) => number },
): string {
  const isAnonymous = Boolean(options?.isAnonymous)
  const configuredPool = (templates || []).map((t) => t.trim()).filter(Boolean)
  const basePool =
    configuredPool.length > 0
      ? configuredPool
      : isAnonymous
        ? [...DEFAULT_OUTREACH_COMMENT_TEMPLATES]
        : fallbackMessage.trim()
          ? [fallbackMessage.trim()]
          : [...DEFAULT_OUTREACH_COMMENT_TEMPLATES]

  const noDmMentionPool = isAnonymous
    ? basePool.filter((t) => !/check\s*tin\s*nhắn|tin\s*nhắn\s*chờ/i.test(t))
    : basePool

  const activePool = noDmMentionPool.length > 0 ? noDmMentionPool : basePool
  const idx = options?.randomIndex
    ? Math.max(0, Math.min(activePool.length - 1, options.randomIndex(activePool.length)))
    : randomInt(0, activePool.length - 1)
  let chosen = activePool[idx]

  if (isAnonymous) {
    chosen = chosen
      .replace(/check\s*tin\s*nhắn(?:\s*chờ)?\s*(?:hoặc|hay)\s*/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  const resolvedPronoun = (pronoun || 'anh/chị').trim() || 'anh/chị'
  const capitalizedPronoun = resolvedPronoun.charAt(0).toUpperCase() + resolvedPronoun.slice(1)
  const replaced = chosen
    .replace(/^\{xung_ho\}/i, capitalizedPronoun)
    .replace(/([.!?]\s*)\{xung_ho\}/gi, `$1${capitalizedPronoun}`)
    .replace(/\{xung_ho\}/gi, resolvedPronoun)
    .replace(/\s+/g, ' ')
    .trim()
  return sanitizePublicCommentText(replaced)
}

/**
 * Validates aria-label / placeholder of a contenteditable textbox to ensure it is
 * a real Messenger chat composer (including Vietnamese popup label "Tin nhắn" / "Aa"
 * on locked profiles) and NEVER a wall post, public comment, or search input.
 */
export function isMessengerComposerLabel(ariaLabel?: string, placeholder?: string): boolean {
  const combined = `${ariaLabel || ''} ${placeholder || ''}`.replace(/\s+/g, ' ').trim()
  if (!combined) return false
  const excluded =
    /bình luận|comment|trả lời công khai|viết gì đó|bạn đang nghĩ|what's on your mind|write something|search|tìm kiếm|bài viết|tạo bài|create a post/i
  if (excluded.test(combined)) return false
  return /^(?:aa|nhắn tin|tin nhắn|message)$/i.test(combined) || /nhắn tin|tin nhắn|message|nhập tin|\baa\b/i.test(combined)
}

/** Picks a natural 1-3 outreach count per browser session (25% -> 1, 55% -> 2, 20% -> 3). */
function pickTurnMessageBudget(): number {
  const r = Math.random()
  if (r < 0.25) return 1
  if (r < 0.8) return 2
  return 3
}

export class AiOutreachRunner {
  private readonly inFlightOutreachAccounts = new Set<string>()
  private readonly claimedLeadIds = new Set<string>()
  private readonly claimedUserKeys = new Set<string>()
  private readonly claimedPostKeys = new Set<string>()
  private readonly accountLastOutreachAt = new Map<string, number>()
  private readonly accountLastSessionEndedAt = new Map<string, number>()
  private readonly leadFailureCounts = new Map<string, number>()
  private readonly leadDeferredUntil = new Map<string, number>()
  private readonly leadDeferredAccounts = new Map<string, Set<string>>()
  private readonly leadDeferAttempts = new Map<string, number>()

  constructor(
    private readonly store: StoreService,
    private readonly aiService: AiService,
    private readonly createManagedSession: CreateManagedSession,
    private readonly isProfileBusy: (accountId: string) => boolean,
    private readonly isAccountWatching: (accountId: string) => boolean,
    private readonly isOutreachRunning: () => boolean,
    private readonly stopOutreach: () => void,
    private readonly pushEvent: PushEvent,
    private readonly log: (message: string) => void,
    private readonly onOutreachSent?: (accountId: string) => void,
  ) {}

  private isLeadEligibleForAccount(leadId: string, accountId?: string, now = Date.now()): boolean {
    if (this.claimedLeadIds.has(leadId)) return false
    const deferredUntil = this.leadDeferredUntil.get(leadId) ?? 0
    if (deferredUntil > now) return false
    if (accountId && this.leadDeferredAccounts.get(leadId)?.has(accountId)) return false
    return true
  }

  private clearLeadDeferState(leadId: string): void {
    this.leadDeferredUntil.delete(leadId)
    this.leadDeferredAccounts.delete(leadId)
    this.leadDeferAttempts.delete(leadId)
  }

  hasUnclaimedNewLeads(accountId?: string): boolean {
    const now = Date.now()
    return this.store.getLeads().some((l) => l.status === 'new' && this.isLeadEligibleForAccount(l.id, accountId, now))
  }

  hasReadyAccount(config: AiConfig): boolean {
    return this.pickOutreachAccounts(config, 1).length > 0
  }

  private isAccountReadyForOutreach(account: SocialAccount, config: AiConfig, now: number): boolean {
    if ((account.platform || '').toUpperCase() !== 'FACEBOOK' || account.status !== 'ACTIVE') return false
    if (
      this.isProfileBusy(account.id) ||
      this.isAccountWatching(account.id) ||
      this.inFlightOutreachAccounts.has(account.id)
    ) {
      return false
    }
    const mode = config.outreachMode || 'dm_and_friend'
    if (mode === 'dm_and_friend' && account.dmLimitedUntil && account.dmLimitedUntil > now) return false
    const maxPerDay = config.maxOutreachPerDay ?? 10
    if ((this.store.getAccountDailyStats(account.id).outreachToday ?? 0) >= maxPerDay) return false
    const cooldownMs = Math.max(1, config.outreachDelayMinutes ?? 3) * 60_000
    const lastSentAt = this.accountLastOutreachAt.get(account.id) ?? 0
    return now - lastSentAt >= cooldownMs
  }

  getShortestRemainingCooldownMs(config: AiConfig, fallbackMs: number): number {
    const now = Date.now()
    const cooldownMs = Math.max(1, config.outreachDelayMinutes ?? 3) * 60_000
    const maxPerDay = config.maxOutreachPerDay ?? 10
    const mode = config.outreachMode || 'dm_and_friend'
    let shortest = fallbackMs

    for (const account of this.store.getAiAccounts()) {
      if ((account.platform || '').toUpperCase() !== 'FACEBOOK' || account.status !== 'ACTIVE') continue
      if (mode === 'dm_and_friend' && account.dmLimitedUntil && account.dmLimitedUntil > now) continue
      if ((this.store.getAccountDailyStats(account.id).outreachToday ?? 0) >= maxPerDay) continue
      const lastSentAt = this.accountLastOutreachAt.get(account.id) ?? 0
      const remaining = cooldownMs - (now - lastSentAt)
      if (remaining > 0 && remaining < shortest) {
        shortest = remaining
      }
    }
    return Math.max(5_000, shortest)
  }

  private pickOutreachAccounts(config: AiConfig, maxConcurrent: number): SocialAccount[] {
    const now = Date.now()
    const fbAccounts = this.store.getAiAccounts()
    const ready = fbAccounts.filter((a) => this.isAccountReadyForOutreach(a, config, now))
    if (ready.length === 0) return []

    const outreachAccountId = config.outreachAccountId
    if (outreachAccountId && outreachAccountId !== 'rotate') {
      const exact = ready.find((a) => a.id === outreachAccountId)
      if (exact) return [exact]
      const exactAccount = fbAccounts.find((a) => a.id === outreachAccountId)
      const needsFallback =
        !exactAccount ||
        exactAccount.status !== 'ACTIVE' ||
        ((config.outreachMode || 'dm_and_friend') === 'dm_and_friend' &&
          Boolean(exactAccount.dmLimitedUntil && exactAccount.dmLimitedUntil > now))
      if (!needsFallback) return []
    }

    const sorted = [...ready].sort((a, b) => {
      const endA = this.accountLastSessionEndedAt.get(a.id) ?? 0
      const endB = this.accountLastSessionEndedAt.get(b.id) ?? 0
      if (endA !== endB) return endA - endB
      const sA = this.store.getAccountDailyStats(a.id)
      const sB = this.store.getAccountDailyStats(b.id)
      return (sA.outreachToday ?? 0) - (sB.outreachToday ?? 0)
    })
    return sorted.slice(0, Math.max(1, maxConcurrent))
  }

  private async checkSecurityWarningPopup(page: Page, account: SocialAccount): Promise<boolean> {
    const hasWarning = await page
      .evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase()
        return (
          text.includes('meta đã thực hiện các bước để bảo vệ tài khoản') ||
          (text.includes('hủy') && text.includes('lời mời kết bạn đáng ngờ')) ||
          text.includes('took steps to protect your account') ||
          text.includes('suspicious friend requests')
        )
      })
      .catch(() => false)

    if (!hasWarning) return false

    const dismissBtn = page
      .locator('div[role="button"], button, a[role="button"]')
      .filter({ hasText: /^Quay lại Facebook$|^Back to Facebook$|^OK$/i })
      .first()
    if (await dismissBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await humanClick(dismissBtn).catch(() => {})
      await sleep(randomInt(1200, 2100))
    }

    this.store.markAiAccountFriendLimited(account.id, 24)
    this.pushEvent('ai:data_updated', {})
    this.log(
      `🛡️ [${account.username}] Meta vừa cảnh báo "bảo vệ tài khoản / lời mời kết bạn đáng ngờ" -> Tạm tắt nút Kết bạn 24h (vẫn nhắn tin & trực Messenger bình thường)!`,
    )
    return true
  }

  private async warmUpFacebookHome(page: Page, account: SocialAccount): Promise<'ok' | 'checkpoint'> {
    await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 })
    await sleep(randomInt(2400, 4200))

    if (await checkLoginScreen(page)) return 'checkpoint'
    await this.checkSecurityWarningPopup(page, account)

    for (let i = 0; i < randomInt(1, 2); i++) {
      await page.mouse.wheel(0, randomInt(280, 560)).catch(() => {})
      await sleep(randomInt(1800, 3200))
    }
    return 'ok'
  }

  private async visitPostAndOpenAuthorProfile(
    page: Page,
    account: SocialAccount,
    postUrl: string | undefined,
    authorUrl: string,
    authorName: string,
    skipPostVisit = false,
  ): Promise<'ok' | 'checkpoint' | 'warning'> {
    const personalProfileUrl = resolvePersonalProfileUrl(authorUrl)
    let clickedIntoAuthor = false
    if (!skipPostVisit && postUrl && postUrl.includes('facebook.com')) {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
      await sleep(randomInt(2400, 4000))
      if (await checkLoginScreen(page)) return 'checkpoint'
      await this.checkSecurityWarningPopup(page, account)
      await page.mouse.wheel(0, randomInt(220, 450)).catch(() => {})
      await sleep(randomInt(1800, 3200))

      const uidMatch = authorUrl.match(/(?:\/user\/|[?&]id=)(\d+)/i)
      const slugMatch = !uidMatch ? authorUrl.match(/facebook\.com\/([^/?#]+)/i) : null
      const matchToken = uidMatch?.[1] || (slugMatch?.[1] && slugMatch[1] !== 'groups' ? slugMatch[1] : '')
      const cleanName = cleanLeadAuthorName(authorName)

      let authorLink = matchToken
        ? page.locator(`a[href*="${matchToken}"]`).first()
        : page.locator('a[role="link"]').filter({ hasText: cleanName }).first()

      if (!(await authorLink.isVisible({ timeout: 1500 }).catch(() => false)) && cleanName) {
        authorLink = page.locator('a[role="link"]').filter({ hasText: cleanName }).first()
      }

      if (await humanClick(authorLink)) {
        await sleep(randomInt(2600, 4200))
        const currentUrl = page.url()
        if (
          (matchToken && currentUrl.includes(matchToken)) ||
          currentUrl.includes('/user/') ||
          currentUrl.includes('profile.php')
        ) {
          clickedIntoAuthor = true
        }
      }
    }

    if (!clickedIntoAuthor) {
      await page.goto(personalProfileUrl || authorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await sleep(randomInt(2600, 4400))
    } else if (/\/groups\/[^/?#]+\/user\//i.test(page.url())) {
      // Đang dừng ở trang thành viên trong nhóm -> bấm "Xem trang cá nhân" (hoặc chuyển sang profile thật) để đủ nút Kết bạn & Nhắn tin
      const viewProfileBtn = page
        .locator('a[role="link"], div[role="button"], a[role="button"]')
        .filter({ hasText: /^Xem trang cá nhân$|^View profile$|^View main profile$/i })
        .first()
      let movedToPersonal = false
      if (await viewProfileBtn.isVisible({ timeout: 1800 }).catch(() => false)) {
        if (await humanClick(viewProfileBtn)) {
          await sleep(randomInt(2400, 3800))
          movedToPersonal = !/\/groups\/[^/?#]+\/user\//i.test(page.url())
        }
      }
      if (!movedToPersonal && personalProfileUrl && personalProfileUrl !== page.url()) {
        await page.goto(personalProfileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await sleep(randomInt(2400, 3800))
      }
    }

    if (await checkLoginScreen(page)) return 'checkpoint'
    await this.checkSecurityWarningPopup(page, account)
    return 'ok'
  }

  private async isLockedProfilePage(page: Page): Promise<boolean> {
    return page
      .evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase()
        return (
          text.includes('đã khóa bảo vệ trang cá nhân') ||
          text.includes('đã khoá bảo vệ trang cá nhân') ||
          text.includes('locked their profile') ||
          text.includes('locked his profile') ||
          text.includes('locked her profile')
        )
      })
      .catch(() => false)
  }

  private async readProfileNaturally(page: Page): Promise<void> {
    const isLocked = await this.isLockedProfilePage(page)
    if (isLocked) {
      // Trang bị khóa ngắn và không có bài đăng -> nhìn lướt tên/ảnh đại diện tự nhiên rồi nhắn tin luôn
      const vp = page.viewportSize() ?? { width: 1280, height: 800 }
      await humanMoveTo(page, randomInt(260, Math.round(vp.width * 0.55)), randomInt(180, 360)).catch(() => {})
      await sleep(randomInt(1500, 2600))
      return
    }
    const scrolls = randomInt(2, 3)
    for (let i = 0; i < scrolls; i++) {
      await page.mouse.wheel(0, randomInt(220, 460)).catch(() => {})
      await sleep(randomInt(1900, 3600))
    }
    await humanScrollUpToTop(page)
    await sleep(randomInt(1100, 2100))
  }

  /** Closes any lingering bottom-right Messenger chat popups so new outreach never types into a previous thread. */
  private async closeOpenChatPopups(page: Page): Promise<void> {
    if (page.url().includes('/messages/')) return
    const closeBtns = page.locator(
      'div[role="button"][aria-label="Đóng đoạn chat"], div[role="button"][aria-label="Close chat"], button[aria-label="Đóng đoạn chat"], button[aria-label="Close chat"]',
    )
    const count = Math.min(3, await closeBtns.count().catch(() => 0))
    for (let i = count - 1; i >= 0; i--) {
      const btn = closeBtns.nth(i)
      if (await btn.isVisible({ timeout: 400 }).catch(() => false)) {
        await humanClick(btn).catch(() => {})
        await sleep(randomInt(450, 900))
      }
    }
  }

  /**
   * Locates the genuine "Nhắn tin" / "Message" button inside the profile header area
   * (works reliably on both regular and locked profiles, strictly ignoring the top navbar
   * Messenger icon and any floating chat popups).
   */
  private async findProfileMessageButton(page: Page) {
    const vp = page.viewportSize() ?? { width: 1280, height: 800 }
    const candidates = page.locator(
      'div[role="button"], a[role="button"], a[role="link"], button',
    )
    const byText = candidates.filter({ hasText: /^\s*(?:Nhắn tin|Message)\s*$/i })
    const byAria = page.locator(
      '[role="button"][aria-label="Nhắn tin"], [role="button"][aria-label="Message"], a[aria-label="Nhắn tin"], a[aria-label="Message"], a[href*="/messages/t/"]',
    )

    const pickVisibleInProfileHeader = async (group: ReturnType<Page['locator']>) => {
      const count = Math.min(12, await group.count().catch(() => 0))
      let fallbackBtn: ReturnType<Page['locator']> | null = null
      for (let i = 0; i < count; i++) {
        const loc = group.nth(i)
        if (!(await loc.isVisible({ timeout: 350 }).catch(() => false))) continue
        const box = await loc.boundingBox().catch(() => null)
        if (!box || box.width < 36 || box.height < 22) continue
        // Ignore top navigation bar (y < 64) and bottom-right floating chat popups
        if (box.y < 64) continue
        if (box.y > vp.height - 90 && box.x > vp.width * 0.55) continue
        const aria = ((await loc.getAttribute('aria-label').catch(() => '')) || '').trim()
        const text = ((await loc.innerText().catch(() => '')) || '').trim()
        const labelCheck = text || aria
        if (!/^(?:nhắn tin|message)$/i.test(labelCheck)) continue
        if (box.y <= 780) return loc
        if (!fallbackBtn) fallbackBtn = loc
      }
      return fallbackBtn
    }

    return (await pickVisibleInProfileHeader(byText)) || (await pickVisibleInProfileHeader(byAria))
  }

  private finishVerdict(id: string, outcome: AiVerdictOutcome, note?: string): void {
    const updated = this.store.updateAiVerdict(id, { outcome, ...(note ? { note } : {}) })
    if (updated) this.pushEvent('ai:verdict', updated)
  }

  private async browseLikeHumanAfterChat(page: Page, username: string, targetSeconds: number): Promise<void> {
    if (targetSeconds <= 0) return
    const totalMs = Math.max(5_000, Math.round(targetSeconds * 1000 * (0.8 + Math.random() * 0.4)))
    const approxSecs = Math.round(totalMs / 1000)
    this.log(`📱 [${username}] Nhắn xong -> lướt dạo Facebook ~${approxSecs}s cho giống người thật...`)
    try {
      const targetUrl = Math.random() < 0.25 ? 'https://www.facebook.com/watch' : 'https://www.facebook.com/'
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {})
      const endAt = Date.now() + totalMs
      while (Date.now() < endAt && this.isOutreachRunning()) {
        await page.mouse.wheel(0, randomInt(260, 680)).catch(() => {})
        if (Math.random() < 0.35) {
          await humanMoveTo(page, randomInt(240, 880), randomInt(180, 560)).catch(() => {})
        }
        const remaining = endAt - Date.now()
        if (remaining <= 0) break
        await sleep(Math.min(remaining, randomInt(2400, 5600)))
        if (Date.now() < endAt && Math.random() < 0.2) {
          await page.mouse.wheel(0, -randomInt(80, 190)).catch(() => {})
          await sleep(Math.min(Math.max(0, endAt - Date.now()), randomInt(1000, 2200)))
        }
      }
    } catch {
      // Ignore post-chat browsing errors so already-sent outreach stays successful
    }
  }

  private claimNextNewLead(accountId: string): ReturnType<StoreService['getLeads']>[number] | null {
    const now = Date.now()
    const eligible = this.store
      .getLeads()
      .filter((l) => l.status === 'new' && this.isLeadEligibleForAccount(l.id, accountId, now))
    const next = rankLeadsForOutreach(eligible, now)[0]
    if (!next) return null
    this.claimedLeadIds.add(next.id)
    return next
  }

  private async claimAndVerifyNextLead(
    account: SocialAccount,
    config: AiConfig,
    maxVerifyAttempts = 10,
  ): Promise<
    | {
        status: 'ready'
        lead: ReturnType<StoreService['getLeads']>[number]
        message: string
        pronoun: string
        verdictId: string
        rejectedCount: number
      }
    | { status: 'empty' | 'error' | 'quota_exhausted'; rejectedCount: number }
  > {
    let rejectedCount = 0
    for (let attempt = 0; attempt < maxVerifyAttempts; attempt++) {
      if (!this.isOutreachRunning()) break
      const lead = this.claimNextNewLead(account.id)
      if (!lead) {
        return { status: 'empty', rejectedCount }
      }
      const cleanAuthorName = cleanLeadAuthorName(lead.authorName) || lead.authorName
      const isAnonymous = isAnonymousLead(cleanAuthorName, lead.authorUrl)
      const isCommentFromOtherPost = isCommentLeadFromOtherPost(lead.id)
      const userKey = isAnonymous ? null : normalizeFacebookProfileLink(lead.authorUrl)
      const postKey = isAnonymous ? normalizeFacebookPostDedupKey(lead.postUrl) : null
      try {
        if (this.store.getAiVerdicts().some((v) => v.leadId === lead.id && v.outcome !== 'failed')) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          rejectedCount++
          continue
        }
        const ownAccounts = [...this.store.getAccounts(), ...this.store.getAiAccounts()]
        if (!isAnonymous && isOwnManagedAccountLead(cleanAuthorName, lead.authorUrl, ownAccounts)) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          rejectedCount++
          this.log(`🏠 Bỏ qua "${cleanAuthorName}" vì đây là nick nhà mình trong hệ thống (không nhắn tin cho chính mình).`)
          continue
        }
        if (isAnonymous && isCommentFromOtherPost) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          rejectedCount++
          this.log(`⏭️ Bỏ qua bình luận ẩn danh dưới bài người khác ("${cleanAuthorName}") vì không thể DM và không được bình luận cướp khách.`)
          continue
        }
        if (isAnonymous && !postKey) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          rejectedCount++
          this.log(`⏭️ Bỏ qua bài ẩn danh "${cleanAuthorName}" vì không có link bài viết cụ thể để bình luận.`)
          continue
        }
        if (isAnonymous && postKey && (this.claimedPostKeys.has(postKey) || this.store.isFacebookPostCommented(lead.postUrl))) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          rejectedCount++
          this.log(`⏭️ Bỏ qua bài ẩn danh "${cleanAuthorName}" vì đã từng bình luận bài viết này rồi (${postKey}).`)
          continue
        }
        if (userKey && (this.claimedUserKeys.has(userKey) || this.store.isFacebookUserContacted(lead.authorUrl))) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          rejectedCount++
          this.log(`⏭️ Bỏ qua "${lead.authorName}" vì đã từng nhắn tin rồi (${userKey}).`)
          continue
        }
        if (userKey) this.claimedUserKeys.add(userKey)
        if (postKey) this.claimedPostKeys.add(postKey)

        // Tầng chặn cứng HR/cò đối thủ (vd "Ib mình nhé 0867623893", "Kb zalo...", "Check ib...") TRƯỚC khi gọi AI
        if (isRecruiterOutreachLead(lead.content, cleanAuthorName)) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          if (userKey) this.claimedUserKeys.delete(userKey)
          if (postKey) this.claimedPostKeys.delete(postKey)
          rejectedCount++
          const blockedRecord = this.store.addAiVerdict({
            leadId: lead.id,
            authorName: cleanAuthorName,
            authorUrl: lead.authorUrl,
            postUrl: lead.postUrl,
            contentSnippet: lead.content.slice(0, 500),
            isJobSeeker: false,
            reason: 'Chặn cứng HR/cò tuyển dụng đối thủ (mời inbox / để lại SĐT-Zalo tuyển dụng)',
            accountUsername: account.username,
            outcome: 'rejected',
          })
          this.pushEvent('ai:verdict', blockedRecord)
          this.log(`🛡️ Chặn cứng HR/cò đối thủ "${cleanAuthorName}" (không nhắn nhầm & tiết kiệm API).`)
          continue
        }

        this.log(`🤖 [${account.username}] AI đang thẩm định ứng viên "${cleanAuthorName}"...`)
        const verdict = await this.aiService.verifyAndCraftOutreach(
          lead.content,
          cleanAuthorName,
          config,
          lead.groupName,
          this.store.getAiLearnedInsights(),
        )
        if (!verdict.success) {
          this.claimedLeadIds.delete(lead.id)
          if (userKey) this.claimedUserKeys.delete(userKey)
          if (postKey) this.claimedPostKeys.delete(postKey)
          if (verdict.quotaExhausted) {
            this.log(`🚫 ${verdict.error || 'Tất cả API Key đã hết quota -> dừng AI Tìm & Nhắn UV!'}`)
            return { status: 'quota_exhausted', rejectedCount }
          }
          const verifyFailures = (this.leadFailureCounts.get(lead.id) ?? 0) + 1
          this.leadFailureCounts.set(lead.id, verifyFailures)
          if (verifyFailures >= 2) {
            this.store.updateLeadStatus(lead.id, 'read')
            this.leadFailureCounts.delete(lead.id)
            rejectedCount++
            this.log(`⚠️ Bỏ qua "${lead.authorName}" sau ${verifyFailures} lần lỗi thẩm định AI: ${verdict.error}`)
            continue
          }
          this.log(`⚠️ Lỗi AI thẩm định "${lead.authorName}" (lần ${verifyFailures}/2): ${verdict.error}`)
          return { status: 'error', rejectedCount }
        }
        this.leadFailureCounts.delete(lead.id)

        const priorFailed = this.store.getAiVerdicts().find((v) => v.leadId === lead.id && v.outcome === 'failed')
        const verdictData = {
          leadId: lead.id,
          authorName: cleanAuthorName,
          authorUrl: lead.authorUrl,
          postUrl: lead.postUrl,
          contentSnippet: lead.content.slice(0, 500),
          isJobSeeker: verdict.isJobSeeker,
          pronoun: verdict.pronoun,
          reason: verdict.reason,
          message: verdict.message,
          accountUsername: account.username,
          outcome: verdict.isJobSeeker && verdict.message ? 'pending' : 'rejected',
        } as const
        const verdictRecord = priorFailed
          ? this.store.updateAiVerdict(priorFailed.id, verdictData)!
          : this.store.addAiVerdict(verdictData)
        this.pushEvent('ai:verdict', verdictRecord)

        if (!verdict.isJobSeeker || !verdict.message) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          if (userKey) this.claimedUserKeys.delete(userKey)
          if (postKey) this.claimedPostKeys.delete(postKey)
          rejectedCount++
          this.log(
            `⏭️ AI loại "${lead.authorName}" (${verdict.reason || 'Không phải ứng viên tìm việc'}) -> chuyển sang người tiếp.`,
          )
          continue
        }

        return {
          status: 'ready',
          lead,
          message: verdict.message,
          pronoun: verdict.pronoun || 'anh/chị',
          verdictId: verdictRecord.id,
          rejectedCount,
        }
      } catch (err) {
        this.claimedLeadIds.delete(lead.id)
        if (userKey) this.claimedUserKeys.delete(userKey)
        if (postKey) this.claimedPostKeys.delete(postKey)
        throw err
      }
    }
    return { status: 'empty', rejectedCount }
  }

  async runBatch(): Promise<{ sent: number; rejected: number; idle: boolean; error: number }> {
    const config = this.store.getAiConfig()
    const desiredConcurrency =
      config.outreachAccountId && config.outreachAccountId !== 'rotate'
        ? 1
        : Math.max(1, Math.min(5, Math.floor(config.maxConcurrentOutreach ?? 1)))
    const accounts = this.pickOutreachAccounts(config, desiredConcurrency)
    if (accounts.length === 0) {
      this.log(
        `⏳ Chưa có nick Facebook chính sẵn sàng (đang bận, đang giãn cách nghỉ giữa các lượt, hết giới hạn ngày hoặc giới hạn 24h).`,
      )
      return { sent: 0, rejected: 0, idle: true, error: 0 }
    }

    if (!this.hasUnclaimedNewLeads()) {
      this.log('ℹ️ Chưa có ứng viên mới từ tab "Săn UV Facebook". Sẽ tự kiểm tra lại...')
      return { sent: 0, rejected: 0, idle: true, error: 0 }
    }

    if (accounts.length > 1) {
      this.log(
        `⚡ Chạy song song ${accounts.length} luồng nick chính (mỗi nick nhắn ngẫu nhiên 1–3 người/lượt): ${accounts.map((a) => a.username).join(', ')}`,
      )
    }

    for (const account of accounts) {
      this.inFlightOutreachAccounts.add(account.id)
    }

    const turnResults = await Promise.all(
      accounts.map(async (account) => {
        try {
          return await this.runOutreachAccountTurn(account, config)
        } finally {
          this.inFlightOutreachAccounts.delete(account.id)
          this.accountLastSessionEndedAt.set(account.id, Date.now())
        }
      }),
    )

    return {
      sent: turnResults.reduce((sum, r) => sum + r.sent, 0),
      rejected: turnResults.reduce((sum, r) => sum + r.rejected, 0),
      idle: turnResults.every((r) => r.idle),
      error: turnResults.reduce((sum, r) => sum + r.error, 0),
    }
  }

  private async runOutreachAccountTurn(
    account: SocialAccount,
    config: AiConfig,
  ): Promise<{ sent: number; rejected: number; idle: boolean; error: number }> {
    let sent = 0
    let rejected = 0
    let error = 0

    const firstCandidate = await this.claimAndVerifyNextLead(account, config)
    if (firstCandidate.status !== 'ready') {
      rejected += firstCandidate.rejectedCount
      if (firstCandidate.status === 'quota_exhausted') {
        this.stopOutreach()
        return { sent, rejected, idle: false, error: 1 }
      }
      if (firstCandidate.status === 'error') error += 1
      return { sent, rejected, idle: firstCandidate.status === 'empty' && rejected === 0, error }
    }

    const firstIsAnonymous = isAnonymousLead(firstCandidate.lead.authorName, firstCandidate.lead.authorUrl)
    const firstUserKey = firstIsAnonymous ? null : normalizeFacebookProfileLink(firstCandidate.lead.authorUrl)
    const firstPostKey = firstIsAnonymous ? normalizeFacebookPostDedupKey(firstCandidate.lead.postUrl) : null
    const releaseFirstCandidate = () => {
      this.claimedLeadIds.delete(firstCandidate.lead.id)
      if (firstUserKey) this.claimedUserKeys.delete(firstUserKey)
      if (firstPostKey) this.claimedPostKeys.delete(firstPostKey)
    }

    const session = await this.createManagedSession(account.id)
    if (!session) {
      this.finishVerdict(firstCandidate.verdictId, 'failed', 'Đang chờ profile rảnh; lead được giữ lại để thử tiếp')
      releaseFirstCandidate()
      return { sent: 0, rejected, idle: false, error: 1 }
    }

    const { context, page } = session
    let accountCheckpointed = false
    try {
      const homeState = await this.warmUpFacebookHome(page, account)
      if (homeState === 'checkpoint') {
        accountCheckpointed = true
        this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        this.finishVerdict(firstCandidate.verdictId, 'failed', 'Tài khoản CHECKPOINT')
        releaseFirstCandidate()
        return { sent: 0, rejected, idle: false, error: 1 }
      }

      const turnBudget = pickTurnMessageBudget()
      let currentCandidate:
        | { lead: ReturnType<StoreService['getLeads']>[number]; message: string; pronoun: string; verdictId: string }
        | null = firstCandidate

      while (currentCandidate && sent < turnBudget && this.isOutreachRunning()) {
        const candidate = currentCandidate
        currentCandidate = null

        let outcome: 'sent' | 'friend_requested' | 'deferred' | 'rejected' | 'error' | 'stop_account' | 'checkpoint' = 'rejected'
        const candidateIsAnonymous = isAnonymousLead(candidate.lead.authorName, candidate.lead.authorUrl)
        const candidateUserKey = candidateIsAnonymous ? null : normalizeFacebookProfileLink(candidate.lead.authorUrl)
        const candidatePostKey = candidateIsAnonymous ? normalizeFacebookPostDedupKey(candidate.lead.postUrl) : null
        try {
          outcome = await this.executeOutreachOnOpenPage(
            page,
            account,
            candidate.lead,
            candidate.message,
            candidate.pronoun,
            candidate.verdictId,
            config,
          )
        } finally {
          this.claimedLeadIds.delete(candidate.lead.id)
          if (candidateUserKey) this.claimedUserKeys.delete(candidateUserKey)
          if (candidatePostKey) this.claimedPostKeys.delete(candidatePostKey)
        }

        if (outcome === 'sent') {
          sent += 1
          this.accountLastOutreachAt.set(account.id, Date.now())
          const maxPerDay = config.maxOutreachPerDay ?? 10
          const sentToday = this.store.getAccountDailyStats(account.id).outreachToday ?? 0
          if (sent >= turnBudget || sentToday >= maxPerDay || !this.isOutreachRunning()) {
            break
          }
          await this.browseLikeHumanAfterChat(page, account.username, config.browseAfterOutreachSeconds ?? 50)
          if (!this.isOutreachRunning()) break

          const nextCandidate = await this.claimAndVerifyNextLead(account, config)
          if (nextCandidate.status === 'ready') {
            rejected += nextCandidate.rejectedCount
            currentCandidate = nextCandidate
            this.log(
              `🔄 [${account.username}] Tiếp tục nhắn ứng viên thứ ${sent + 1}/${turnBudget} trong cùng phiên rồi đổi nick khác...`,
            )
          } else {
            rejected += nextCandidate.rejectedCount
            if (nextCandidate.status === 'quota_exhausted') {
              this.stopOutreach()
              break
            }
            if (nextCandidate.status === 'error') error += 1
            break
          }
        } else if (outcome === 'checkpoint') {
          accountCheckpointed = true
          error += 1
          break
        } else if (outcome === 'stop_account') {
          rejected += 1
          break
        } else if (outcome === 'error') {
          error += 1
          break
        } else {
          if (outcome === 'rejected') rejected += 1
          const nextCandidate = await this.claimAndVerifyNextLead(account, config)
          if (nextCandidate.status === 'ready') {
            rejected += nextCandidate.rejectedCount
            currentCandidate = nextCandidate
          } else {
            rejected += nextCandidate.rejectedCount
            if (nextCandidate.status === 'quota_exhausted') {
              this.stopOutreach()
              break
            }
            if (nextCandidate.status === 'error') error += 1
            break
          }
        }
      }

      if (sent > 0) {
        await this.browseLikeHumanAfterChat(page, account.username, Math.min(35, config.browseAfterOutreachSeconds ?? 50))
        this.log(`✅ [${account.username}] Đã xong lượt (${sent} người) -> đóng trình duyệt & nhường lượt cho tài khoản chính khác.`)
      }
      return { sent, rejected, idle: false, error }
    } finally {
      if (!accountCheckpointed && !page.isClosed()) {
        const latestCookies = await context.cookies().catch(() => [])
        if (latestCookies.length > 0) {
          this.store.updateAccountCookie(account.id, JSON.stringify(latestCookies))
        }
      }
      await context.close().catch(() => {})
    }
  }

  private pickOutreachCommentText(
    config: AiConfig,
    pronoun: string,
    fallbackMessage: string,
    isAnonymous = false,
  ): string {
    return formatOutreachCommentText(config.outreachCommentTemplates, pronoun, fallbackMessage, { isAnonymous })
  }

  /**
   * Finds the genuine public comment composer textbox on a Facebook post page,
   * strictly excluding Messenger chat popups, post creation boxes, and search bars.
   */
  private async findPostCommentInput(page: Page) {
    const directSelectors = [
      'div[role="textbox"][contenteditable="true"][aria-label*="Viết bình luận" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Bình luận dưới tên" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Write a comment" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Write a public comment" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Comment as" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Viết câu trả lời" i]',
      'div[role="textbox"][contenteditable="true"][aria-placeholder*="Viết bình luận" i]',
      'div[role="textbox"][contenteditable="true"][aria-placeholder*="Write a comment" i]',
    ]
    const vp = page.viewportSize() ?? { width: 1280, height: 800 }

    const isInsideFloatingChatDock = async (loc: ReturnType<Page['locator']>): Promise<boolean> => {
      const box = await loc.boundingBox().catch(() => null)
      if (!box || box.width < 60 || box.height < 14) return true
      // Ignore bottom-right floating Messenger chat popups
      return box.y > vp.height * 0.65 && box.x > vp.width * 0.62 && box.width < 380
    }

    for (const selector of directSelectors) {
      const candidates = page.locator(selector)
      const count = await candidates.count().catch(() => 0)
      for (let i = 0; i < count; i++) {
        const loc = candidates.nth(i)
        if (!(await loc.isVisible({ timeout: 350 }).catch(() => false))) continue
        const label = ((await loc.getAttribute('aria-label').catch(() => '')) || '').trim()
        const placeholder = ((await loc.getAttribute('aria-placeholder').catch(() => '')) || '').trim()
        if (!isPostCommentComposerLabel(label, placeholder)) continue
        if (await isInsideFloatingChatDock(loc)) continue
        return loc
      }
    }

    const allTextboxes = page.locator('div[role="textbox"][contenteditable="true"]')
    const total = await allTextboxes.count().catch(() => 0)
    for (let i = 0; i < total; i++) {
      const loc = allTextboxes.nth(i)
      if (!(await loc.isVisible({ timeout: 300 }).catch(() => false))) continue
      const label = ((await loc.getAttribute('aria-label').catch(() => '')) || '').trim()
      const placeholder = ((await loc.getAttribute('aria-placeholder').catch(() => '')) || '').trim()
      if (!isPostCommentComposerLabel(label, placeholder)) continue
      if (await isInsideFloatingChatDock(loc)) continue
      return loc
    }
    return null
  }

  private async detectCommentsDisabled(page: Page): Promise<boolean> {
    return page
      .evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase()
        return (
          text.includes('đã tắt tính năng bình luận') ||
          text.includes('tính năng bình luận đã bị tắt') ||
          text.includes('commenting has been turned off') ||
          text.includes('comments have been turned off') ||
          text.includes('bạn tạm thời bị chặn bình luận')
        )
      })
      .catch(() => false)
  }

  /**
   * Opens the comment input naturally (clicking the "Bình luận / Comment" action button
   * if the composer is collapsed), types the comment like a human, submits via Enter
   * (with Submit-button fallback), and verifies the textbox cleared before reporting success.
   */
  private async openAndSubmitPostComment(
    page: Page,
    commentText: string,
  ): Promise<'sent' | 'comments_disabled' | 'not_found'> {
    await this.closeOpenChatPopups(page)
    await page.mouse.wheel(0, randomInt(220, 420)).catch(() => {})
    await sleep(randomInt(1200, 2100))

    if (await this.detectCommentsDisabled(page)) {
      return 'comments_disabled'
    }

    let cmtBox = await this.findPostCommentInput(page)

    if (!cmtBox) {
      const commentActionSelectors = [
        'div[role="button"][aria-label="Viết bình luận"]',
        'div[role="button"][aria-label="Leave a comment"]',
        'div[role="button"][aria-label="Bình luận"]',
        'div[role="button"][aria-label="Comment"]',
      ]
      let clickedAction = false
      for (const sel of commentActionSelectors) {
        const btn = page.locator(sel).first()
        if (await btn.isVisible({ timeout: 500 }).catch(() => false)) {
          if (await humanClick(btn)) {
            clickedAction = true
            break
          }
        }
      }
      if (!clickedAction) {
        const textBtn = page
          .locator('div[role="button"]')
          .filter({ hasText: /^\s*(?:Bình luận|Comment)\s*$/i })
          .first()
        if (await textBtn.isVisible({ timeout: 800 }).catch(() => false)) {
          clickedAction = await humanClick(textBtn)
        }
      }
      if (clickedAction) {
        await sleep(randomInt(1400, 2300))
        cmtBox = await this.findPostCommentInput(page)
      }
    }

    if (!cmtBox) {
      await page.mouse.wheel(0, randomInt(320, 520)).catch(() => {})
      await sleep(randomInt(1100, 1800))
      cmtBox = await this.findPostCommentInput(page)
    }

    if (!cmtBox) return 'not_found'

    await cmtBox.scrollIntoViewIfNeeded().catch(() => {})
    await sleep(randomInt(350, 700))
    if (!(await humanClick(cmtBox))) return 'not_found'

    await sleep(randomInt(450, 900))
    await humanType(page, commentText)
    await humanPauseBeforeSend(commentText.length)
    await page.keyboard.press('Enter')
    await sleep(randomInt(1800, 2700))

    const remainingText = ((await cmtBox.innerText().catch(() => '')) || '').trim()
    const headProbe = commentText.slice(0, 12).toLowerCase()
    if (remainingText.length >= 6 && remainingText.toLowerCase().includes(headProbe)) {
      const submitBtn = page
        .locator(
          '#focused-state-composer-submit, div[role="button"][aria-label="Bình luận"], div[role="button"][aria-label="Comment"], div[role="button"][aria-label="Gửi bình luận"]',
        )
        .last()
      if (await submitBtn.isVisible({ timeout: 800 }).catch(() => false)) {
        await humanClick(submitBtn).catch(() => {})
        await sleep(randomInt(1800, 2600))
      }
    }

    const afterSubmitText = ((await cmtBox.innerText().catch(() => '')) || '').trim()
    if (afterSubmitText.length >= 6 && afterSubmitText.toLowerCase().includes(headProbe)) {
      return 'not_found'
    }
    return 'sent'
  }

  /**
   * Finds the primary "Tham gia nhóm / Join group" button for the current group page/post
   * (strictly ignoring small "Tham gia" buttons inside suggested-group sidebars).
   */
  private async findPrimaryGroupJoinButton(page: Page) {
    const candidates = page
      .locator('div[role="button"], a[role="button"], button')
      .filter({ hasText: /^\s*(?:Tham gia nhóm|Join group|Tham gia|Join)\s*$/i })
    const count = Math.min(12, await candidates.count().catch(() => 0))
    const vp = page.viewportSize() ?? { width: 1280, height: 800 }

    let exactFullMatch: ReturnType<Page['locator']> | null = null
    let fallbackMainBtn: ReturnType<Page['locator']> | null = null

    for (let i = 0; i < count; i++) {
      const loc = candidates.nth(i)
      if (!(await loc.isVisible({ timeout: 300 }).catch(() => false))) continue
      const box = await loc.boundingBox().catch(() => null)
      if (!box || box.width < 64 || box.height < 26) continue
      // Ignore top nav bar and narrow right-hand suggested-groups sidebar
      if (box.y < 70 || box.y > 760) continue
      if (box.x > vp.width * 0.78 && box.width < 115) continue
      const text = ((await loc.innerText().catch(() => '')) || '').trim()
      if (/^(?:tham gia nhóm|join group)$/i.test(text)) {
        exactFullMatch = loc
        break
      }
      if (!fallbackMainBtn && box.y <= 580) {
        fallbackMainBtn = loc
      }
    }
    return exactFullMatch || fallbackMainBtn
  }

  private async detectGroupMembershipState(page: Page): Promise<'joined' | 'pending' | 'not_joined'> {
    const hasJoinedBtn = await page
      .locator('div[role="button"], button')
      .filter({ hasText: /^\s*(?:Đã tham gia|Joined)\s*$/i })
      .first()
      .isVisible({ timeout: 600 })
      .catch(() => false)
    if (hasJoinedBtn) return 'joined'

    const hasPendingBtn = await page
      .locator('div[role="button"], button')
      .filter({ hasText: /^\s*(?:Hủy yêu cầu|Cancel request|Đang chờ|Pending)\s*$/i })
      .first()
      .isVisible({ timeout: 600 })
      .catch(() => false)
    if (hasPendingBtn) return 'pending'

    const bodyPending = await page
      .evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase()
        return (
          text.includes('yêu cầu tham gia của bạn đang chờ phê duyệt') ||
          text.includes('đang chờ quản trị viên phê duyệt') ||
          text.includes('your request to join is pending') ||
          text.includes('membership is pending')
        )
      })
      .catch(() => false)
    if (bodyPending) return 'pending'

    return 'not_joined'
  }

  /**
   * Naturally handles Facebook's group membership questions / rules modal if one pops up
   * after clicking "Tham gia nhóm / Join group" (human typing + rules agreement + Submit).
   */
  private async handleGroupJoinModalNaturally(page: Page): Promise<void> {
    const dialog = page.locator('div[role="dialog"]').last()
    if (!(await dialog.isVisible({ timeout: 1400 }).catch(() => false))) return

    const dialogText = ((await dialog.innerText().catch(() => '')) || '').toLowerCase()
    const isJoinDialog =
      dialogText.includes('câu hỏi') ||
      dialogText.includes('quy tắc nhóm') ||
      dialogText.includes('trả lời') ||
      dialogText.includes('answer questions') ||
      dialogText.includes('group rules') ||
      dialogText.includes('đồng ý với quy tắc')
    if (!isJoinDialog) return

    await sleep(randomInt(1200, 2200))

    // 1. Agree to group rules checkbox if present
    const agreeCheckbox = dialog
      .locator('input[type="checkbox"], div[role="checkbox"]')
      .first()
    if (await agreeCheckbox.isVisible({ timeout: 500 }).catch(() => false)) {
      const checked =
        (await agreeCheckbox.getAttribute('aria-checked').catch(() => '')) === 'true' ||
        (await agreeCheckbox.isChecked().catch(() => false))
      if (!checked) {
        await humanClick(agreeCheckbox).catch(() => {})
        await sleep(randomInt(600, 1100))
      }
    }

    // 2. Answer short open-text questions naturally if required
    const answerPool = [
      'Mình muốn tham khảo thông tin việc làm quanh khu vực ạ',
      'Mình ở gần khu vực này muốn tìm hiểu thêm thông tin việc làm ạ',
      'Mình cam kết tuân thủ quy định của nhóm ạ',
    ]
    const textareas = dialog.locator('textarea, input[type="text"]')
    const taCount = Math.min(3, await textareas.count().catch(() => 0))
    for (let i = 0; i < taCount; i++) {
      const field = textareas.nth(i)
      if (!(await field.isVisible({ timeout: 400 }).catch(() => false))) continue
      if (await humanClick(field)) {
        await sleep(randomInt(400, 800))
        const answer = answerPool[i % answerPool.length]
        await humanType(page, answer)
        await sleep(randomInt(600, 1200))
      }
    }

    // 3. Select first radio choice for multiple-choice questions if any
    const radios = dialog.locator('div[role="radio"], input[type="radio"]')
    if ((await radios.count().catch(() => 0)) > 0) {
      const firstRadio = radios.first()
      if (await firstRadio.isVisible({ timeout: 400 }).catch(() => false)) {
        await humanClick(firstRadio).catch(() => {})
        await sleep(randomInt(500, 950))
      }
    }

    // 4. Submit answers with natural pause
    const submitBtn = dialog
      .locator('div[role="button"], button')
      .filter({ hasText: /^\s*(?:Gửi|Submit|Gửi câu trả lời)\s*$/i })
      .last()
    if (await submitBtn.isVisible({ timeout: 800 }).catch(() => false)) {
      await sleep(randomInt(900, 1700))
      await humanClick(submitBtn).catch(() => {})
      await sleep(randomInt(2200, 3400))
    }
  }

  /**
   * When a main account cannot see the comment box on a group post because it has not
   * joined the group yet, visits the group naturally, reads briefly, clicks "Tham gia nhóm"
   * like a real human (respecting daily/interval safety caps), and reports whether the
   * account joined immediately (auto-approved) or is awaiting admin approval.
   */
  private async tryJoinGroupNaturallyForComment(
    page: Page,
    account: SocialAccount,
    postUrl: string,
  ): Promise<'joined' | 'pending_approval' | 'already_member' | 'rate_limited' | 'not_needed' | 'checkpoint'> {
    const groupRootUrl = extractGroupRootUrlFromPostUrl(postUrl)
    if (!groupRootUrl) return 'not_needed'

    const initialState = await this.detectGroupMembershipState(page)
    if (initialState === 'pending') return 'pending_approval'
    if (initialState === 'joined') return 'already_member'

    let joinBtn = await this.findPrimaryGroupJoinButton(page)
    if (!joinBtn) {
      // Open the group's main page naturally to inspect membership & find the Join button
      await page.goto(groupRootUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await sleep(randomInt(2200, 3600))
      if (await checkLoginScreen(page)) return 'checkpoint'
      await this.checkSecurityWarningPopup(page, account)

      const groupPageState = await this.detectGroupMembershipState(page)
      if (groupPageState === 'pending') return 'pending_approval'
      if (groupPageState === 'joined') return 'already_member'

      // Browse the group intro / top posts briefly like a real user before joining
      const vp = page.viewportSize() ?? { width: 1280, height: 800 }
      await humanMoveTo(page, randomInt(260, Math.round(vp.width * 0.65)), randomInt(190, 420)).catch(() => {})
      await page.mouse.wheel(0, randomInt(220, 460)).catch(() => {})
      await sleep(randomInt(1800, 3100))
      await humanScrollUpToTop(page)
      await sleep(randomInt(1000, 1800))

      joinBtn = await this.findPrimaryGroupJoinButton(page)
      if (!joinBtn) return 'not_needed'
    }

    const dailyStats = this.store.getAccountDailyStats(account.id)
    const joinGate = canAccountJoinGroupNow(dailyStats, Date.now(), account.id)
    if (!joinGate.allowed) {
      this.log(`🛡️ [${account.username}] Chưa bấm tham gia nhóm mới để bình luận: ${joinGate.reason}`)
      return 'rate_limited'
    }

    this.log(`👥 [${account.username}] Nick chính chưa vào nhóm -> đang thao tác tham gia nhóm tự nhiên để bình luận bài ẩn danh...`)
    await sleep(randomInt(900, 1700))
    if (!(await humanClick(joinBtn))) {
      return 'not_needed'
    }
    await sleep(randomInt(2400, 4000))
    await this.handleGroupJoinModalNaturally(page)
    if (await checkLoginScreen(page)) return 'checkpoint'
    await this.checkSecurityWarningPopup(page, account)
    this.store.incrementAccountDailyGroupJoin(account.id)

    const postJoinState = await this.detectGroupMembershipState(page)
    if (postJoinState === 'pending') {
      this.log(`⏳ [${account.username}] Đã gửi yêu cầu tham gia nhóm (đang chờ quản trị viên duyệt).`)
      return 'pending_approval'
    }

    // Brief human pause scrolling inside the newly joined group before navigating back to comment
    await page.mouse.wheel(0, randomInt(180, 360)).catch(() => {})
    await sleep(randomInt(2000, 3400))
    this.log(`✅ [${account.username}] Đã tham gia nhóm thành công -> quay lại bài viết để bình luận!`)
    return 'joined'
  }

  /**
   * Finds the actual Messenger chat composer textbox (popup on regular/locked profile or /messages/t/),
   * strictly excluding wall comment/post composer boxes so outreach never posts
   * a private DM text onto a public comment box.
   */
  private async findMessengerChatInput(page: Page) {
    const directSelectors = [
      'div[role="textbox"][contenteditable="true"][aria-label="Tin nhắn"]',
      'div[role="textbox"][contenteditable="true"][aria-label="Nhắn tin"]',
      'div[role="textbox"][contenteditable="true"][aria-label="Message"]',
      'div[role="textbox"][contenteditable="true"][aria-label="Aa"]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Tin nhắn" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Nhắn tin" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Message" i]',
      'div[role="textbox"][contenteditable="true"][aria-placeholder="Aa"]',
      'div[aria-label*="Tin nhắn" i] div[role="textbox"][contenteditable="true"]',
      'div[aria-label*="Cuộc trò chuyện" i] div[role="textbox"][contenteditable="true"]',
      'div[aria-label*="Conversation" i] div[role="textbox"][contenteditable="true"]',
      'div[aria-label*="Chat" i] div[role="textbox"][contenteditable="true"]',
    ]
    const excludedLabel =
      /bình luận|comment|trả lời công khai|viết gì đó|bạn đang nghĩ|what's on your mind|write something|search|tìm kiếm|bài viết|tạo bài|create a post/i

    for (const selector of directSelectors) {
      const candidates = page.locator(selector)
      const count = await candidates.count().catch(() => 0)
      for (let i = count - 1; i >= 0; i--) {
        const loc = candidates.nth(i)
        if (!(await loc.isVisible({ timeout: 400 }).catch(() => false))) continue
        const label = ((await loc.getAttribute('aria-label').catch(() => '')) || '').trim()
        const placeholder = ((await loc.getAttribute('aria-placeholder').catch(() => '')) || '').trim()
        if ((label && excludedLabel.test(label)) || (placeholder && excludedLabel.test(placeholder))) continue
        return loc
      }
    }

    // Geometric fallback for bottom-right floating Messenger chat popup (or full /messages/t/ page)
    const vp = page.viewportSize() ?? { width: 1280, height: 800 }
    const isFullMessengerPage = page.url().includes('/messages/')
    const allTextboxes = page.locator('div[role="textbox"][contenteditable="true"]')
    const total = await allTextboxes.count().catch(() => 0)
    for (let i = total - 1; i >= 0; i--) {
      const loc = allTextboxes.nth(i)
      if (!(await loc.isVisible({ timeout: 300 }).catch(() => false))) continue
      const label = ((await loc.getAttribute('aria-label').catch(() => '')) || '').trim()
      const placeholder = ((await loc.getAttribute('aria-placeholder').catch(() => '')) || '').trim()
      if ((label && excludedLabel.test(label)) || (placeholder && excludedLabel.test(placeholder))) continue
      if (isMessengerComposerLabel(label, placeholder)) return loc
      const box = await loc.boundingBox().catch(() => null)
      if (!box || box.width < 60 || box.height < 14) continue
      // Inside full Messenger page or inside bottom-right chat popup dock
      if (isFullMessengerPage && box.y > vp.height * 0.55) return loc
      if (box.y > vp.height * 0.58 && box.x > vp.width * 0.42 && box.width < 460) {
        return loc
      }
    }
    return null
  }

  /** Polls up to `timeoutMs` for the Messenger chat input after clicking "Nhắn tin" (handles slow E2EE / locked profiles). */
  private async waitForMessengerChatInput(page: Page, account: SocialAccount, timeoutMs = 7500) {
    const deadline = Date.now() + timeoutMs
    let checkedPin = false
    while (Date.now() < deadline && !page.isClosed()) {
      if (!checkedPin && page.url().includes('/messages/')) {
        checkedPin = true
        await recoverMessengerHistory(page, account.messengerPin)
      }
      const found = await this.findMessengerChatInput(page)
      if (found) return found
      if (await this.detectDmPendingLimitReached(page)) return null
      // Handle intermediate prompt buttons inside a fresh chat popup if Facebook displays one
      const startChatBtn = page
        .locator('div[role="dialog"] div[role="button"], div[aria-label*="Tin nhắn" i] div[role="button"]')
        .filter({ hasText: /^(?:Bắt đầu|Get started|Gửi tin nhắn|Continue|Tiếp tục)$/i })
        .last()
      if (await startChatBtn.isVisible({ timeout: 250 }).catch(() => false)) {
        await humanClick(startChatBtn).catch(() => {})
        await sleep(randomInt(900, 1500))
        continue
      }
      await sleep(700)
    }
    return null
  }

  private async detectDmPendingLimitReached(page: Page): Promise<boolean> {
    return page
      .evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase()
        return (
          text.includes('đạt giới hạn về số tin nhắn đang chờ') ||
          text.includes('số yêu cầu bạn có thể gửi trong 24 giờ') ||
          text.includes('reached the limit') ||
          text.includes('pending message') ||
          text.includes('limit on message requests') ||
          text.includes('bạn không thể gửi thêm tin nhắn đang chờ')
        )
      })
      .catch(() => false)
  }

  private async executeOutreachOnOpenPage(
    page: Page,
    account: SocialAccount,
    lead: ReturnType<StoreService['getLeads']>[number],
    message: string,
    pronoun: string,
    verdictId: string,
    config: AiConfig,
  ): Promise<'sent' | 'friend_requested' | 'deferred' | 'rejected' | 'error' | 'stop_account' | 'checkpoint'> {
    const mode = config.outreachMode || 'dm_and_friend'
    const cleanAuthorName = cleanLeadAuthorName(lead.authorName) || lead.authorName
    const isAnonymous = isAnonymousLead(cleanAuthorName, lead.authorUrl)
    let sentVia: 'dm' | 'comment' | null = null

    try {
      let sent = false
      let hitDmLimit = false
      let friendRequested = false
      let friendRequestOnlyPending = false

      if (isAnonymous) {
        this.log(
          `👤 [${account.username}] Ứng viên "${cleanAuthorName}" đăng bài ẩn danh -> mở thẳng bài viết để bình luận mời ib / zl...`,
        )
      } else if (lead.authorUrl && lead.authorUrl.includes('facebook.com')) {
        // Với ứng viên bình luận dưới bài HR / bài người khác đã có link cá nhân hợp lệ:
        // vào thẳng trang cá nhân đọc tự nhiên rồi nhắn tin (khỏi tốn 5-7s mở lại bài HR 50 bình luận bị ẩn!)
        const skipHrPostVisit = isCommentLeadFromOtherPost(lead.id) && Boolean(resolvePersonalProfileUrl(lead.authorUrl))
        const navState = await this.visitPostAndOpenAuthorProfile(
          page,
          account,
          lead.postUrl,
          lead.authorUrl,
          cleanAuthorName,
          skipHrPostVisit,
        )
        if (navState === 'checkpoint') {
          this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
          this.store.updateAccountStatus(account.id, 'CHECKPOINT')
          return 'checkpoint'
        }

        await this.readProfileNaturally(page)

        const isAlreadyFriend = await page
          .locator('div[role="button"], a[role="button"]')
          .filter({ hasText: /^Bạn bè$|^Friends$/i })
          .first()
          .isVisible({ timeout: 1500 })
          .catch(() => false)

        const allowSendDm = mode === 'dm_and_friend' || (mode === 'dm_friends_only' && isAlreadyFriend)

        const trySendFriendRequest = async (): Promise<boolean> => {
          if (isAlreadyFriend) return true
          const latestAcc = this.store.getAiAccounts().find((a) => a.id === account.id)
          if (latestAcc?.friendRequestLimitedUntil && latestAcc.friendRequestLimitedUntil > Date.now()) {
            this.log(`🛡️ [${account.username}] Đang tạm ngưng Kết bạn 24h -> bỏ qua bước Kết bạn, vẫn nhắn tin bình thường.`)
            return false
          }
          const addFriendBtn = page
            .locator('div[role="button"], a[role="button"]')
            .filter({ hasText: /^Thêm bạn bè$|^Add friend$/i })
            .first()
          if (await humanClick(addFriendBtn)) {
            friendRequested = true
            await sleep(randomInt(2200, 3800))
            if (await this.checkSecurityWarningPopup(page, account)) {
              return false
            }
            this.log(`🤝 [${account.username}] Đã gửi lời mời kết bạn tới "${lead.authorName}"`)
          }
          return true
        }

        if (mode !== 'dm_and_friend') {
          await trySendFriendRequest()
          if (friendRequested && allowSendDm) {
            await sleep(randomInt(5500, 9500))
          }
        }

        if (allowSendDm) {
          await this.closeOpenChatPopups(page)
          const msgBtn = await this.findProfileMessageButton(page)

          if (msgBtn && (await humanClick(msgBtn))) {
            await sleep(randomInt(1800, 3200))
            const chatInput = await this.waitForMessengerChatInput(page, account, 7500)
            if (chatInput && (await humanClick(chatInput))) {
              await sleep(randomInt(500, 1050))
              await humanType(page, message)
              await humanPauseBeforeSend(message.length)
              await page.keyboard.press('Enter')
              await sleep(randomInt(2000, 3200))

              if (await this.detectDmPendingLimitReached(page)) {
                hitDmLimit = true
                this.store.markAiAccountDmLimited(account.id, 24)
                this.pushEvent('ai:data_updated', {})
                this.log(
                  `🚫 [${account.username}] Facebook báo chạm giới hạn Tin nhắn chờ 24h sau khi gửi -> Tạm nghỉ DM nick này 24h & giữ ứng viên cho nick khác!`,
                )
              } else {
                sent = true
                sentVia = 'dm'
                this.store.recordGlobalAiSentText(message)
                const currentThreadKey = normalizeThreadKey(page.url())
                if (currentThreadKey.includes('/messages/t/')) {
                  this.store.recordAiSentText(currentThreadKey, message)
                  this.store.upsertAiInboxItem({
                    threadKey: currentThreadKey,
                    threadUrl: page.url().split('?')[0],
                    accountId: account.id,
                    accountUsername: account.displayName || account.username,
                    candidateName: cleanAuthorName,
                    lastMessage: message,
                    status: 'ai_replied',
                    updatedAt: Date.now(),
                    messages: [{ sender: 'me', text: message }],
                  })
                  this.pushEvent('ai:data_updated', {})
                }
                this.log(`✉️ [${account.username}] Đã nhắn tin mời việc cho "${cleanAuthorName}": "${message}"`)
                this.onOutreachSent?.(account.id)
                await this.closeOpenChatPopups(page)
              }
            } else {
              if (await this.detectDmPendingLimitReached(page)) {
                hitDmLimit = true
                this.store.markAiAccountDmLimited(account.id, 24)
                this.pushEvent('ai:data_updated', {})
                this.log(
                  `🚫 [${account.username}] Đã chạm giới hạn Tin nhắn chờ 24h của Facebook -> Tạm nghỉ DM nick này 24h & giữ nguyên ứng viên cho nick khác!`,
                )
              }
            }
          }
        } else if (mode === 'dm_friends_only' && friendRequested) {
          friendRequestOnlyPending = true
          this.log(
            `🤝 [${account.username}] Chế độ "Chỉ nhắn Bạn bè": đã gửi Kết bạn tới "${cleanAuthorName}" (chưa nhắn tin, không đánh dấu đã liên hệ).`,
          )
        }

        if (mode === 'dm_and_friend' && sent && !hitDmLimit && config.autoAddFriendBeforeMessage !== false) {
          await sleep(randomInt(5000, 9000))
          await trySendFriendRequest()
        }
      }

      if (hitDmLimit) {
        this.finishVerdict(
          verdictId,
          'failed',
          `Nick ${account.username} hết lượt Tin nhắn chờ 24h -> đã tạm nghỉ nick này 24h & chuyển sang nick khác`,
        )
        return 'stop_account'
      }

      if (friendRequestOnlyPending) {
        this.leadFailureCounts.delete(lead.id)
        this.store.updateLeadStatus(lead.id, 'read')
        this.finishVerdict(verdictId, 'pending', 'Đã gửi lời mời kết bạn (chờ đồng ý kết bạn rồi mới nhắn tin)')
        return 'friend_requested'
      }

      const isCommentFromOtherPost = isCommentLeadFromOtherPost(lead.id)
      let commentFailureReason = ''
      let deferReason: 'pending_approval' | 'rate_limited' | null = null
      if (!sent && !isCommentFromOtherPost && lead.postUrl && lead.postUrl.includes('facebook.com')) {
        if (this.store.isFacebookPostCommented(lead.postUrl)) {
          commentFailureReason = 'Bài viết này đã từng bình luận mời việc trước đó (tránh lặp)'
          this.log(`⏭️ [${account.username}] Bỏ qua bình luận bài "${cleanAuthorName}" vì đã từng bình luận bài này rồi.`)
        } else {
          await page.goto(lead.postUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
          await sleep(randomInt(2200, 3600))

          if (await checkLoginScreen(page)) {
            this.store.updateAccountStatus(account.id, 'CHECKPOINT')
            return 'checkpoint'
          }
          await this.checkSecurityWarningPopup(page, account)

          const commentText = this.pickOutreachCommentText(config, pronoun, message, isAnonymous)
          let commentOutcome = await this.openAndSubmitPostComment(page, commentText)

          // Nếu chưa thấy ô bình luận trên bài viết trong nhóm -> kiểm tra nick chính đã vào nhóm chưa;
          // nếu chưa vào thì tham gia nhóm tự nhiên như người thật rồi quay lại bình luận ngay!
          if (commentOutcome === 'not_found' && extractGroupRootUrlFromPostUrl(lead.postUrl)) {
            const joinOutcome = await this.tryJoinGroupNaturallyForComment(page, account, lead.postUrl)
            if (joinOutcome === 'checkpoint') {
              this.store.updateAccountStatus(account.id, 'CHECKPOINT')
              return 'checkpoint'
            }
            if (joinOutcome === 'joined') {
              await page.goto(lead.postUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
              await sleep(randomInt(2400, 3800))
              if (await checkLoginScreen(page)) {
                this.store.updateAccountStatus(account.id, 'CHECKPOINT')
                return 'checkpoint'
              }
              await this.checkSecurityWarningPopup(page, account)
              commentOutcome = await this.openAndSubmitPostComment(page, commentText)
            } else if (joinOutcome === 'pending_approval') {
              deferReason = 'pending_approval'
              commentFailureReason = 'Đã gửi yêu cầu tham gia nhóm, đang chờ QTV duyệt nên chưa bình luận được ngay'
            } else if (joinOutcome === 'rate_limited') {
              deferReason = 'rate_limited'
              commentFailureReason = 'Nick chính đã đạt giới hạn an toàn vào nhóm lúc này (tạm nghỉ để giữ nick)'
            }
          }

          if (commentOutcome === 'sent') {
            sent = true
            sentVia = 'comment'
            this.log(
              `💬 [${account.username}] Đã bình luận mời việc${isAnonymous ? ' (bài ẩn danh)' : ''} cho "${cleanAuthorName}": "${commentText}"`,
            )
          } else if (commentOutcome === 'comments_disabled') {
            commentFailureReason = 'Bài viết đã tắt tính năng bình luận'
            this.log(`🔒 [${account.username}] Bài viết của "${cleanAuthorName}" đã tắt tính năng bình luận.`)
          } else if (!commentFailureReason) {
            commentFailureReason = 'Không tìm thấy hoặc không gửi được ô bình luận trên bài viết'
          }
        }
      }

      if (sent) {
        this.leadFailureCounts.delete(lead.id)
        this.clearLeadDeferState(lead.id)
        this.store.updateLeadStatus(lead.id, 'contacted')
        if (!isAnonymous && lead.authorUrl) {
          this.store.markFacebookUserContacted(lead.authorUrl)
        }
        if (sentVia === 'comment') {
          this.store.markFacebookPostCommented(lead.postUrl)
        }
        this.store.incrementAccountDailyOutreach(account.id)
        this.finishVerdict(verdictId, sentVia === 'comment' ? 'sent_comment' : 'sent_dm')
        return 'sent'
      } else if (deferReason) {
        const triedSet = this.leadDeferredAccounts.get(lead.id) ?? new Set<string>()
        triedSet.add(account.id)
        this.leadDeferredAccounts.set(lead.id, triedSet)

        const attemptsSoFar = this.leadDeferAttempts.get(lead.id) ?? 0
        const hasOtherUntriedActiveAccount = this.store
          .getAiAccounts()
          .some(
            (a) =>
              (a.platform || '').toUpperCase() === 'FACEBOOK' &&
              a.status === 'ACTIVE' &&
              !triedSet.has(a.id),
          )
        const dailyStats = this.store.getAccountDailyStats(account.id)
        const dailyCap = getDailyGroupJoinCapForAccount(account.id, dailyStats.dayKey)
        const plan = computeAnonymousLeadDeferPlan({
          reason: deferReason,
          attemptsSoFar,
          hasOtherUntriedActiveAccount,
          hitDailyJoinCap: (dailyStats.groupJoinsToday ?? 0) >= dailyCap,
        })

        if (plan.shouldDefer) {
          this.leadDeferAttempts.set(lead.id, attemptsSoFar + 1)
          if (plan.clearTriedAccounts) {
            this.leadDeferredAccounts.delete(lead.id)
          }
          if (plan.retryAfterMs > 0) {
            this.leadDeferredUntil.set(lead.id, Date.now() + plan.retryAfterMs)
          }
          const deferNote =
            plan.retryAfterMs > 0
              ? `${commentFailureReason} -> giữ lại để thử bình luận sau ~${Math.round(plan.retryAfterMs / 60_000)} phút (${attemptsSoFar + 1}/${MAX_ANONYMOUS_LEAD_DEFER_ATTEMPTS})`
              : `${commentFailureReason} -> giữ lại nhường nick chính khác đã vào nhóm bình luận (${attemptsSoFar + 1}/${MAX_ANONYMOUS_LEAD_DEFER_ATTEMPTS})`
          this.log(`⏳ [${account.username}] ${deferNote}`)
          this.finishVerdict(verdictId, 'failed', deferNote)
          return 'deferred'
        }

        this.clearLeadDeferState(lead.id)
        this.store.updateLeadStatus(lead.id, 'read')
        this.log(`⚠️ Bỏ qua "${lead.authorName}" sau ${attemptsSoFar} lần thử vào nhóm không bình luận được (${commentFailureReason}).`)
        this.finishVerdict(verdictId, 'failed', commentFailureReason)
        return 'rejected'
      } else {
        this.clearLeadDeferState(lead.id)
        this.store.updateLeadStatus(lead.id, 'read')
        const reason =
          commentFailureReason || 'Không mở được khung chat/bình luận (nút Nhắn tin bị ẩn hoặc bài của HR)'
        this.log(`⚠️ Không mở được khung chat hoặc bình luận cho "${lead.authorName}" (${reason}), chuyển sang người tiếp.`)
        this.finishVerdict(verdictId, 'failed', reason)
        return 'rejected'
      }
    } catch (err: any) {
      const failures = (this.leadFailureCounts.get(lead.id) ?? 0) + 1
      this.leadFailureCounts.set(lead.id, failures)
      const shortMsg = String(err?.message || err).split('\n')[0]
      this.finishVerdict(verdictId, 'failed', `Lỗi mạng (lần ${failures}/2): ${shortMsg}`)
      if (failures >= 2) {
        this.store.updateLeadStatus(lead.id, 'read')
        this.leadFailureCounts.delete(lead.id)
        this.log(`⚠️ Bỏ qua "${lead.authorName}" sau ${failures} lần lỗi mạng: ${shortMsg}`)
      } else {
        this.log(`⚠️ Lỗi mở trang "${lead.authorName}" (lần ${failures}/2), sẽ thử lại: ${shortMsg}`)
      }
      return 'error'
    }
  }
}
