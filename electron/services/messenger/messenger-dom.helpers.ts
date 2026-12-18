import { createHash } from 'crypto'
import type { Page } from 'playwright'
import type { SocialAccount, StoreService } from '../store.service'
import { humanClick, humanClickPoint, humanMoveTo, humanType, randomInt, sleep } from './human-browser.utils'

export interface SidebarThreadPreview {
  href: string
  label: string
  preview: string
  isUnread?: boolean
  ageDays?: number | null
  timeText?: string
  source?: 'unread' | 'recent_inbox' | 'message_request' | 'seen_followup'
}

const SIDEBAR_NOISE_LINE =
  /^(đoạn chat|chats?|chưa đọc|unread|tin nhắn chưa đọc\s*:?|unread messages?\s*:?|đang hoạt động|active now|tin nhắn mới|·)$/i

const SIDEBAR_TIMESTAMP_LINE =
  /^(?:\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y)|vừa xong|just now|hôm qua|yesterday|\d{1,2}:\d{2}(?:\s*(?:am|pm|sa|ch))?|\d{1,2}\s*(?:thg|tháng)\s*\d{1,2}(?:,?\s*\d{4})?|(?:t[2-7]|cn|th\s*[2-7]|mon|tue|wed|thu|fri|sat|sun))$/i

const SIDEBAR_INLINE_NOISE_PREFIX = /^(?:tin nhắn chưa đọc|unread messages?)\s*:\s*/i

/**
 * Estimates age in days from a Messenger sidebar timestamp token
 * (e.g., "12 phút", "3 giờ", "Hôm qua", "2 ngày", "1 tuần", "15 thg 12", "14:20").
 * Returns 0 for today (<24h), exact days for recent messages, or null if unrecognized.
 */
export function parseSidebarTimestampDays(rawTime?: string, referenceDate: Date = new Date()): number | null {
  const s = (rawTime || '').replace(/^[·•\s]+|[·•\s]+$/g, '').trim().toLowerCase()
  if (!s) return null

  if (/^(?:vừa xong|just now|\d{1,2}:\d{2}(?:\s*(?:am|pm|sa|ch))?)$/i.test(s)) return 0
  if (/^\d+\s*(?:giây|phút|phut|giờ|gio|tiếng|s|m|h|mins?|hrs?)$/i.test(s)) return 0
  if (/^(?:hôm qua|yesterday)$/i.test(s)) return 1

  const dayMatch = s.match(/^(\d+)\s*(?:ngày|ngay|d|days?)$/i)
  if (dayMatch) return parseInt(dayMatch[1], 10)

  const weekMatch = s.match(/^(\d+)\s*(?:tuần|tuan|w|weeks?)$/i)
  if (weekMatch) return parseInt(weekMatch[1], 10) * 7

  const monthMatch = s.match(/^(\d+)\s*(?:tháng|thang|months?)$/i)
  if (monthMatch) return parseInt(monthMatch[1], 10) * 30

  const yearMatch = s.match(/^(\d+)\s*(?:năm|nam|y|years?)$/i)
  if (yearMatch) return parseInt(yearMatch[1], 10) * 365

  // Weekday labels like "T2", "Th 4", "CN", "Mon", "Thu" represent a day within the last 1-6 days
  const weekdayMap: Record<string, number> = {
    cn: 0, sun: 0,
    t2: 1, 'th 2': 1, mon: 1,
    t3: 2, 'th 3': 2, tue: 2,
    t4: 3, 'th 4': 3, wed: 3,
    t5: 4, 'th 5': 4, thu: 4,
    t6: 5, 'th 6': 5, fri: 5,
    t7: 6, 'th 7': 6, sat: 6,
  }
  const normalizedDay = s.replace(/\s+/g, ' ')
  if (normalizedDay in weekdayMap) {
    const targetDow = weekdayMap[normalizedDay]
    const todayDow = referenceDate.getDay()
    const diff = (todayDow - targetDow + 7) % 7
    return diff === 0 ? 7 : diff
  }

  // Vietnamese short date: "15 thg 12" or "15 tháng 12, 2025"
  const vnDateMatch = s.match(/^(\d{1,2})\s*(?:thg|tháng)\s*(\d{1,2})(?:[,\s]+(\d{4}))?$/i)
  if (vnDateMatch) {
    const day = parseInt(vnDateMatch[1], 10)
    const month = parseInt(vnDateMatch[2], 10) - 1
    let year = vnDateMatch[3] ? parseInt(vnDateMatch[3], 10) : referenceDate.getFullYear()
    let dt = new Date(year, month, day)
    // If no year was given and date is in the future (e.g. Dec date viewed in Jan), shift back 1 year
    if (!vnDateMatch[3] && dt.getTime() > referenceDate.getTime() + 24 * 60 * 60 * 1000) {
      year -= 1
      dt = new Date(year, month, day)
    }
    const diffDays = Math.floor((referenceDate.getTime() - dt.getTime()) / (24 * 60 * 60 * 1000))
    return Math.max(0, diffDays)
  }

  return null
}

/**
 * Prioritizes Messenger threads the way a real human consultant checks inbox:
 * 1) Unread threads first,
 * 2) Recently read-but-unanswered incoming threads (<= maxRecentAgeDays, newest first),
 * 3) Recent incoming Message Requests (<= maxRecentAgeDays),
 * deduplicated by canonical thread key and capped to natural per-turn limits.
 */
export function selectHumanPriorityThreads(params: {
  unreadThreads: readonly SidebarThreadPreview[]
  recentInboxThreads: readonly SidebarThreadPreview[]
  requestThreads: readonly SidebarThreadPreview[]
  normalizeKey: (href: string) => string
  isPaused: (threadKey: string) => boolean
  maxTotal: number
  maxRecentInbox?: number
  maxRequests?: number
  maxRecentAgeDays?: number
}): SidebarThreadPreview[] {
  const maxRecentAgeDays = params.maxRecentAgeDays ?? 3
  const maxRecentInbox = params.maxRecentInbox ?? 3
  const maxRequests = params.maxRequests ?? 2
  const seen = new Set<string>()
  const selected: SidebarThreadPreview[] = []

  const tryAdd = (item: SidebarThreadPreview): boolean => {
    const key = params.normalizeKey(item.href)
    if (!key || seen.has(key)) return false
    seen.add(key)
    selected.push(item)
    return true
  }

  // 1. Unread threads always come first (even if paused, still synced to Telegram/Inbox by caller)
  for (const item of params.unreadThreads) {
    if (selected.length >= params.maxTotal) break
    tryAdd({ ...item, isUnread: true, source: 'unread' })
  }

  // 2. Read-but-unanswered threads from the last few days (never dig up weeks-old chats or paused threads)
  const sortedRecent = [...params.recentInboxThreads]
    .filter((item) => {
      const key = params.normalizeKey(item.href)
      if (!key || seen.has(key) || params.isPaused(key)) return false
      if (item.ageDays !== null && item.ageDays !== undefined && item.ageDays > maxRecentAgeDays) return false
      return true
    })
    .sort((a, b) => (a.ageDays ?? 1) - (b.ageDays ?? 1))

  let recentAdded = 0
  for (const item of sortedRecent) {
    if (selected.length >= params.maxTotal || recentAdded >= maxRecentInbox) break
    if (tryAdd({ ...item, isUnread: false, source: 'recent_inbox' })) {
      recentAdded += 1
    }
  }

  // 3. Recent Message Requests (strangers reaching out directly)
  const sortedRequests = [...params.requestThreads]
    .filter((item) => {
      const key = params.normalizeKey(item.href)
      if (!key || seen.has(key) || params.isPaused(key)) return false
      if (item.ageDays !== null && item.ageDays !== undefined && item.ageDays > maxRecentAgeDays) return false
      return true
    })
    .sort((a, b) => (a.ageDays ?? 1) - (b.ageDays ?? 1))

  let requestsAdded = 0
  for (const item of sortedRequests) {
    if (selected.length >= params.maxTotal || requestsAdded >= maxRequests) break
    if (tryAdd({ ...item, source: 'message_request' })) {
      requestsAdded += 1
    }
  }

  return selected
}

/**
 * Returns true if a Messenger sidebar preview does NOT represent a new candidate message
 * (e.g. our own outgoing "Bạn:" / "You:", friend-connection notices, or message reactions).
 */
export function isOutgoingPreviewText(text: string): boolean {
  const clean = (text || '').replace(SIDEBAR_INLINE_NOISE_PREFIX, '').trim()
  if (!clean) return false
  return (
    /(?:^|•\s*)(?:bạn|you)\s*:/i.test(clean) ||
    /(?:^|•\s*)(?:bạn đã gửi|you sent|bạn đã bày tỏ cảm xúc|you reacted|bạn đã gọi|you called)\b/i.test(clean) ||
    /các bạn hiện đã kết nối trên messenger|you(?:'re| are) now connected on messenger/i.test(clean) ||
    /(?:đã bày tỏ cảm xúc|reacted\b).*(?:tin nhắn của bạn|your message)/i.test(clean) ||
    /^(?:đã bỏ cảm xúc|removed a reaction)\b/i.test(clean)
  )
}

/**
 * Parses raw sidebar row lines from Facebook Messenger into a clean candidate name,
 * clean preview snippet (stripping hidden accessibility prefixes like "Tin nhắn chưa đọc:"
 * and relative timestamps like "2 phút"), and whether the preview should be ignored.
 */
export function parseSidebarThreadPreview(
  rawLines: string[],
  avatarAlt = '',
): { label: string; preview: string; isOutgoing: boolean; timeText: string; ageDays: number | null } {
  const cleanedLines = rawLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !SIDEBAR_NOISE_LINE.test(line))
    .map((line) => line.replace(SIDEBAR_INLINE_NOISE_PREFIX, '').trim())
    .filter((line) => line.length > 0 && !SIDEBAR_NOISE_LINE.test(line))

  const cleanAvatarAlt = avatarAlt.trim()
  const label =
    (cleanedLines[0] && !SIDEBAR_NOISE_LINE.test(cleanedLines[0]) ? cleanedLines[0] : '') ||
    (cleanAvatarAlt && !SIDEBAR_NOISE_LINE.test(cleanAvatarAlt) ? cleanAvatarAlt : '') ||
    'Ứng viên'

  const rest = cleanedLines.slice(1)
  let timeText = ''
  const previewLines: string[] = []
  for (const line of rest) {
    if (SIDEBAR_TIMESTAMP_LINE.test(line)) {
      if (!timeText) timeText = line
      continue
    }
    // Strip trailing inline timestamp such as "Em muốn xin việc · 2 giờ"
    const inlineTimeMatch = line.match(
      /[·•]\s*(\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y)|vừa xong|just now|hôm qua|yesterday|\d{1,2}:\d{2}(?:\s*(?:am|pm|sa|ch))?|\d{1,2}\s*(?:thg|tháng)\s*\d{1,2}(?:,?\s*\d{4})?)\s*$/i,
    )
    if (inlineTimeMatch) {
      if (!timeText) timeText = inlineTimeMatch[1].trim()
      const withoutTime = line.slice(0, inlineTimeMatch.index).trim()
      if (withoutTime) previewLines.push(withoutTime)
    } else {
      previewLines.push(line)
    }
  }

  const trimmedPreviewLines = previewLines.slice(0, 2)
  const preview = trimmedPreviewLines.join(' • ')
  const isOutgoing = trimmedPreviewLines.some((l) => isOutgoingPreviewText(l)) || isOutgoingPreviewText(preview)
  const ageDays = parseSidebarTimestampDays(timeText)

  return { label, preview, isOutgoing, timeText, ageDays }
}

export interface ActiveChatPanelData {
  candidateName: string
  presenceStatus: string
  profileUrl: string
  messages: Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }>
  lastOutgoingSeen?: boolean
  isCandidateOnline?: boolean
  isCandidateTyping?: boolean
}

export interface CapturedChatImage {
  mimeType: 'image/jpeg'
  base64: string
  hash: string
}

export interface ThreadFollowUpRecord {
  count: number
  lastFollowUpAt: number
  lastThemMessageCount: number
}

export interface InterviewScheduleEntry {
  threadKey: string
  threadUrl: string
  accountId: string
  candidateName: string
  company?: string
  interviewDateKey: string // YYYY-MM-DD (Vietnam time)
  preReminderSentAt?: number
  postCheckSentAt?: number
  createdAt: number
  updatedAt: number
}

export type InterviewFollowUpKind = 'pre_interview' | 'post_interview'

/**
 * Pure Vietnam-time scheduler for pro-recruiter interview care:
 * - 'pre_interview': sends ONE warm reminder on the evening before interview (18h-21h VN)
 *   or morning of interview day (6h-10h VN) to drastically reduce no-shows.
 * - 'post_interview': sends ONE warm check-in 1-2 days after the interview date (9h-20h VN)
 *   to rescue failed/hesitant candidates into alternative factories or warm up referrals.
 */
export function evaluateInterviewFollowUpAction(params: {
  schedule: InterviewScheduleEntry
  isHardPaused: boolean
  now?: number
}): InterviewFollowUpKind | null {
  if (params.isHardPaused) return null
  const dateKey = (params.schedule.interviewDateKey || '').trim()
  const match = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null

  const now = params.now ?? Date.now()
  const vnParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(new Date(now))
  const vnYear = Number(vnParts.find((p) => p.type === 'year')?.value || 0)
  const vnMonth = Number(vnParts.find((p) => p.type === 'month')?.value || 0)
  const vnDay = Number(vnParts.find((p) => p.type === 'day')?.value || 0)
  const vnHour = Number(vnParts.find((p) => p.type === 'hour')?.value || 0)
  if (!vnYear || !vnMonth || !vnDay) return null

  const todayUtcDay = Date.UTC(vnYear, vnMonth - 1, vnDay)
  const targetUtcDay = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  const daysUntilInterview = Math.round((targetUtcDay - todayUtcDay) / (24 * 60 * 60 * 1000))

  // Anti-no-show reminder: evening before (18h-21h) or morning of interview (6h-10h)
  if (!params.schedule.preReminderSentAt) {
    if (daysUntilInterview === 1 && vnHour >= 18 && vnHour <= 21) return 'pre_interview'
    if (daysUntilInterview === 0 && vnHour >= 6 && vnHour <= 10) return 'pre_interview'
  }

  // Post-interview care / rescue / referral warm-up: 1-2 days after interview (9h-20h)
  if (!params.schedule.postCheckSentAt) {
    if ((daysUntilInterview === -1 || daysUntilInterview === -2) && vnHour >= 9 && vnHour <= 20) {
      return 'post_interview'
    }
  }

  return null
}

const MAX_FOLLOWUPS_PER_THREAD = 2
const MIN_FOLLOWUP_COOLDOWN_MS = 22 * 60 * 60 * 1000

const RECRUITMENT_CONTEXT_PATTERN =
  /\b(?:tim viec|xin viec|cong viec|tuyen dung|con tuyen|tuyen|phong van|pv|luong|ca ngay|ca dem|hanh chinh|tang ca|dong van|ha nam|qisda|wnc|wistron|harim|autonics|freeport|ky tuc|ktx|xe dua don|thoi vu|chinh thuc|cong ty|cty|nha may|kcn|di lam|ho so|cccd|cv|thuong|phu cap|tro cap|chuyen can|cong nhan|to truong|ca truong|qc|kho)\b/i

/**
 * Checks whether a message or conversation transcript clearly has recruitment context
 * so AI can safely continue or follow up owner-initiated candidate chats without ever
 * touching private friend/family conversations.
 */
export function looksLikeRecruitmentText(text?: string): boolean {
  const normalized = (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return false
  return RECRUITMENT_CONTEXT_PATTERN.test(normalized)
}

/**
 * Pure safety gate deciding whether a recruitment thread where the candidate saw ("Đã xem")
 * our last message (sent by either AI or the owner) 1-3 days ago is eligible for a gentle
 * one-time follow-up when AI auto-reply is ON.
 * Guarantees:
 * - Never follows up if hard-paused (hard_question / rejected),
 * - Never follows up personal non-recruitment chats (friends/family),
 * - Never follows up if candidate has NOT seen the message yet (avoids double-messaging cold requests),
 * - Never follows up twice in the same silent stretch (requires candidate to reply before a 2nd cycle),
 * - Never exceeds 2 total follow-ups over the lifetime of a thread.
 */
export function shouldFollowUpSeenThread(params: {
  isPaused: boolean
  isRecruitmentConversation: boolean
  lastSender: 'me' | 'them' | null
  lastOutgoingSeen: boolean
  ageDays: number | null
  themMessageCount: number
  record?: ThreadFollowUpRecord | null
  now?: number
}): boolean {
  if (params.isPaused) return false
  if (!params.isRecruitmentConversation) return false
  if (params.lastSender !== 'me') return false
  if (!params.lastOutgoingSeen) return false
  if (params.ageDays === null || params.ageDays < 1 || params.ageDays > 3) return false

  const rec = params.record
  if (!rec) return true
  if (rec.count >= MAX_FOLLOWUPS_PER_THREAD) return false
  // Must not nudge again until the candidate actually replied at least once after our previous follow-up
  if (params.themMessageCount <= rec.lastThemMessageCount) return false
  const now = params.now ?? Date.now()
  if (now - rec.lastFollowUpAt < MIN_FOLLOWUP_COOLDOWN_MS) return false
  return true
}

export async function checkLoginScreen(page: Page): Promise<boolean> {
  return page
    .evaluate(
      () =>
        !!document.querySelector('input[name="email"], input[name="pass"]') ||
        /login|checkpoint/i.test(location.href),
    )
    .catch(() => false)
}

export async function recoverMessengerHistory(page: Page, pin?: string): Promise<void> {
  if (!pin?.trim()) return
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await sleep(randomInt(950, 1500))
    const dialog = page.locator('[role="dialog"]:visible').last()
    if ((await dialog.count().catch(() => 0)) === 0) continue
    const dialogText = await dialog.innerText().catch(() => '')
    if (!/(nhập mã PIN để khôi phục|enter your PIN to restore|mã PIN)/i.test(dialogText)) continue
    const inputs = dialog.locator('input:visible')
    const inputCount = await inputs.count().catch(() => 0)
    const cleanPin = pin.trim()
    if (inputCount >= 6) {
      const digits = cleanPin.split('')
      for (let i = 0; i < Math.min(6, digits.length); i += 1) {
        const box = inputs.nth(i)
        await humanClick(box).catch(() => {})
        await sleep(randomInt(80, 180))
        await page.keyboard.type(digits[i], { delay: randomInt(70, 160) }).catch(() => {})
      }
    } else if (inputCount > 0) {
      await humanClick(inputs.first()).catch(() => {})
      await sleep(randomInt(180, 360))
      for (const d of cleanPin) {
        await page.keyboard.type(d, { delay: randomInt(90, 210) }).catch(() => {})
      }
    }
    await sleep(randomInt(300, 650))
    const confirmButton = dialog
      .getByRole('button', { name: /tiếp tục|khôi phục|xác nhận|continue|restore|confirm|done/i })
      .last()
    if (await confirmButton.isVisible().catch(() => false)) {
      await humanClick(confirmButton).catch(() => {})
    } else {
      await page.keyboard.press('Enter').catch(() => {})
    }
    await sleep(randomInt(3200, 4600))
    return
  }
}

export async function detectOwnFacebookName(
  page: Page,
  account: SocialAccount,
  store: StoreService,
  allowVisitMeFallback = false,
): Promise<string> {
  if (account.displayName) return account.displayName

  let detected = await page
    .evaluate(() => {
      const ignore =
        /^(facebook|messenger|tài khoản|account|trang cá nhân của bạn|your profile|menu|thông báo|notifications)$/i
      const selectors = [
        '[aria-label="Trang cá nhân của bạn"] img[alt]',
        '[aria-label="Your profile"] img[alt]',
        '[aria-label="Tài khoản"] img[alt]',
        '[aria-label="Account"] img[alt]',
        'div[role="banner"] img[alt]',
        'a[href*="/me/"] img[alt]',
      ]
      for (const sel of selectors) {
        const imgs = Array.from(document.querySelectorAll(sel)) as HTMLImageElement[]
        for (const img of imgs) {
          const alt = (img.getAttribute('alt') || '').trim()
          if (alt && alt.length >= 2 && alt.length <= 60 && !ignore.test(alt)) return alt
        }
      }
      const scripts = Array.from(document.querySelectorAll('script'))
      for (const s of scripts) {
        const txt = s.textContent || ''
        if (!txt.includes('CurrentUserInitialData')) continue
        const m = txt.match(/"NAME"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)
        if (m?.[1]) {
          try {
            const decoded = JSON.parse(`"${m[1]}"`)
            if (typeof decoded === 'string' && decoded.trim().length >= 2 && !ignore.test(decoded.trim())) {
              return decoded.trim()
            }
          } catch {
            // ignore parse error
          }
        }
      }
      return ''
    })
    .catch(() => '')

  if (!detected && allowVisitMeFallback) {
    await page.goto('https://www.facebook.com/me', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
    await sleep(2500)
    detected = await page
      .evaluate(() => {
        const h1 = document.querySelector('h1')
        const txt = (h1?.textContent || '').trim()
        if (txt && txt.length >= 2 && txt.length <= 60 && !/facebook/i.test(txt)) return txt
        const title = (document.title || '').replace(/\s*\|\s*facebook.*$/i, '').trim()
        return title && !/facebook/i.test(title) ? title : ''
      })
      .catch(() => '')
    await page
      .goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 30000 })
      .catch(() => {})
    await sleep(randomInt(2400, 3600))
  }

  if (detected) {
    store.updateAccountDisplayName(account.id, detected)
  }
  return detected
}

export async function switchToUnreadTab(page: Page, skipIfAlreadySelected = false): Promise<boolean> {
  const located = await page
    .evaluate((skipSelected: boolean) => {
      const candidates = Array.from(
        document.querySelectorAll('[role="button"], [role="tab"], button, a, span'),
      ) as HTMLElement[]
      for (const el of candidates) {
        if (el.closest('div[role="main"]')) continue
        const txt = (el.innerText || el.textContent || '').trim().toLowerCase()
        if (txt !== 'chưa đọc' && txt !== 'unread') continue
        const rect = el.getBoundingClientRect()
        if (rect.width < 20 || rect.height < 16 || rect.left > window.innerWidth * 0.45 || rect.top > 320) continue
        const target = (el.closest('[role="button"], [role="tab"], button, a') as HTMLElement) || el
        if (skipSelected) {
          const pressed =
            target.getAttribute('aria-selected') === 'true' || target.getAttribute('aria-pressed') === 'true'
          if (pressed) return { alreadySelected: true, point: null as { x: number; y: number } | null }
        }
        const tRect = target.getBoundingClientRect()
        return {
          alreadySelected: false,
          point: { x: tRect.left + tRect.width * 0.5, y: tRect.top + tRect.height * 0.5 },
        }
      }
      return { alreadySelected: false, point: null as { x: number; y: number } | null }
    }, skipIfAlreadySelected)
    .catch(() => ({ alreadySelected: false, point: null as { x: number; y: number } | null }))

  if (located.alreadySelected) return true
  if (!located.point) return false
  await humanClickPoint(page, located.point.x, located.point.y)
  return true
}

export async function switchToAllInboxTab(page: Page): Promise<boolean> {
  const point = await page
    .evaluate(() => {
      const candidates = Array.from(
        document.querySelectorAll('[role="button"], [role="tab"], button, a, span'),
      ) as HTMLElement[]
      for (const el of candidates) {
        if (el.closest('div[role="main"]')) continue
        const txt = (el.innerText || el.textContent || '').trim().toLowerCase()
        if (txt !== 'tất cả' && txt !== 'all' && txt !== 'hộp thư' && txt !== 'inbox') continue
        const rect = el.getBoundingClientRect()
        if (rect.width < 20 || rect.height < 16 || rect.left > window.innerWidth * 0.45 || rect.top > 320) continue
        const target = (el.closest('[role="button"], [role="tab"], button, a') as HTMLElement) || el
        const tRect = target.getBoundingClientRect()
        return { x: tRect.left + tRect.width * 0.5, y: tRect.top + tRect.height * 0.5 }
      }
      return null
    })
    .catch(() => null)
  if (!point) return false
  await humanClickPoint(page, point.x, point.y)
  return true
}

export async function scanUnreadSidebarThreads(
  page: Page,
  inUnreadTab: boolean,
  allowClickFallback = false,
): Promise<SidebarThreadPreview[]> {
  const rawThreads = await page
    .evaluate((isInUnreadTab: boolean) => {
      const results: Array<{
        href: string
        rawLines: string[]
        avatarAlt: string
        hasUnreadSignal: boolean
        seenIndex: number
      }> = []
      const links = Array.from(
        document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]'),
      ) as HTMLAnchorElement[]
      let seenIndex = 0

      for (const a of links) {
        if (a.closest('div[role="main"]')) continue
        const rect = a.getBoundingClientRect()
        if (rect.width < 40 || rect.height < 20 || rect.left > window.innerWidth * 0.45) continue

        const href = (a.href || '').split('?')[0]
        // BẮT BUỘC phải có ID đoạn chat phía sau /messages/t/ hoặc /messages/e2ee/t/, bỏ qua link chung /messages/t/
        if (!href || !/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(href)) continue

        const row = a.closest('[role="row"]') || a
        const rawText = (row as HTMLElement).innerText || a.innerText || ''
        const rawLines = rawText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        const avatarAlt = (row.querySelector('img[alt]')?.getAttribute('alt') || '').trim()

        if (isInUnreadTab) {
          results.push({ href, rawLines, avatarAlt, hasUnreadSignal: true, seenIndex })
          seenIndex += 1
          continue
        }

        const aria = (a.getAttribute('aria-label') || row.getAttribute('aria-label') || '').toLowerCase()
        const hasUnreadBadge = Boolean(row.querySelector('[aria-label*="chưa đọc" i], [aria-label*="unread" i]'))

        let hasBoldOrDot = false
        const spans = Array.from(row.querySelectorAll('span')) as HTMLElement[]
        for (const sp of spans) {
          const fw = parseInt(window.getComputedStyle(sp).fontWeight || '400', 10)
          if (!Number.isNaN(fw) && fw >= 600 && (sp.innerText || '').trim().length > 0) {
            if (spans.indexOf(sp) > 0) {
              hasBoldOrDot = true
              break
            }
          }
        }
        if (!hasBoldOrDot) {
          const divs = Array.from(row.querySelectorAll('div, span')) as HTMLElement[]
          for (const d of divs) {
            const r = d.getBoundingClientRect()
            if (r.width >= 6 && r.width <= 14 && r.height >= 6 && r.height <= 14) {
              const bg = window.getComputedStyle(d).backgroundColor
              if (
                bg &&
                (bg.includes('0, 132, 255') ||
                  bg.includes('8, 102, 255') ||
                  bg.includes('24, 119, 242') ||
                  bg.includes('0, 100, 224'))
              ) {
                hasBoldOrDot = true
                break
              }
            }
          }
        }

        const hasUnreadSignal = aria.includes('chưa đọc') || aria.includes('unread') || hasUnreadBadge || hasBoldOrDot
        results.push({ href, rawLines, avatarAlt, hasUnreadSignal, seenIndex })
        seenIndex += 1
      }
      return results
    }, inUnreadTab)
    .catch(() => [] as Array<{ href: string; rawLines: string[]; avatarAlt: string; hasUnreadSignal: boolean; seenIndex: number }>)

  const unique = new Map<string, SidebarThreadPreview>()
  for (const item of rawThreads) {
    const parsed = parseSidebarThreadPreview(item.rawLines, item.avatarAlt)
    // Bỏ qua các hội thoại mà tin nhắn mới nhất là do chính nick mình gửi ("Bạn: ..." / "You: ...")
    if (parsed.isOutgoing) continue
    const isTopIncoming = !inUnreadTab && item.seenIndex < 3 && parsed.preview.length > 0
    if (!inUnreadTab && !item.hasUnreadSignal && !isTopIncoming) continue
    if (!unique.has(item.href)) {
      unique.set(item.href, {
        href: item.href,
        label: parsed.label,
        preview: parsed.preview || 'Có tin nhắn mới',
        isUnread: inUnreadTab || item.hasUnreadSignal,
        ageDays: parsed.ageDays,
        timeText: parsed.timeText,
        source: inUnreadTab || item.hasUnreadSignal ? 'unread' : 'recent_inbox',
      })
    }
  }
  const unreadThreads = Array.from(unique.values())

  // Fallback nếu Facebook dùng click JS trên [role="row"] thay vì gắn URL đầy đủ vào thẻ <a>
  if (allowClickFallback && inUnreadTab && unreadThreads.length === 0) {
    const rowTexts = await page
      .evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[role="row"], [role="listitem"]')) as HTMLElement[]
        const out: Array<{ idx: number; rawLines: string[] }> = []
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]
          if (r.closest('div[role="main"]')) continue
          const rect = r.getBoundingClientRect()
          if (rect.left > window.innerWidth * 0.45 || rect.top < 110 || rect.height < 44 || rect.width < 120) continue
          const rawLines = (r.innerText || '')
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
          if (rawLines.length === 0) continue
          out.push({ idx: i, rawLines })
          if (out.length >= 6) break
        }
        return out
      })
      .catch(() => [] as Array<{ idx: number; rawLines: string[] }>)

    for (const item of rowTexts) {
      const parsed = parseSidebarThreadPreview(item.rawLines)
      if (parsed.isOutgoing) continue
      const rowPoint = await page
        .evaluate((idx: number) => {
          const rows = Array.from(document.querySelectorAll('[role="row"], [role="listitem"]')) as HTMLElement[]
          const target = rows[idx]
          if (!target) return null
          const clickable = (target.querySelector('a, [role="link"], [role="button"]') as HTMLElement) || target
          const rect = clickable.getBoundingClientRect()
          if (rect.width < 10 || rect.height < 10) return null
          return { x: rect.left + rect.width * 0.45, y: rect.top + rect.height * 0.5 }
        }, item.idx)
        .catch(() => null)
      if (rowPoint) {
        await humanClickPoint(page, rowPoint.x, rowPoint.y)
      }
      await sleep(randomInt(1500, 2400))
      const currentUrl = page.url().split('?')[0]
      if (/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(currentUrl)) {
        unreadThreads.push({ href: currentUrl, label: parsed.label, preview: parsed.preview || 'Có tin nhắn mới' })
        if (unreadThreads.length >= 4) break
      }
    }
  }

  return unreadThreads
}

/**
 * Scans the top visible threads in the default "All / Tất cả" Messenger sidebar,
 * separating unread threads and recently read-but-unanswered incoming threads
 * (whose latest preview is NOT from us) within `maxAgeDays`.
 */
export async function scanAllInboxSidebarThreads(
  page: Page,
  maxItems = 14,
  maxAgeDays = 3,
): Promise<{
  unread: SidebarThreadPreview[]
  recentUnanswered: SidebarThreadPreview[]
  outgoingFollowUpCandidates: SidebarThreadPreview[]
}> {
  const rawThreads = await page
    .evaluate((limit: number) => {
      const results: Array<{
        href: string
        rawLines: string[]
        avatarAlt: string
        hasUnreadSignal: boolean
      }> = []
      const links = Array.from(
        document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]'),
      ) as HTMLAnchorElement[]

      for (const a of links) {
        if (results.length >= limit) break
        if (a.closest('div[role="main"]')) continue
        const rect = a.getBoundingClientRect()
        if (rect.width < 40 || rect.height < 20 || rect.left > window.innerWidth * 0.45) continue

        const href = (a.href || '').split('?')[0]
        if (!href || !/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(href)) continue

        const row = a.closest('[role="row"]') || a
        const rawText = (row as HTMLElement).innerText || a.innerText || ''
        const rawLines = rawText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        const avatarAlt = (row.querySelector('img[alt]')?.getAttribute('alt') || '').trim()

        const aria = (a.getAttribute('aria-label') || row.getAttribute('aria-label') || '').toLowerCase()
        const hasUnreadBadge = Boolean(row.querySelector('[aria-label*="chưa đọc" i], [aria-label*="unread" i]'))

        let hasBoldOrDot = false
        const spans = Array.from(row.querySelectorAll('span')) as HTMLElement[]
        for (const sp of spans) {
          const fw = parseInt(window.getComputedStyle(sp).fontWeight || '400', 10)
          if (!Number.isNaN(fw) && fw >= 600 && (sp.innerText || '').trim().length > 0 && spans.indexOf(sp) > 0) {
            hasBoldOrDot = true
            break
          }
        }
        if (!hasBoldOrDot) {
          const divs = Array.from(row.querySelectorAll('div, span')) as HTMLElement[]
          for (const d of divs) {
            const r = d.getBoundingClientRect()
            if (r.width >= 6 && r.width <= 14 && r.height >= 6 && r.height <= 14) {
              const bg = window.getComputedStyle(d).backgroundColor
              if (
                bg &&
                (bg.includes('0, 132, 255') ||
                  bg.includes('8, 102, 255') ||
                  bg.includes('24, 119, 242') ||
                  bg.includes('0, 100, 224'))
              ) {
                hasBoldOrDot = true
                break
              }
            }
          }
        }

        const hasUnreadSignal = aria.includes('chưa đọc') || aria.includes('unread') || hasUnreadBadge || hasBoldOrDot
        results.push({ href, rawLines, avatarAlt, hasUnreadSignal })
      }
      return results
    }, maxItems)
    .catch(() => [] as Array<{ href: string; rawLines: string[]; avatarAlt: string; hasUnreadSignal: boolean }>)

  const unreadMap = new Map<string, SidebarThreadPreview>()
  const recentMap = new Map<string, SidebarThreadPreview>()
  const outgoingFollowUpMap = new Map<string, SidebarThreadPreview>()

  for (const item of rawThreads) {
    const parsed = parseSidebarThreadPreview(item.rawLines, item.avatarAlt)
    if (parsed.isOutgoing) {
      // Outgoing threads aged 1..maxAgeDays are candidates for checking "Seen but no reply" follow-up
      if (
        parsed.ageDays !== null &&
        parsed.ageDays >= 1 &&
        parsed.ageDays <= maxAgeDays &&
        !outgoingFollowUpMap.has(item.href)
      ) {
        outgoingFollowUpMap.set(item.href, {
          href: item.href,
          label: parsed.label,
          preview: parsed.preview,
          isUnread: false,
          ageDays: parsed.ageDays,
          timeText: parsed.timeText,
          source: 'seen_followup',
        })
      }
      continue
    }
    if (item.hasUnreadSignal) {
      if (!unreadMap.has(item.href)) {
        unreadMap.set(item.href, {
          href: item.href,
          label: parsed.label,
          preview: parsed.preview || 'Có tin nhắn mới',
          isUnread: true,
          ageDays: parsed.ageDays,
          timeText: parsed.timeText,
          source: 'unread',
        })
      }
      continue
    }
    // Read-but-unanswered incoming thread: only consider recent conversations (<= maxAgeDays) with actual preview text
    if (!parsed.preview) continue
    if (parsed.ageDays !== null && parsed.ageDays > maxAgeDays) continue
    if (!recentMap.has(item.href) && !unreadMap.has(item.href)) {
      recentMap.set(item.href, {
        href: item.href,
        label: parsed.label,
        preview: parsed.preview,
        isUnread: false,
        ageDays: parsed.ageDays,
        timeText: parsed.timeText,
        source: 'recent_inbox',
      })
    }
  }

  return {
    unread: Array.from(unreadMap.values()),
    recentUnanswered: Array.from(recentMap.values()),
    outgoingFollowUpCandidates: Array.from(outgoingFollowUpMap.values()),
  }
}

/**
 * Gently scrolls the left Messenger sidebar 1-2 wheel bursts to uncover outgoing threads
 * from 1-3 days ago that have been pushed below the top 14 rows by today's outreach.
 */
export async function scanDeeperOutgoingFollowUpThreads(
  page: Page,
  maxTotalItems = 36,
  maxAgeDays = 3,
): Promise<SidebarThreadPreview[]> {
  if (page.isClosed()) return []
  const collected = new Map<string, SidebarThreadPreview>()

  const harvestVisible = async () => {
    const batch = await scanAllInboxSidebarThreads(page, maxTotalItems, maxAgeDays)
    for (const item of batch.outgoingFollowUpCandidates) {
      if (!collected.has(item.href)) collected.set(item.href, item)
    }
  }

  await harvestVisible()
  const vp = page.viewportSize() ?? { width: 1366, height: 768 }
  const sidebarX = randomInt(Math.round(vp.width * 0.1), Math.round(vp.width * 0.24))
  const sidebarY = randomInt(Math.round(vp.height * 0.35), Math.round(vp.height * 0.65))
  await humanMoveTo(page, sidebarX, sidebarY).catch(() => {})

  for (let round = 0; round < 2; round++) {
    if (page.isClosed()) break
    // Segmented mouse wheel scroll inside the left sidebar
    const totalDelta = randomInt(520, 780)
    const bursts = randomInt(2, 4)
    let remaining = totalDelta
    for (let i = 0; i < bursts && remaining > 0; i++) {
      const step = i === bursts - 1 ? remaining : Math.max(90, Math.round(remaining / (bursts - i)))
      remaining -= step
      await page.mouse.wheel(0, step).catch(() => {})
      await sleep(randomInt(55, 130))
    }
    await sleep(randomInt(950, 1550))
    await harvestVisible()
    if (collected.size >= 12) break
  }

  return Array.from(collected.values())
}

/**
 * Checks Messenger "Tin nhắn đang chờ" (Message Requests) for recent incoming messages
 * from strangers (<= maxAgeDays), e.g. job seekers who messaged the recruiter first.
 */
export async function scanMessageRequestThreads(
  page: Page,
  maxItems = 5,
  maxAgeDays = 3,
): Promise<SidebarThreadPreview[]> {
  if (page.isClosed()) return []
  try {
    await page.goto('https://www.facebook.com/messages/requests/t/', {
      waitUntil: 'domcontentloaded',
      timeout: 25000,
    })
    await sleep(randomInt(2200, 3400))

    const rawItems = await page
      .evaluate((limit: number) => {
        const out: Array<{ href: string; rawLines: string[]; avatarAlt: string }> = []
        const links = Array.from(
          document.querySelectorAll('a[href*="/messages/requests/t/"], a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]'),
        ) as HTMLAnchorElement[]
        for (const a of links) {
          if (out.length >= limit) break
          if (a.closest('div[role="main"]')) continue
          const rect = a.getBoundingClientRect()
          if (rect.width < 40 || rect.height < 20 || rect.left > window.innerWidth * 0.45) continue
          const href = (a.href || '').split('?')[0]
          if (!href || !/\/messages\/(?:requests\/|e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(href)) continue
          const row = a.closest('[role="row"]') || a
          const rawText = (row as HTMLElement).innerText || a.innerText || ''
          const rawLines = rawText
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
          const avatarAlt = (row.querySelector('img[alt]')?.getAttribute('alt') || '').trim()
          out.push({ href, rawLines, avatarAlt })
        }
        return out
      }, maxItems)
      .catch(() => [] as Array<{ href: string; rawLines: string[]; avatarAlt: string }>)

    const unique = new Map<string, SidebarThreadPreview>()
    for (const item of rawItems) {
      const parsed = parseSidebarThreadPreview(item.rawLines, item.avatarAlt)
      if (parsed.isOutgoing) continue
      if (parsed.ageDays !== null && parsed.ageDays > maxAgeDays) continue
      if (!unique.has(item.href)) {
        unique.set(item.href, {
          href: item.href,
          label: parsed.label,
          preview: parsed.preview || 'Tin nhắn đang chờ mới',
          isUnread: true,
          ageDays: parsed.ageDays,
          timeText: parsed.timeText,
          source: 'message_request',
        })
      }
    }
    return Array.from(unique.values())
  } catch {
    return []
  }
}

export async function readActiveChatPanel(
  page: Page,
  fallbackLabel: string,
  includeMediaAndFallbackNodes = false,
): Promise<ActiveChatPanelData> {
  return page
    .evaluate(
      ({ fbLabel, withMedia }: { fbLabel: string; withMedia: boolean }) => {
        const invalidNames =
          /^(đoạn chat|chats?|messenger|facebook|bạn|you|ứng viên|trang cá nhân|profile|đang hoạt động|active now|thông tin về đoạn chat)$/i
        let headerName = ''
        for (const sel of [
          'div[role="main"] h1',
          'div[role="main"] h2 span',
          'div[role="main"] h2',
          'div[role="main"] a[role="link"] span',
          'div[role="main"] [role="button"] span',
        ]) {
          for (const n of Array.from(document.querySelectorAll(sel)) as HTMLElement[]) {
            if (n.getBoundingClientRect().top > 240) continue
            const txt = (n.innerText || n.textContent || '').trim()
            if (txt && txt.length >= 2 && txt.length <= 60 && !invalidNames.test(txt)) {
              headerName = txt
              break
            }
          }
          if (headerName) break
        }
        if (!headerName) {
          const titleClean = (document.title || '')
            .replace(/^\(\d+\)\s*/, '')
            .replace(/\s*\|\s*(messenger|facebook).*$/i, '')
            .trim()
          if (titleClean && !invalidNames.test(titleClean)) headerName = titleClean
        }
        if (!headerName) headerName = fbLabel && !invalidNames.test(fbLabel) ? fbLabel : 'Ứng viên'

        let presenceStatus = '⚫ Offline / Ẩn trạng thái'
        const headerNodes = Array.from(document.querySelectorAll('div[role="main"] span, div[role="main"] div')) as HTMLElement[]
        for (const hn of headerNodes) {
          const r = hn.getBoundingClientRect()
          if (r.top > 180 || r.height > 40) continue
          const txt = (hn.innerText || '').trim()
          if (!txt || txt.length > 50) continue
          const low = txt.toLowerCase()
          if (low === 'đang hoạt động' || low === 'active now') {
            presenceStatus = '🟢 Đang online'
            break
          }
          if (/^(hoạt động|active)\s+.+(trước|ago)/i.test(txt)) {
            presenceStatus = `🟡 ${txt}`
            break
          }
        }
        if (presenceStatus.startsWith('⚫')) {
          const greenDot = Array.from(
            document.querySelectorAll(
              'div[role="main"] [aria-label*="Đang hoạt động" i], div[role="main"] [aria-label*="Active now" i]',
            ),
          )[0]
          if (greenDot) presenceStatus = '🟢 Đang online'
        }

        let profileUrl = ''
        const profileLinks = Array.from(
          document.querySelectorAll('div[role="main"] a[href], div[role="complementary"] a[href]'),
        ) as HTMLAnchorElement[]
        for (const a of profileLinks) {
          const rawHref = a.getAttribute('href') || a.href || ''
          if (!rawHref) continue
          const full = rawHref.startsWith('http')
            ? rawHref
            : `https://www.facebook.com${rawHref.startsWith('/') ? '' : '/'}${rawHref}`
          if (
            !full.includes('facebook.com/') ||
            /\/(messages|groups|watch|marketplace|help|settings|policies|privacy|l\.php)\b/i.test(full)
          ) {
            continue
          }
          const cleaned = full.split('?')[0].includes('profile.php')
            ? full.replace(/&.*$/, '')
            : full.split('?')[0].replace(/\/+$/, '')
          const rect = a.getBoundingClientRect()
          const linkTxt = (a.innerText || a.getAttribute('aria-label') || '').trim().toLowerCase()
          if (
            rect.top < 240 ||
            linkTxt.includes('trang cá nhân') ||
            linkTxt.includes('profile') ||
            linkTxt === headerName.toLowerCase()
          ) {
            profileUrl = cleaned
            break
          }
          if (!profileUrl) profileUrl = cleaned
        }

        const messages: Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }> = []
        const mainEl = document.querySelector('div[role="main"]')
        const mainRect = mainEl
          ? mainEl.getBoundingClientRect()
          : { left: window.innerWidth * 0.3, right: window.innerWidth, width: window.innerWidth * 0.7 }
        const midX = mainRect.left + mainRect.width / 2
        const detectSide = (rect: DOMRect): 'them' | 'me' => {
          const leftGap = Math.max(0, rect.left - mainRect.left)
          const rightGap = Math.max(0, mainRect.right - rect.right)
          if (Math.abs(leftGap - rightGap) > 12) {
            return leftGap > rightGap ? 'me' : 'them'
          }
          return rect.left + rect.width / 2 > midX ? 'me' : 'them'
        }
        const noisePattern =
          /^(đã xem|đã gửi|đã nhận|sent|delivered|seen|you sent|bạn đã gửi|đang nhập|\d{1,2}:\d{2}(\s*(am|pm|sa|ch))?|hôm nay|hôm qua|enter)$/i
        const actionSvgPattern =
          /(thêm|more|react|bày tỏ|cảm xúc|trả lời|reply|chuyển tiếp|forward|gỡ|remove|tải xuống|download|menu|tùy chọn|options)/i
        const msgRows = Array.from(document.querySelectorAll('div[role="main"] div[role="row"]')) as HTMLElement[]

        for (const row of msgRows.slice(withMedia ? -20 : -15)) {
          let pickedText = ''
          let pickedEl: HTMLElement | null = null
          for (const node of Array.from(row.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]) {
            const t = (node.innerText || '').trim()
            if (!t || t.length > 800 || noisePattern.test(t) || t === headerName) continue
            if (t.length > pickedText.length) {
              pickedText = t
              pickedEl = node
            }
          }

          let significantMedia: { sender: 'them' | 'me'; isLargePhoto: boolean } | null = null
          if (withMedia) {
            let bestArea = 0
            for (const candidate of Array.from(row.querySelectorAll('img, video, audio, svg[aria-label]')) as HTMLElement[]) {
              const rect = candidate.getBoundingClientRect()
              if (rect.width <= 0 || rect.height <= 0) continue
              const tag = candidate.tagName
              let qualified = false
              let isLargePhoto = false
              if (tag === 'IMG') {
                // Exclude avatars (28x28), read receipts (14x14), reaction/inline emojis (<= 48px)
                if (rect.width >= 56 && rect.height >= 56) {
                  qualified = true
                  isLargePhoto = rect.width >= 72 && rect.height >= 72
                }
              } else if (tag === 'VIDEO' || tag === 'AUDIO') {
                if (rect.width >= 24 && rect.height >= 16) {
                  qualified = true
                  isLargePhoto = tag === 'VIDEO' && rect.width >= 72 && rect.height >= 72
                }
              } else if (tag === 'SVG') {
                const aria = (candidate.getAttribute('aria-label') || '').trim()
                if (rect.width >= 32 && rect.height >= 32 && aria && !actionSvgPattern.test(aria)) {
                  qualified = true
                }
              }
              if (!qualified) continue
              const area = rect.width * rect.height
              if (area > bestArea) {
                bestArea = area
                significantMedia = { sender: detectSide(rect), isLargePhoto }
              }
            }
          }

          if (pickedText && pickedEl) {
            const textSender = detectSide(pickedEl.getBoundingClientRect())
            // Keep large photo attached in the same row as caption text so Vision & owner forwarding never miss it
            if (significantMedia?.isLargePhoto) {
              messages.push({ sender: significantMedia.sender, text: '', isNonText: true })
            }
            messages.push({ sender: textSender, text: pickedText })
            continue
          }
          if (significantMedia) {
            messages.push({ sender: significantMedia.sender, text: '', isNonText: true })
          }
        }

        if (withMedia && messages.length === 0) {
          const fallbackNodes = Array.from(document.querySelectorAll('div[role="main"] [dir="auto"]')) as HTMLElement[]
          for (const node of fallbackNodes.slice(-25)) {
            if (node.closest('[role="textbox"]')) continue
            const rect = node.getBoundingClientRect()
            if (rect.top < 120 || rect.bottom > window.innerHeight - 65 || rect.height < 12) continue
            const t = (node.innerText || '').trim()
            if (!t || t.length > 800 || noisePattern.test(t) || t === headerName) continue
            if (messages.length > 0 && messages[messages.length - 1].text === t) continue
            const sender: 'them' | 'me' = rect.left + rect.width / 2 > midX ? 'me' : 'them'
            messages.push({ sender, text: t })
          }
        }

        // Detect whether our latest outgoing message has been SEEN ("Đã xem" / "Seen by ...")
        let lastOutgoingSeen = false
        if (messages.length > 0 && messages[messages.length - 1].sender === 'me') {
          const tailRows = msgRows.slice(-3)
          for (const tailRow of tailRows) {
            const seenImgs = Array.from(tailRow.querySelectorAll('img[alt], [aria-label]')) as HTMLElement[]
            for (const el of seenImgs) {
              const altOrLabel = `${el.getAttribute('alt') || ''} ${el.getAttribute('aria-label') || ''}`.trim()
              if (/(?:đã xem bởi|seen by|đã xem lúc|seen at)/i.test(altOrLabel)) {
                lastOutgoingSeen = true
                break
              }
              if (el.tagName === 'IMG') {
                const r = el.getBoundingClientRect()
                // Small read-receipt avatar positioned at the bottom-right under our message
                if (
                  r.width >= 10 &&
                  r.width <= 24 &&
                  r.height >= 10 &&
                  r.height <= 24 &&
                  r.left > midX &&
                  headerName &&
                  altOrLabel.toLowerCase().includes(headerName.toLowerCase())
                ) {
                  lastOutgoingSeen = true
                  break
                }
              }
            }
            if (lastOutgoingSeen) break
            const statusTexts = Array.from(tailRow.querySelectorAll('span, div')) as HTMLElement[]
            for (const st of statusTexts) {
              if (st.children.length > 0) continue
              const r = st.getBoundingClientRect()
              if (r.left <= midX) continue
              const txt = (st.innerText || st.textContent || '').trim()
              if (/^(?:đã xem|seen)(?:\s+(?:lúc|at)\b.*)?$/i.test(txt)) {
                lastOutgoingSeen = true
                break
              }
            }
            if (lastOutgoingSeen) break
          }
        }

        // Detect whether candidate is actively typing right now (even if they hide online status)
        let isCandidateTyping = Boolean(
          document.querySelector(
            'div[role="main"] [aria-label*="đang nhập" i], div[role="main"] [aria-label*="is typing" i], div[role="main"] [aria-label*="typing" i]',
          ),
        )
        if (!isCandidateTyping) {
          const tailForTyping = msgRows.slice(-2)
          for (const tr of tailForTyping) {
            const txt = (tr.innerText || '').trim().toLowerCase()
            if (/đang nhập|is typing|\btyping\b/.test(txt)) {
              isCandidateTyping = true
              break
            }
          }
        }
        const isCandidateOnline = presenceStatus.startsWith('🟢') || isCandidateTyping

        return {
          candidateName: headerName,
          presenceStatus,
          profileUrl,
          messages,
          lastOutgoingSeen,
          isCandidateOnline,
          isCandidateTyping,
        }
      },
      { fbLabel: fallbackLabel, withMedia: includeMediaAndFallbackNodes },
    )
    .catch(() => ({
      candidateName: fallbackLabel || 'Ứng viên',
      presenceStatus: '⚫ Offline / Ẩn trạng thái',
      profileUrl: '',
      messages: [] as Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }>,
      lastOutgoingSeen: false,
      isCandidateOnline: false,
      isCandidateTyping: false,
    }))
}

/**
 * Captures up to `maxImages` real photos sent by the candidate (`sender === 'them'`) in the
 * latest incoming message block directly from the rendered Playwright viewport (works even
 * for E2EE encrypted Messenger threads without relying on expiring image URLs).
 */
export async function captureLatestIncomingImages(
  page: Page,
  maxImages = 2,
): Promise<CapturedChatImage[]> {
  if (page.isClosed()) return []
  const taggedCount = await page
    .evaluate((limit: number) => {
      // Clear any stale tags first
      for (const prev of Array.from(document.querySelectorAll('[data-agy-cap-img]'))) {
        prev.removeAttribute('data-agy-cap-img')
      }
      const mainEl = document.querySelector('div[role="main"]')
      if (!mainEl) return 0
      const mainRect = mainEl.getBoundingClientRect()
      const midX = mainRect.left + mainRect.width / 2
      const rows = Array.from(mainEl.querySelectorAll('div[role="row"]')) as HTMLElement[]
      if (rows.length === 0) return 0

      // Walk backwards through up to 8 trailing rows while still in the candidate's latest incoming turn
      const minRowIndex = Math.max(0, rows.length - 8)
      const isRightSide = (r: DOMRect): boolean => {
        const leftGap = Math.max(0, r.left - mainRect.left)
        const rightGap = Math.max(0, mainRect.right - r.right)
        if (Math.abs(leftGap - rightGap) > 12) return leftGap > rightGap
        return r.left + r.width / 2 > midX
      }

      const targets: HTMLImageElement[] = []
      for (let i = rows.length - 1; i >= minRowIndex && targets.length < limit; i--) {
        const row = rows[i]
        // Stop immediately when encountering any outgoing text bubble or outgoing media from 'me'
        let rowHasOutgoing = false
        for (const el of Array.from(row.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]) {
          const txt = (el.innerText || '').trim()
          if (!txt || txt.length > 800) continue
          if (/^(đã xem|đã gửi|đã nhận|sent|delivered|seen|\d{1,2}:\d{2})$/i.test(txt)) continue
          const r = el.getBoundingClientRect()
          if (r.width > 8 && isRightSide(r)) {
            rowHasOutgoing = true
            break
          }
        }
        if (!rowHasOutgoing) {
          for (const media of Array.from(row.querySelectorAll('img, video, audio')) as HTMLElement[]) {
            const r = media.getBoundingClientRect()
            const minDim = media.tagName === 'IMG' ? 56 : 24
            if (r.width >= minDim && r.height >= 16 && isRightSide(r)) {
              rowHasOutgoing = true
              break
            }
          }
        }
        if (rowHasOutgoing) break

        const imgs = Array.from(row.querySelectorAll('img')) as HTMLImageElement[]
        for (let j = imgs.length - 1; j >= 0 && targets.length < limit; j--) {
          const img = imgs[j]
          const r = img.getBoundingClientRect()
          // Exclude small avatars, emojis, reaction icons (< 72px) and right-side outgoing images
          if (r.width < 72 || r.height < 72) continue
          if (isRightSide(r)) continue
          targets.push(img)
        }
      }

      targets.reverse()
      targets.forEach((img, idx) => img.setAttribute('data-agy-cap-img', String(idx)))
      return targets.length
    }, maxImages)
    .catch(() => 0)

  if (taggedCount <= 0) return []

  const captured: CapturedChatImage[] = []
  try {
    for (let i = 0; i < taggedCount; i++) {
      if (page.isClosed()) break
      const loc = page.locator(`img[data-agy-cap-img="${i}"]`).first()
      if (!(await loc.isVisible({ timeout: 1200 }).catch(() => false))) continue
      const buf = await loc.screenshot({ type: 'jpeg', quality: 82, timeout: 4000 }).catch(() => null)
      if (!buf || buf.length < 500 || buf.length > 5 * 1024 * 1024) continue
      const hash = createHash('sha1').update(buf).digest('hex').slice(0, 16)
      captured.push({
        mimeType: 'image/jpeg',
        base64: buf.toString('base64'),
        hash,
      })
    }
  } finally {
    await page
      .evaluate(() => {
        for (const el of Array.from(document.querySelectorAll('[data-agy-cap-img]'))) {
          el.removeAttribute('data-agy-cap-img')
        }
      })
      .catch(() => {})
  }
  return captured
}

export async function typeAndSendReplyOnPage(
  page: Page,
  account: SocialAccount,
  item: { threadKey: string; threadUrl: string; candidateName: string },
  cleanText: string,
  deps: { store: StoreService; pushEvent: (channel: string, data: unknown) => void; log: (message: string) => void },
): Promise<{ success: boolean; error?: string }> {
  try {
    const threadIdMatch = item.threadUrl.match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
    const threadId = threadIdMatch?.[1] || ''
    const alreadyInThread = Boolean(threadId && page.url().includes(`/t/${threadId}`))

    const composerSelectors = [
      'div[role="main"] div[role="textbox"][contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Tin nhắn" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Message" i]',
      'div[role="main"] [data-lexical-editor="true"]',
      'div[role="textbox"][contenteditable="true"]',
    ]

    let inputBox = page.locator(composerSelectors[0]).last()
    let foundBox = false
    const tryFindComposer = async (waitMs = 1200) => {
      for (const sel of composerSelectors) {
        const loc = page.locator(sel).last()
        if (await loc.isVisible({ timeout: waitMs }).catch(() => false)) {
          inputBox = loc
          foundBox = true
          return true
        }
      }
      return false
    }

    if (alreadyInThread) {
      await tryFindComposer(1200)
    }

    if (!foundBox && page.url().includes('/messages/') && threadId) {
      const leftLink = page.locator(`a[href*="/t/${threadId}"]`).first()
      if (await leftLink.isVisible({ timeout: 1200 }).catch(() => false)) {
        await humanClick(leftLink)
        await sleep(randomInt(1600, 2500))
        await recoverMessengerHistory(page, account.messengerPin)
        await tryFindComposer(1200)
      }
    }

    if (!foundBox) {
      await page.goto(item.threadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page
        .waitForSelector('div[role="main"], div[role="textbox"][contenteditable="true"]', { timeout: 10000 })
        .catch(() => {})
      await sleep(randomInt(1800, 2900))
      await recoverMessengerHistory(page, account.messengerPin)
      await sleep(randomInt(650, 1200))

      if (await checkLoginScreen(page)) {
        deps.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return { success: false, error: `Nick ${account.username} bị hết phiên đăng nhập (CHECKPOINT).` }
      }
      await tryFindComposer(1200)
    }

    // Nếu vào thẳng URL (nhất là link E2EE) chưa hiện khung chat/ô nhập -> đi từ /messages/t/ rồi bấm thẳng vào người nhận hoặc tìm kiếm theo tên
    if (!foundBox) {
      deps.log(
        `🔎 [${account.displayName || account.username}] Vào /messages/t/ để mở đúng đoạn chat của "${item.candidateName}"...`,
      )
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await sleep(randomInt(2800, 4200))
      await recoverMessengerHistory(page, account.messengerPin)

      const leftPoint = await page
        .evaluate(
          ({ tid, targetName }: { tid: string; targetName: string }) => {
            if (tid) {
              const byId = document.querySelector(`a[href*="/t/${tid}"]`) as HTMLElement | null
              if (byId && !byId.closest('div[role="main"]')) {
                const r = byId.getBoundingClientRect()
                if (r.width > 10 && r.height > 10) {
                  return { x: r.left + r.width * 0.45, y: r.top + r.height * 0.5 }
                }
              }
            }
            const cleanTarget = targetName.trim().toLowerCase()
            if (cleanTarget && cleanTarget !== 'ứng viên') {
              const rows = Array.from(document.querySelectorAll('[role="row"], a[href*="/messages/"]')) as HTMLElement[]
              for (const r of rows) {
                if (r.closest('div[role="main"]')) continue
                const rect = r.getBoundingClientRect()
                if (rect.left > window.innerWidth * 0.45 || rect.height < 30) continue
                const txt = (r.innerText || '').toLowerCase()
                if (txt.includes(cleanTarget)) {
                  const target = (r.querySelector('a') as HTMLElement) || r
                  const tr = target.getBoundingClientRect()
                  if (tr.width > 10 && tr.height > 10) {
                    return { x: tr.left + tr.width * 0.45, y: tr.top + tr.height * 0.5 }
                  }
                }
              }
            }
            return null
          },
          { tid: threadId, targetName: item.candidateName },
        )
        .catch(() => null)

      if (leftPoint) {
        await humanClickPoint(page, leftPoint.x, leftPoint.y)
        await sleep(randomInt(2000, 3100))
        await recoverMessengerHistory(page, account.messengerPin)
        await tryFindComposer(1500)
      }

      if (!foundBox && item.candidateName && item.candidateName !== 'Ứng viên') {
        const searchInput = page
          .locator('input[type="search"], input[placeholder*="Tìm kiếm" i], input[placeholder*="Search" i]')
          .first()
        if (await humanClick(searchInput)) {
          await sleep(randomInt(260, 520))
          await humanType(page, item.candidateName)
          await sleep(randomInt(1800, 2800))
          const searchOptPoint = await page
            .evaluate((targetName: string) => {
              const cleanTarget = targetName.trim().toLowerCase()
              const options = Array.from(
                document.querySelectorAll('[role="option"], [role="listbox"] a, [role="listbox"] [role="row"], ul li a'),
              ) as HTMLElement[]
              for (const opt of options) {
                const txt = (opt.innerText || '').toLowerCase()
                if (txt.includes(cleanTarget)) {
                  const r = opt.getBoundingClientRect()
                  if (r.width > 10 && r.height > 10) {
                    return { x: r.left + r.width * 0.45, y: r.top + r.height * 0.5 }
                  }
                }
              }
              return null
            }, item.candidateName)
            .catch(() => null)
          if (searchOptPoint) {
            await humanClickPoint(page, searchOptPoint.x, searchOptPoint.y)
            await sleep(randomInt(2000, 3000))
            await recoverMessengerHistory(page, account.messengerPin)
            await tryFindComposer(1500)
          }
        }
      }
    }

    if (!foundBox) {
      await page
        .waitForSelector('div[role="textbox"][contenteditable="true"], [data-lexical-editor="true"]', { timeout: 4000 })
        .catch(() => {})
      await tryFindComposer(1000)
    }

    if (!foundBox || !(await humanClick(inputBox))) {
      return {
        success: false,
        error: `Không mở được khung chat của "${item.candidateName}" trên nick ${account.displayName || account.username}.`,
      }
    }

    await sleep(randomInt(300, 600))
    await humanType(page, cleanText)
    await sleep(randomInt(350, 750))
    await page.keyboard.press('Enter')
    await sleep(randomInt(1000, 1600))

    deps.store.recordAiSentText(item.threadKey, cleanText)
    deps.store.appendAiInboxMessage(item.threadKey, { sender: 'me', text: cleanText })
    deps.pushEvent('ai:data_updated', {})
    deps.log(
      `📱 [Telegram -> ${account.displayName || account.username}] Chủ vừa nhắn tới "${item.candidateName}": "${cleanText}"`,
    )
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Lỗi khi gửi tin nhắn qua trình duyệt' }
  }
}

export async function countUnreadMessengerBadges(page: Page): Promise<number> {
  return page
    .evaluate(() => {
      const isBlueDot = (element: Element): boolean => {
        const el = element as HTMLElement
        const style = window.getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        const match = (style.backgroundColor || style.color).match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
        if (!match) return false
        const red = Number(match[1])
        const green = Number(match[2])
        const blue = Number(match[3])
        return (
          blue > red * 1.4 &&
          blue > green * 1.25 &&
          rect.width >= 5 &&
          rect.width <= 20 &&
          rect.height >= 5 &&
          rect.height <= 20 &&
          (style.borderRadius === '50%' || Math.abs(rect.width - rect.height) <= 2)
        )
      }

      const blueDots = new Set<Element>()
      for (const dot of Array.from(document.querySelectorAll('*'))) {
        if (isBlueDot(dot)) blueDots.add(dot)
      }
      if (blueDots.size > 0) return blueDots.size

      const unreadNodes = Array.from(document.querySelectorAll('[aria-label], [role="row"]')) as HTMLElement[]
      const rows = new Set<HTMLElement>()
      for (const node of unreadNodes) {
        const label = (node.getAttribute('aria-label') || '').toLowerCase()
        if (!/(chưa đọc|unread|tin nhắn mới|new message)/i.test(label)) continue
        const row = node.closest('[role="row"]') as HTMLElement | null
        const link = (row || node).querySelector('a[href*="/messages/"]') as HTMLAnchorElement | null
        if (link) rows.add(row || node)
      }
      if (rows.size > 0) return rows.size

      const links = Array.from(document.querySelectorAll('a[href*="/messages/"]')) as HTMLAnchorElement[]
      const badgeRows = new Set<HTMLElement>()
      for (const link of links) {
        const row = (link.closest('[role="row"]') || link.parentElement) as HTMLElement | null
        const badge = row?.querySelector('[role="status"], [data-visualcompletion="ignore"], span') as HTMLElement | null
        if (badge && /^\s*\d{1,3}\+?\s*$/.test(badge.textContent || '')) badgeRows.add(row || link)
        const hasBlueDot = Array.from((row || link).querySelectorAll('*')).some((element) => isBlueDot(element))
        if (hasBlueDot) badgeRows.add(row || link)
      }
      return badgeRows.size
    })
    .catch(() => 0)
}
