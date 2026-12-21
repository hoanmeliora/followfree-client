import { BrowserContext, Page, Locator } from 'playwright'
import { createHash } from 'crypto'
import { StoreService, ScannerConfig, ScrapedLead, isSameLead, normalizeFacebookProfileLink } from '../store.service'
import { Ipv6Service } from '../ipv6.service'
import { LocalProxyService } from '../local-proxy.service'
import { humanClick, humanClickPoint, humanMoveTo, randomInt } from '../messenger/human-browser.utils'

type PushEvent = (channel: string, data: unknown) => void
type ScannerAccount = ReturnType<StoreService['getAccounts']>[number]
type CreateContext = (account: ScannerAccount, proxyUrl?: string) => Promise<{ context: BrowserContext; page: Page }>

interface RawComment {
  authorName: string
  authorUrl?: string
  content: string
  postUrl: string
}

interface RawPost {
  authorName: string
  authorUrl: string
  content: string
  postUrl: string
  postTimeText?: string
  comments?: RawComment[]
  cardDomId?: string
  commentCount?: number
  hasCommentTrigger?: boolean
  hasCommentSortFilter?: boolean
  debugControlHints?: string
}

const EN_MONTH_MAP: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
}

function diffDaysFromCalendarDate(
  day: number,
  monthZeroBased: number,
  explicitYear: number | undefined,
  referenceDate: Date,
): number | null {
  if (day < 1 || day > 31 || monthZeroBased < 0 || monthZeroBased > 11) return null
  let year = explicitYear ?? referenceDate.getFullYear()
  let postDate = new Date(year, monthZeroBased, day)
  // If Facebook omitted the year (e.g. "28 thg 12" viewed in early January), roll back 1 year
  if (!explicitYear && postDate.getTime() > referenceDate.getTime() + 24 * 60 * 60 * 1000) {
    year -= 1
    postDate = new Date(year, monthZeroBased, day)
  }
  const diffMs = referenceDate.getTime() - postDate.getTime()
  return Math.max(0, Math.floor(diffMs / (24 * 60 * 60 * 1000)))
}

export function parsePostAgeDays(timeStr?: string, referenceDate: Date = new Date()): number | null {
  if (!timeStr) return null
  const s = timeStr.replace(/[·•🌐\n\r]+/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  if (!s) return null

  // 1. Vừa xong / Just now / Vừa đăng
  if (/\b(?:vừa xong|vua xong|vừa đăng|vua dang|just now|now)\b/i.test(s)) return 0

  // 2. Hôm qua / Yesterday
  if (/\b(?:hôm qua|hom qua|yesterday)\b/i.test(s)) return 1

  // 3. Ngày tháng cụ thể tiếng Việt: "10 thg 12", "10 Tháng 12 lúc 14:00", "10 tháng 12, 2025", "Thứ Năm, 10 tháng 12, 2026 lúc 14:00"
  const vnDateMatch = s.match(/(\d{1,2})\s+(?:tháng|thang|thg\.?)\s+(\d{1,2})(?:\s*(?:năm|nam|,)\s*(\d{4}))?/i)
  if (vnDateMatch) {
    const day = parseInt(vnDateMatch[1], 10)
    const month = parseInt(vnDateMatch[2], 10) - 1
    const year = vnDateMatch[3] ? parseInt(vnDateMatch[3], 10) : undefined
    return diffDaysFromCalendarDate(day, month, year, referenceDate)
  }

  // 4. Ngày tháng tiếng Anh: "December 10", "Dec 10, 2025", "10 December at 14:00", "10 Dec 2026"
  const enMonthDayMatch = s.match(
    /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?\b/i,
  )
  if (enMonthDayMatch) {
    const month = EN_MONTH_MAP[enMonthDayMatch[1].toLowerCase()]
    const day = parseInt(enMonthDayMatch[2], 10)
    const year = enMonthDayMatch[3] ? parseInt(enMonthDayMatch[3], 10) : undefined
    return diffDaysFromCalendarDate(day, month, year, referenceDate)
  }
  const enDayMonthMatch = s.match(
    /\b(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\.?(?:,?\s*(\d{4}))?\b/i,
  )
  if (enDayMonthMatch) {
    const day = parseInt(enDayMonthMatch[1], 10)
    const month = EN_MONTH_MAP[enDayMonthMatch[2].toLowerCase()]
    const year = enDayMonthMatch[3] ? parseInt(enDayMonthMatch[3], 10) : undefined
    return diffDaysFromCalendarDate(day, month, year, referenceDate)
  }

  // 5. Định dạng số dd/mm/yyyy hoặc dd/mm
  const slashDateMatch = s.match(/(?<!\d)(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?!\d)/)
  if (slashDateMatch) {
    const day = parseInt(slashDateMatch[1], 10)
    const month = parseInt(slashDateMatch[2], 10) - 1
    const year = slashDateMatch[3] ? parseInt(slashDateMatch[3], 10) : undefined
    return diffDaysFromCalendarDate(day, month, year, referenceDate)
  }

  // 6. Thời lượng tương đối (kiểm tra đơn vị lớn trước để tránh nhầm lẫn)
  const yearMatch = s.match(/(\d+)\s*(?:năm|nam|years?|yrs?|y)(?:\s+(?:trước|truoc|ago)|[^\w\u00C0-\u1EF9]|$)/i)
  if (yearMatch) return parseInt(yearMatch[1], 10) * 365

  const monthMatch = s.match(/(\d+)\s*(?:tháng|thang|months?|mos?)(?:\s+(?:trước|truoc|ago)|[^\w\u00C0-\u1EF9]|$)/i)
  if (monthMatch) return parseInt(monthMatch[1], 10) * 30

  const weekMatch = s.match(/(\d+)\s*(?:tuần|tuan|weeks?|wks?|w)(?:\s+(?:trước|truoc|ago)|[^\w\u00C0-\u1EF9]|$)/i)
  if (weekMatch) return parseInt(weekMatch[1], 10) * 7

  const dayMatch = s.match(/(\d+)\s*(?:ngày|ngay|days?|d)(?:\s+(?:trước|truoc|ago)|[^\w\u00C0-\u1EF9]|$)/i)
  if (dayMatch) return parseInt(dayMatch[1], 10)

  if (/(\d+)\s*(?:giờ|gio|tiếng|tieng|hours?|hrs?|h)(?:\s+(?:trước|truoc|ago)|[^\w\u00C0-\u1EF9]|$)/i.test(s)) return 0

  if (/(\d+)\s*(?:phút|phut|mins?|minutes?|p|m)(?:\s+(?:trước|truoc|ago)|[^\w\u00C0-\u1EF9]|$)/i.test(s)) return 0

  return null
}

export const MAX_CONSECUTIVE_OLD_POSTS_STOP = 3
export const MAX_CONSECUTIVE_SCANNED_POSTS_STOP = 5

/**
 * Pure state machine deciding whether to skip a post and/or stop scrolling a group
 * when posts exceed `maxAgeDays` (default 3 days) or were already scanned before.
 * - Posts older than `maxAgeDays` are ALWAYS skipped.
 * - Unknown timestamps (`ageDays === null`) NEVER reset the consecutive old-post counter.
 * - Stops the group as soon as 3 consecutive old posts (>maxAgeDays) are hit (even if
 *   fewer than 5 total posts were collected — e.g. dead/inactive groups!).
 */
export function evaluateGroupFeedAgeStep(params: {
  ageDays: number | null
  maxAgeDays: number
  isPreviouslyScanned: boolean
  consecutiveOldPosts: number
  consecutiveScannedPosts: number
}): {
  skipPost: boolean
  stopGroup: boolean
  nextConsecutiveOldPosts: number
  nextConsecutiveScannedPosts: number
  stopReason?: 'old_posts' | 'already_scanned'
} {
  if (params.isPreviouslyScanned) {
    const nextScanned = params.consecutiveScannedPosts + 1
    const stop = nextScanned >= MAX_CONSECUTIVE_SCANNED_POSTS_STOP
    return {
      skipPost: true,
      stopGroup: stop,
      nextConsecutiveOldPosts: params.consecutiveOldPosts,
      nextConsecutiveScannedPosts: nextScanned,
      ...(stop ? { stopReason: 'already_scanned' as const } : {}),
    }
  }

  if (params.ageDays !== null && params.ageDays > params.maxAgeDays) {
    const nextOld = params.consecutiveOldPosts + 1
    const stop = nextOld >= MAX_CONSECUTIVE_OLD_POSTS_STOP
    return {
      skipPost: true,
      stopGroup: stop,
      nextConsecutiveOldPosts: nextOld,
      nextConsecutiveScannedPosts: params.consecutiveScannedPosts,
      ...(stop ? { stopReason: 'old_posts' as const } : {}),
    }
  }

  // Fresh post (<= maxAgeDays) resets both streaks; unknown timestamp (null) preserves old-post streak
  const isConfirmedFresh = params.ageDays !== null && params.ageDays <= params.maxAgeDays
  return {
    skipPost: false,
    stopGroup: false,
    nextConsecutiveOldPosts: isConfirmedFresh ? 0 : params.consecutiveOldPosts,
    nextConsecutiveScannedPosts: 0,
  }
}

export const MIN_GROUP_MEMBERS = 10_000

/**
 * Parses a Facebook group member count label (e.g. "4,2K thành viên", "12.5K members",
 * "1,2 triệu thành viên", "4.500 thành viên") into an integer, or null if not matched.
 */
export function parseGroupMemberCount(text?: string | null): number | null {
  if (!text) return null
  const match = text.match(/([\d.,]+)\s*(k|m|n|triệu|trieu|tr|nghin|nghìn)?\+?\s*(?:members|thành\s*viên|thanh\s*vien)/i)
  if (!match) return null

  const rawNum = match[1]
  const unit = (match[2] || '').toLowerCase()
  let num: number
  if (unit) {
    // With a unit (e.g. "4,2K", "12.5K"), comma/dot is a decimal separator
    num = parseFloat(rawNum.replace(',', '.'))
    if (unit === 'k' || unit === 'n' || unit === 'nghin' || unit === 'nghìn') num *= 1_000
    else if (unit === 'm' || unit === 'trieu' || unit === 'triệu' || unit === 'tr') num *= 1_000_000
  } else {
    // Without a unit (e.g. "4.500 thành viên" or "12,345 members"), dot/comma is thousands separator
    num = parseInt(rawNum.replace(/[.,]/g, ''), 10)
  }

  return Number.isFinite(num) ? Math.round(num) : null
}

const MIN_INTERVAL_MINUTES = 1
const MAX_GROUPS = 50
const MIN_GROUPS_PER_ACCOUNT_TURN = 3
const MAX_GROUPS_PER_ACCOUNT_TURN = 6
const TARGET_POSTS_PER_GROUP = 500
const BUSY_RETRY_MS = 60 * 1000
const GROUP_URL_PATTERN = /^https:\/\/(www|m|web)\.facebook\.com\/groups\/[\w.-]+/i
const NUMERIC_OR_SLUG_PATTERN = /^[\w.-]+$/

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const randomBetween = (min: number, max: number): number => min + Math.floor(Math.random() * (max - min))

/** Lowercase and strip Vietnamese diacritics so "tìm việc" matches "tim viec". */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim()
}

/**
 * Chuẩn hoá tiếng lóng, viết tắt, teencode và lỗi gõ phổ biến của người tìm việc trên MXH:
 * - "vc" -> "viec" (khi đi kèm tim, can, xin, kiem, lam, co...)
 * - "timm", "tìn" -> "tim"
 * - "vjec", "vjek", "viecc", "viẹc", "việt" (trong tim viet, can viet...) -> "viec"
 * - "ng" -> "nguoi" (trong can ng, nhan ng, thieu ng...)
 * - "partime", "pat time" -> "part time"
 * - "k", "ko", "kh" -> "khong"
 */
export function normalizeTeencode(norm: string): string {
  return norm
    .replace(/\b(t|c|s|l|k|d|m|p|n)i+m+\b/g, '$1im')
    .replace(/\bvie+c+\b/g, 'viec')
    .replace(/\bvje+[ck]+\b/g, 'viec')
    .replace(/\b(tim|can|xin|kiem|lam|co|muon)\s+viet\b/g, '$1 viec')
    .replace(/\b(can\s+tim|dang\s+tim|dang\s+can|tim|can|xin|kiem|lam|co|muon|cong)\s+vc\b/g, '$1 viec')
    .replace(/\b(can\s+tim|dang\s+tim|dang\s+can|tim|can|xin|kiem|lam|co|muon|cong)\s+cv\b/g, '$1 viec')
    .replace(/\bcv\s+(ke\s*toan|ban\s*hang|van\s*phong|thoi\s*vu|ca\s*ngay|ca\s*dem|part\s*time|full\s*time|phuc\s*vu|tap\s*vu|giao\s*hang|kho)\b/g, 'viec $1')
    .replace(/\bvc\s+(lam|ban\s*hang|part\s*time|ca\s*toi|phuc\s*vu)\b/g, 'viec $1')
    .replace(/\b(can|nhan|thieu|tuyen|tim)\s+ng\b/g, '$1 nguoi')
    .replace(/\b(cog|coq)\s+(viec|vc)\b/g, 'cong viec')
    .replace(/\b(ban|giao)\s+(hag|hanq|hg)\b/g, '$1 hang')
    .replace(/\b(?:partime|pattime|pat\s*time|part-time)\b/g, 'part time')
    .replace(/\b(?:fulltime|fultime|ful\s*time|full-time)\b/g, 'full time')
    .replace(/\b(?:bit|pit|piet)\b/g, 'biet')
    .replace(/\bch[oô]\s*l[aà]o\b/g, 'cho nao')
}

export const DEFAULT_BUYER_INTENT_KEYWORDS: string[] = [
  'cần mua', 'tìm mua', 'cần tìm', 'tìm', 'mua', 'xin giá', 'báo giá',
  'ai có', 'ai bán', 'bác nào có', 'bác nào bán', 'em cần', 'mình cần',
  'pass lại', 'tư vấn giúp', 'cho em hỏi', 'còn không', 'inbox mình',
  'ib mình', 'giá sao', 'bao nhiêu ạ', 'hỏi mua', 'muốn mua', 'cần thuê', 'tìm phòng', 'tìm xe'
]

export const DEFAULT_EXCLUDE_KEYWORDS: string[] = [
  'xả kho', 'sẵn hàng', 'tuyển sỉ', 'tuyển ctv', 'tuyển cộng tác viên',
  'bảng giá', 'free ship', 'freeship', 'ship cod', 'bảo hành', 'chính sách',
  'combo', 'new seal', 'tài xỉu', 'cờ bạc', 'vay vốn',
  'hoa hồng', 'kiếm tiền online', 'kiếm tiền tại nhà', 'tuyển dụng',
  'tuyển gấp', 'lcb', 'lương cơ bản', 'phụ cấp', 'quyền lợi',
  'lắp mạng', 'lắp wifi', 'fpt', 'viettel', 'vnpt', 'lắp camera', 'cáp quang', 'sim 4g',
  'mỗi mẫu', 'mẫu', 'thanh lý', 'thanh lí', 'trả góp', 'góp', 'giá rẻ', 'sale rẻ', 'siêu rẻ',
  'giá để trong ảnh', 'miễn phí vận chuyển', 'lắp đặt tận nhà',
  'liệt sĩ', 'mộ liệt sĩ', 'rơi giấy tờ', 'nhặt được cccd', 'tai nạn', 'từ thiện',
  'phòng trọ', 'nhà trọ', 'tìm phòng trọ', 'cho thuê phòng', 'cho thuê nhà',
  'phòng khép kín', 'wc khép kín', 'gác xép', 'ở ghép', 'tìm người ở ghép',
  'pass phòng', 'nhượng phòng', 'tiền cọc', 'thuê lâu dài', 'ở luôn', 'trống phòng', 'còn phòng',
  'xe ghép', 'nhà xe', 'taxi', 'xe tiện chuyến', 'bao xe', 'xe dịch vụ', 'xe đi chung', 'xe 5 chỗ', 'xe 7 chỗ', 'gửi hàng siêu tốc'
]

export const SPAM_SELLER_PATTERNS = [
  /(?:hotline|zalo|sđt|sdt|liên hệ|lh|call|phone)\s*[:.-]?\s*(?:0|\+84)[3|5|7|8|9](?:[0-9][.-]?\s*){7,9}\b/i,
  /(?:stk|số tài khoản|ngân hàng|mb bank|vietcombank|techcombank|vietinbank)\s*[:.-]?\s*\d{6,15}/i,
  /(?:địa chỉ shop|địa chỉ kho|showroom|store)\s*[:.-]/i,
  /(?:shopee\.vn|lazada\.vn|tiktok\.com|tiki\.vn)\/[\w./?=&#%-]+/i,
  /#(?:sale|xakho|hangchinhhang|giare|order|shipcod)\b/i,
]

/** Các mẫu bài đăng cho thuê phòng trọ, nhà trọ, tìm phòng, ở ghép, bất động sản */
export const ROOM_RENTAL_PATTERNS = [
  // 1. Trực diện phòng trọ, nhà trọ, xóm trọ, khu trọ, chung cư mini, ccmn
  /\b(?:phong\s*tro|nha\s*tro|tim\s*(?:phong\s*)?tro|xom\s*tro|khu\s*tro)\b/,
  /\b(?:cho\s*thue\s*phong|thue\s*phong(?:\s*tro)?|cho\s*thue\s*nha|thue\s*nha\s*nguyen\s*can|can\s*ho\s*mini|chung\s*cu\s*mini|ccmn)\b/,
  /\b(?:cho\s*thue\s*mat\s*bang|cho\s*thue\s*ki\s*ot|cho\s*thue\s*kios)\b/,
  /\b(?:o\s*ghep|tim\s*(?:ban|nguoi)\s*o\s*ghep|nam\s*o\s*ghep|nu\s*o\s*ghep|pass\s*phong|nhuong\s*phong|sang\s*nhuong\s*phong)\b/,

  // 2. Đặc trưng tiện nghi phòng trọ / phòng khép kín / gác xép
  /\b(?:wc|nvs|ve\s*sinh)\s*(?:khep\s*kin|rieng)\b/,
  /\b(?:phong\s*khep\s*kin|khep\s*kin\s*hoan\s*toan)\b/,
  /\b(?:gac\s*xep|gac\s*lung|co\s*gac)\b/,

  // 3. Quy định thuê / cọc phòng / chi phí điện nước phòng trọ
  /\b(?:thue\s*lau\s*dai|tien\s*phong|gia\s*phong)\b/,
  /\b(?:dien\s*\d+k|nuoc\s*\d+k|dien\s*nuoc\s*gia\s*dan|dien\s*nuoc\s*gia\s*nha\s*nuoc|nuoc\s*may)\b/,
  /\b(?:gio\s*giac\s*tu\s*do|khong\s*chung\s*chu|ko\s*chung\s*chu|khoa\s*van\s*tay|cong\s*van\s*tay)\b/,
  /\b(?:dat\s*coc\s*phong|giu\s*phong|coc\s*phong)\b/,
  /(?<!ko\s)(?<!khong\s)\bco\s*coc\b(?!\s*ko)(?!\s*khong)/,
]

export function isRoomRentalPost(normContent: string, teencodeContent: string): boolean {
  for (const p of ROOM_RENTAL_PATTERNS) {
    if (p.test(normContent) || p.test(teencodeContent)) {
      return true
    }
  }

  // Tổ hợp cho thuê phòng trọ (trống/còn phòng + tiện nghi hoặc cọc/thuê)
  const hasRoomAvailability =
    /\b(?:trong|con|con\s*trong|co)\s+(?:\d+\s+)?(?:phong|p)\b/.test(normContent) ||
    /\b(?:o\s*luon|vao\s*o\s*(?:luon|ngay)|o\s*ngay|don\s*(?:vao|den)\s*o)\b/.test(normContent)

  const hasRoomFacilityOrCondition =
    /\b(?:dieu\s*hoa|nong\s*lanh|khep\s*kin|ban\s*cong|ke\s*bep|tu\s*bep|thue|coc|dat\s*coc|dien\s*nuoc)\b/.test(normContent)

  if (hasRoomAvailability && hasRoomFacilityOrCondition) {
    return true
  }

  return false
}

/** Tên tài khoản chuyên đăng tin xe ghép, taxi, nhà xe, dịch vụ vận chuyển */
export const TRANSPORT_AUTHOR_PATTERN =
  /\b(?:xe\s*ghep|nha\s*xe|taxi|xe\s*tien\s*chuyen|xe\s*dich\s*vu|tong\s*dai\s*xe|van\s*tai|xe\s*khach|chuyen\s*xe|lai\s*xe\s*dich\s*vu)\b/i

/** Các mẫu bài đăng quảng cáo dịch vụ xe ghép, taxi, nhà xe, bao xe, gửi hàng */
export const TRANSPORT_SERVICE_PATTERNS = [
  /\b(?:xe\s*ghep|xe\s*tien\s*chuyen|xe\s*di\s*chung|xe\s*tien\s*duong)\b/,
  /\b(?:tong\s*dai\s*(?:xe|taxi)|taxi\s*(?:duong\s*dai|gia\s*dinh|lien\s*tinh|san\s*bay|noi\s*bai))\b/,
  /\b(?:bao\s*xe|di\s*ghep|chuyen\s*xe|nhan\s*cho\s*khach|don\s*tra\s*tan\s*noi|xe\s*don\s*tra|tra\s*tan\s*noi)\b/,
  /\b(?:xe\s*[457]\s*cho|xe\s*16\s*cho|xe\s*limousine|limousine)\b/,
  /\b(?:gui\s*hang\s*sieu\s*toc|nhan\s*gui\s*hang|xe\s*tai\s*cho\s*hang|cho\s*thue\s*xe\s*tu\s*lai|thue\s*xe\s*du\s*lich)\b/,
  /\b\d+k\s*\/\s*1?\s*km\b/,
  /\b(?:bao\s*xe|xe\s*ghep).*?\d+k\b/,
  /\b\d+k\s*(?:=>|->|-)\s*\d+k\b/,
]

export function isTransportServicePost(normContent: string, teencodeContent: string): boolean {
  for (const p of TRANSPORT_SERVICE_PATTERNS) {
    if (p.test(normContent) || p.test(teencodeContent)) {
      return true
    }
  }
  return false
}

/** Tên tài khoản chuyên Spa, thẩm mỹ viện, clinic, nail, mi */
export const SPA_AUTHOR_PATTERN =
  /\b(?:spa\b|tham\s*my|tmv|beauty|clinic|nail|nails|mi\s*xinh|noi\s*mi|phun\s*xam|vien\s*tham\s*my|duong\s*sinh|tri\s*mun|triet\s*long|tiem\s*filler|cham\s*soc\s*da|eyelash|skincare)\b/i

/** Các mẫu bài viết quảng cáo, bảng giá, khóa học, bán đồ nghề của Spa đối thủ */
export const SPA_COMPETITOR_PATTERNS = [
  /\b(?:bang\s*gia|uu\s*dai\s*(?:\d+|khung|soc|dac\s*biet)|giam\s*(?:gia\s*)?\d+%?|sale\s*\d+%|dong\s*gia\s*\d+k|tang\s*(?:ngay|kem)|bao\s*hanh\s*tron\s*doi|voucher|check\s*in\s*giam|combo\s*(?:lam\s*dep|spa|tri\s*mun|triet\s*long))\b/,
  /\b(?:cay\s*(?:trang|dna|collagen|ha)|tiem\s*(?:meso|filler|botox|tan\s*mo|bap\s*tay|cam|moi)|nang\s*mui|cat\s*mi|phun\s*(?:moi|may|mi)|dieu\s*khac\s*chan\s*may|khu\s*tham\s*moi)\b/,
  /\b(?:nhan\s*(?:lam|khach)\s*(?:nail|mi|spa|mong)|nhan\s*khach\s*(?:tai\s*nha|tan\s*nha)|nhan\s*len\s*mau\s*nail)\b/,
  /\b(?:tuyen\s*mau|can\s*mau|mau\s*mien\s*phi|tuyen\s*hoc\s*vien|khoa\s*hoc\s*spa|dao\s*tao\s*(?:hoc\s*vien|spa|nghe)|day\s*nghe\s*spa|hoc\s*phi|day\s*nail|day\s*noi\s*mi)\b/,
  /\b(?:thanh\s*ly\s*(?:may|giuong|do\s*spa|do\s*nail|den\s*led)|sang\s*nhuong\s*spa|chuyen\s*nhuong\s*spa|si\s*my\s*pham|kem\s*tron|phan\s*phoi\s*my\s*pham|dai\s*ly\s*my\s*pham)\b/,
]

export function isSpaCompetitorPost(normContent: string, teencodeContent: string): boolean {
  for (const p of SPA_COMPETITOR_PATTERNS) {
    if (p.test(normContent) || p.test(teencodeContent)) {
      return true
    }
  }
  return false
}

/** Các mẫu bài viết bán hàng, thanh lý, thương mại của Shop / Cá nhân */
export const HARD_SELLER_PATTERNS = [
  // Các từ khóa bán hàng: Mỗi mẫu, sale rẻ, thanh lý, trả góp, giá...
  /\b(?:moi\s*mau|moi\s*loai|moi\s*size|moi\s*mau\s*e\s*con|con\s*\d+c\b|con\s*\d+\s*cai|con\s*it\s*mau)\b/,
  /\b(?:sale\s*re|gia\s*re|sieu\s*re|re\s*nhat|re\s*nhu\s*cho|re\s*beo|re\s*cho\s*bac\s*nao\s*can)\b/,
  /\b(?:thanh\s*ly|thanh\s*li|xa\s*thanh\s*ly|thanh\s*ly\s*gap|thanh\s*ly\s*nhanh|thanh\s*ly\s*re)\b/,
  /\b(?:tra\s*gop|ho\s*tro\s*tra\s*gop|gop\s*0%|ban\s*tra\s*gop|gop\s*qua\s*cccd|lai\s*suat\s*0%|gop\s*ngay|mua\s*gop)\b/,
  /\b(?:gia\s*e\s*de|gia\s*trong\s*anh|gia\s*de\s*trong\s*anh|gia\s*cong\s*khai|gia\s*mem|gia\s*tot|bao\s*gia|ha\s*gia|giam\s*gia)\b/,
  /\b(?:mien\s*phi\s*van\s*chuyen|lap\s*dat\s*tan\s*nha|giao\s*hang\s*tan\s*nha|van\s*chuyen\s*tan\s*nha)\b/,
  /\b(?:tu\s*quan\s*ao|ban\s*ghe|tu\s*bep|ke\s*tivi|sofa|giuong\s*ngu)\b/,
  // Dịch vụ sửa chữa, công trình, thông tắc cống, hút bể phốt, điện nước
  /\b(?:thong\s*tac|hut\s*be\s*phot|bon\s*cau|ong\s*thoat\s*nuoc|sua\s*chua\s*dien\s*nuoc|chong\s*tham|khoan\s*cat\s*be\s*tong|ve\s*sinh\s*moi\s*truong|sua\s*dieu\s*hoa|nap\s*gas\s*dieu\s*hoa|sua\s*may\s*giat)\b/,
  /\b(?:khao\s*sat\s*mien\s*phi|bao\s*gia\s*ro\s*rang|thi\s*cong\s*nhanh)\b/,
  // Dịch vụ nhà mạng, viễn thông, lắp wifi / internet / camera / sim data
  /\b(?:lap\s*mang|lap\s*dat\s*mang|lap\s*wifi|lap\s*dat\s*wifi|lap\s*internet|lap\s*camera|lap\s*dat\s*camera)\b/,
  /\b(?:dang\s*k[yi]\s*lap\s*mang|dang\s*k[yi]\s*wifi|dang\s*k[yi]\s*mang)\b/,
  /\b(?:fpt|viettel|vnpt|vinaphone|mobifone)\s*(?:telecom|wifi|internet|mang|fiber)\b/,
  /\b(?:wifi\s*fpt|mang\s*fpt|wifi\s*viettel|mang\s*viettel|wifi\s*vnpt|mang\s*vnpt)\b/,
  /\b(?:cap\s*quang|cuoc\s*mang|goi\s*cuoc\s*mang|goi\s*cuoc\s*internet|router\s*wifi|modem\s*wifi)\b/,
  /\b(?:sim\s*4g|sim\s*5g|sim\s*so\s*dep|sim\s*data|dang\s*ky\s*4g|dang\s*ky\s*5g)\b/,
  // Miễn phí ship, freeship, ship cod, giao hàng tận nơi
  /\b(?:mien\s*phi\s*ship|free\s*ship|freeship|ship\s*cod|ship\s*toan\s*quoc|dong\s*kiem|ship\s*tan\s*noi|giao\s*tan\s*noi)\b/,
  // Bán điện thoại, máy tính, xe cộ, đồ công nghệ
  /\b(?:mua\s*ban|trao\s*doi|sua\s*chua)\s*(?:dien\s*thoai|xe\s*may|o\s*to|laptop|may\s*tinh)\b/,
  /\b(?:zin\s*all|net\s*keng|pin\s*zin|khong\s*spa|bao\s*check\s*test|bao\s*test|bao\s*hanh\s*\d+\s*(?:thang|ngay)|chinh\s*hang|nguyen\s*seal)\b/,
  /\b(?:pro\s*max|iphone|galaxy\s*s\d+|macbook|ipad|airpods)\b/,
  // Bán xe cộ, xe máy, ô tô
  /\b(?:chinh\s*chu\s*can\s*ban|xe\s*chinh\s*chu|bien\s*so|may\s*em|giay\s*to\s*day\s*du|odo\s*\d+)\b/,
  // Báo giá bán hàng, xả hàng, giảm giá, thanh lý
  /\b(?:gia\s*de\s*tiep\s*can|chi\s*\d+[.x]+|chi\s*\d+k|gia\s*yeu\s*thuong|gia\s*chi\s*\d+|gia\s*hat\s*de|gia\s*cong\s*khai)\b/,
  /\b\d+k\s+(?:mien\s*phi\s*ship|free\s*ship|freeship|ship)\b/,
  /\b(?:xa\s*kho|san\s*hang|chuyen\s*si|si\s*le|gia\s*si|gia\s*le|thanh\s*ly\s*gia\s*re|gia\s*sale|sale\s*\d+%|dong\s*gia\s*\d+k?)\b/,
  /\b(?:pass\s*lai|pass\s*nhanh|thanh\s*ly\s*nhanh)\b/,
  // Bán chăn ga, đệm, đồ gia dụng, nội thất
  /\b(?:chan\s*ga|ruot\s*bong|chan\s*long|nem|chieu\s*dieu\s*hoa|chan\s*coco)\b/,
  /\b(?:thanh\s*ly\s*ban|thanh\s*ly\s*ghe|thanh\s*ly\s*tu|thanh\s*ly\s*ke)\b/,
  // Bất động sản, cho thuê nhà, chung cư, phòng trọ, đất nền
  /\b(?:quy\s*can|cho\s*thue\s*sun|can\s*ho|chung\s*cu|phong\s*ngu|full\s*do|nguyen\s*ban|gia\s*tung\s*can)\b/,
  /\b(?:cho\s*thue\s*nha|cho\s*thue\s*phong|phong\s*tro|nha\s*tro|tim\s*phong\s*tro|o\s*ghep)\b/,
  /\b(?:bat\s*dong\s*san|bds|dat\s*nen|so\s*do|so\s*hong|chinh\s*chu\s*gui\s*ban)\b/,
  // Thời trang, mỹ phẩm, ăn uống, bánh ngọt
  /\b(?:freesize|free\s*size|bang\s*size|du\s*size|chat\s*vai|chuyen\s*order)\b/,
  /\b(?:an\s*vat|menu|com\s*hop|tra\s*sua|dat\s*mon|ship\s*do\s*an|tiem\s*banh|bakery|banh\s*sinh\s*nhat|dat\s*banh|banh\s*kem|banh\s*ngot|banh\s*xinh|lich\s*tiec|inbox\s*de\s*dat)\b/,
  // Số điện thoại bán hàng có dấu chấm (0363.182.999 // 0335.105.745)
  /(?:0|\+84)[3|5|7|8|9]\d{1,2}[.-]\d{3}[.-]\d{3,4}/,
]

/**
 * Subset of HARD_SELLER_PATTERNS that unambiguously indicate commercial/shop product sales
 * (excludes dotted phone numbers like 0828.931.362 because factory HR posts frequently format phone numbers with dots).
 */
const DOTTED_PHONE_SELLER_PATTERN = /(?:0|\+84)[3|5|7|8|9]\d{1,2}[.-]\d{3}[.-]\d{3,4}/
const STRICT_SHOP_PRODUCT_PATTERNS = HARD_SELLER_PATTERNS.filter(
  (p) => p.source !== DOTTED_PHONE_SELLER_PATTERN.source,
)

/** Các bài viết tin tức xã hội, tìm người thân/liệt sĩ, rơi đồ, tai nạn, từ thiện không liên quan đến tìm việc */
export const COMMUNITY_NON_JOB_PATTERNS = [
  // Liệt sĩ, tâm linh, tìm mộ, hài cốt
  /\b(?:liet\s*si|ls\s*que|hai\s*cot|mo\s*liet\s*si|nghia\s*trang|hy\s*sinh|tu\s*si|cau\s*sieu|phong\s*sinh|niem\s*phat|kinh\s*phat)\b/,
  // Rơi đồ, nhặt được giấy tờ, CCCD
  /\b(?:nhat\s*duoc|roi\s*giay\s*to|roi\s*vi|nhat\s*duoc\s*vi|nhat\s*duoc\s*cccd|roi\s*cccd|tim\s*giay\s*to|tim\s*do\s*that\s*lac|tim\s*cho|tim\s*meo)\b/,
  // Tai nạn, chia buồn, đám tang
  /\b(?:tai\s*nan|tngt|va\s*cham\s*giao\s*thong|cap\s*cuu|tu\s*vong|qua\s*doi|chia\s*buon|xin\s*chia\s*buon|dam\s*tang|vinh\s*biet|an\s*nghi)\b/,
  // Từ thiện, cứu trợ, hoàn cảnh khó khăn
  /\b(?:quyen\s*gop|tu\s*thien|ung\s*ho|hoan\s*canh\s*kho\s*khan|la\s*lanh\s*dum\s*la\s*rach|keu\s*goi\s*ung\s*ho|manh\s*thuong\s*quan)\b/,
  // Cảnh báo lừa đảo, bóc phốt
  /\b(?:canh\s*bao\s*lua\s*dao|boc\s*phot|phot\s*lua\s*dao|can\s*than\s*bi\s*lua|tra\s*no|doi\s*no)\b/,
]

/** Dấu hiệu đặc trưng cho thấy bài viết của ỨNG VIÊN đang tìm việc thật sự */
export const CANDIDATE_SEEKING_PATTERNS = [
  /\b(?:tim\s*viec|xin\s*viec|can\s*viec|kiem\s*viec|muon\s*tim\s*viec|can\s*tim\s*viec|dang\s*can\s*viec|dang\s*tim\s*viec)\b/,
  /\b(?:tim\s*(?:vc|cv)|xin\s*(?:vc|cv)|can\s*(?:vc|cv)|kiem\s*(?:vc|cv)|can\s*tim\s*(?:vc|cv)|dang\s*tim\s*(?:vc|cv)|dang\s*can\s*(?:vc|cv)|tim\s*job|xin\s*job|can\s*job|kiem\s*job)\b/,
  /\b(?:xin\s*di\s*lam|muon\s*di\s*lam|can\s*di\s*lam|di\s*lam\s*ngay|di\s*lam\s*luon|di\s*lam\s*lien|co\s*the\s*di\s*lam|ok\s*e\s*di\s*lam|ok\s*em\s*di\s*lam)\b/,
  /\b(?:dinh\s*huong\s*lam\s*lau\s*dai|yc\s*it\s*kinh\s*nghiem|it\s*kinh\s*nghiem|chua\s*co\s*kinh\s*nghiem|chua\s*co\s*kn)\b/,
  /\b(?:em\s*sinh\s*vien|minh\s*sinh\s*vien|chau\s*sinh\s*vien|em\s*sv|chau\s*sv|minh\s*sv)\b/,
  /\b(?:em|minh|toi|chau|e)\s*(?:sinh\s*nam|sn)\s*(?:19\d{2}|20\d{2}|[89]\d|2k\d?)\b/,
  /\b(?:sn|sinh\s*nam)\s*(?:19\d{2}|20\d{2}|[89]\d|2k\d?).*(?:tim|can|xin|muon|viec|di\s*lam)\b/,
  /\b(?:em|minh|chau|e|nam|nu)\s*\d{1,2}\s*tuoi.*(?:tim|can|xin|muon|viec|di\s*lam)\b/,
  /\b(?:ai\s*co\s*viec|ai\s*biet\s*(?:cho|o\s*dau)|co\s*cho\s*nao|co\s*ai\s*nhan)\b/,
  /\b(?:can\s*viec|tim\s*viec|xin\s*viec)\s+(?:gap|nhanh|ngay|luon)\b/,
]

export const RECRUITER_AUTHOR_PATTERN =
  /^(?:hr\b|tuyen\s*dung|nhan\s*su|viec\s*lam|cty\b|cong\s*ty\b)|\b(?:hr|job|hdjob|tuyen\s*dung|nhan\s*su|viec\s*lam|recruiter|headhunter|agency)\b/i

/** Chạy trên chuỗi đã chuẩn hoá không dấu (normContent) để tránh lỗi ranh giới từ \b với dấu tiếng Việt */
export const RECRUITER_NORMALIZED_PATTERNS = [
  /\btuyen\s*dung\b/,
  /\btuyen\s*gap\b/,
  /\blcb\b/,
  /\bpvtt\b/,
  /(?<!ai\s)(?<!nao\s)(?<!dang\s)(?<!can\s)\btuyen\s+(?:gap|them|moi|lien\s*tuc|so\s*luong|cong\s*nhan|nhan\s*vien|lao\s*dong|ldpt|nam|nu|tho|bao\s*ve|tap\s*vu|tai\s*xe|lai\s*xe|phuc\s*vu|phu\s*bep|ban\s*hang|thu\s*ngan|kho|dong\s*goi|lap\s*rap|ky\s*thuat|ke\s*toan|sale|tu\s*van|cong\s*tac\s*vien|ctv|si)\b/,
  /\b(?:luong\s*(?:&|va)\s*phu\s*cap|luong\s*co\s*ban|tong\s*phu\s*cap|tro\s*cap\s*ky\s*thuat|tong\s*thu\s*nhap)\b|\b(?:phu\s*cap|muc\s*luong|thu\s*nhap)(?:\s*[:.-]|\b)/,
  /\b(?:mo\s*ta\s*cong\s*viec|yeu\s*cau\s*(?:cong\s*viec|ung\s*vien)|nop\s*ho\s*so)\b|\b(?:quyen\s*loi|ho\s*so\s*(?:bao\s*gom|gom))(?:\s*[:.-]|\b)/,
  /\b(?:chuyen\s*can|tham\s*nien|an\s*ca\s*mien\s*phi|ho\s*tro\s*an\s*ca|dao\s*tao\s*khi\s*nhan\s*viec|phong\s*van\s*truc\s*tiep|ung\s*tuyen\s*ngay)\b/,
  /\b(?:co\.?\s*ltd|cong\s*ty\s*tnhh|cong\s*ty\s*co\s*phan|(?:mo|tao)\s*co\s*hoi\s*cho\s*ung\s*vien)\b/,
]

const RECRUITING_PHRASE_PATTERN = /\b(?:can|dang)\s+tuyen\b/
const SALARY_OR_BENEFIT_PATTERNS = [
  /\b(?:quyen\s*loi|phu\s*cap|tro\s*cap|luong|thu\s*nhap|hoa\s*hong|che\s*do|thuong)\b/,
  /\b\d{1,3}(?:[.,]\d{3})+(?:\s*(?:d|vnd))?\b/,
  /\b\d+(?:[.,-]\d+)?\s*(?:tr|trieu|k|nghin|ngan|cu|m)\b/,
]

export interface EvaluationResult {
  matched: boolean
  matchedKeywords: string[]
  rejectReason?: string
}

/**
 * Nhận diện câu hỏi tìm việc của người lao động:
 * - "Có cty nào tuyển nữ không ạ"
 * - "Tuyển nam có cty nào thời vụ không mn"
 * - "Có cty nào thời vụ không ạ"
 * - "Cho e hỏi ở đây có cty nào tuyển..."
 * - "Quanh KCN Đồng Văn có cty nào tuyển ko"
 */
export const CANDIDATE_INQUIRY_PATTERN =
  /\b(?:co\s+(?:cty|cong\s*ty|cho|quan|xuong|noi|kcn)\s+(?:nao\s+)?(?:dang\s+)?(?:tuyen|nhan|thoi\s*vu|can\s*nguoi)|(?:ai\s*biet|cho\s*e\s*hoi|cho\s*em\s*hoi|mn\s*cho\s*e\s*hoi)\s+(?:o\s*dau|cho\s*nao|cty\s*nao|cong\s*ty\s*nao)?.*(?:tuyen|nhan|thoi\s*vu|can\s*nguoi)|(?:quanh|o)\s+(?:day|khu\s*vuc|kcn|dong\s*van|ha\s*nam)\s+co\s+(?:cty|cong\s*ty|cho|xuong).*(?:tuyen|nhan)|co\s+viec\s+gi\s+(?:lam|cho|thoi\s*vu)|ai\s+tuyen\s+(?:gi|nam|nu|thoi\s*vu|ldpt)\s+(?:khong|ko|\?))\b/i

/**
 * Tự động nhận diện bản tin tuyển dụng dài có cấu trúc (Structured Recruiter JD).
 * Thường dài >= 250 ký tự và có từ 2 mục trở lên: Địa điểm:, Công việc:, Thu nhập:, Yêu cầu:, Quyền lợi:, Liên hệ:...
 */
export function isStructuredRecruiterJD(content: string): boolean {
  if (content.length < 250) return false
  const norm = normalizeText(content)
  const sections = [
    /\b(?:dia\s*diem|khu\s*vuc|dia\s*chi)\s*[:.-]/,
    /\b(?:cong\s*viec|mo\s*ta)\s*[:.-]/,
    /\b(?:thu\s*nhap|muc\s*luong|luong)\s*[:.-]/,
    /\b(?:yeu\s*cau|ho\s*so)\s*[:.-]/,
    /\b(?:quyen\s*loi|che\s*do)\s*[:.-]/,
    /\b(?:lien\s*he|ung\s*tuyen|sdt|zalo|hotline)\s*[:.-]/,
    /\b(?:thoi\s*gian|lich\s*(?:nghi|lam))\s*[:.-]/,
  ]
  let hitCount = 0
  for (const sec of sections) {
    if (sec.test(norm)) hitCount++
  }
  return hitCount >= 2
}

/** Returns true when a Facebook author label represents an anonymous group participant. */
export function isAnonymousAuthorName(authorName?: string): boolean {
  const norm = normalizeText(
    (authorName || '')
      .replace(/^[💬📌]\s*/gu, '')
      .replace(/\s*\(\d+\s*cmt\s*xin\s*việc\)\s*$/iu, ''),
  )
  if (!norm) return true
  return /^(?:nguoi\s*tham\s*gia\s*an\s*danh|thanh\s*vien\s*an\s*danh|an\s*danh|anonymous\s*participant|anonymous\s*member|anonymous|thanh\s*vien\s*nhom|group\s*member)(?:\s+\d+)?$/i.test(
    norm,
  )
}

/** Làm sạch text bài viết (bỏ rác tên tác giả, tên nhóm, nút bấm Thích/Bình luận của Facebook) để đếm số từ chuẩn xác */
export function getCleanPostWords(text: string, authorName = '', groupName = ''): string[] {
  let clean = text
  if (authorName && authorName.length > 2) {
    clean = clean.split(authorName).join(' ')
  }
  if (groupName && groupName.length > 2) {
    clean = clean.split(groupName).join(' ')
  }

  // Loại bỏ các từ rác giao diện Facebook và mốc thời gian an toàn với Unicode tiếng Việt
  const junkWords = [
    'người tham gia ẩn danh', 'thành viên ẩn danh', 'anonymous participant', 'anonymous member',
    'thích', 'bình luận', 'chia sẻ', 'chia', 'sẻ', 'like', 'comment', 'share',
    'gửi', 'send', 'xem thêm', 'see more', 'ẩn bớt', 'xem bản dịch', 'phù hợp nhất',
    'tất cả bình luận', 'người đóng góp nhiều nhất', 'quản trị viên', 'tác giả',
    'thành viên nhóm', 'công khai', 'vừa xong', 'hôm qua', 'just now', 'yesterday',
    'phút', 'giờ', 'tiếng', 'ngày', 'tháng', 'tuần', 'năm', 'trước', 'ago', 'facebook'
  ]

  for (const w of junkWords) {
    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    clean = clean.replace(new RegExp(`(^|\\s|[.,!?;:()\\/\\-\\[\\]{}"'\`“”])${escaped}($|\\s|[.,!?;:()\\/\\-\\[\\]{}"'\`“”])`, 'gi'), ' ')
  }

  return clean.trim().split(/\s+/).filter((w) => w.length > 0 && !/^[\p{P}\p{S}\d]+$/u.test(w))
}

export function evaluatePostMatch(
  content: string,
  config: Pick<ScannerConfig, 'keywords' | 'intentKeywords' | 'excludeKeywords' | 'autoFilterSpam' | 'maxPostLength' | 'industryMode'>,
  authorName?: string,
  groupName?: string
): EvaluationResult {
  // Loại bỏ tên nhóm khỏi nội dung để tên nhóm (VD: "Việc Làm Hà Nam - Tìm Việc Hà Nam")
  // không tự động biến bài viết rỗng thành bài viết khớp từ khóa "tìm việc" / "việc làm"!
  let effectiveContent = content
  if (groupName && groupName.length > 2) {
    effectiveContent = effectiveContent.split(groupName).join(' ')
  }

  const normContent = normalizeText(effectiveContent)
  const teencodeContent = normalizeTeencode(normContent)
  if (!normContent || normContent.length < 5) {
    return {
      matched: false,
      matchedKeywords: [],
      rejectReason: 'Bài viết không có nội dung chữ thực tế (rỗng hoặc chỉ có ảnh/banner quảng cáo)',
    }
  }

  // 1. Kiểm tra từ khóa LOẠI TRỪ (Exclude / Blacklist)
  const excludeList = config.excludeKeywords ?? []
  for (const exKw of excludeList) {
    const normEx = normalizeText(exKw.trim())
    if (normEx.length > 0 && (normContent.includes(normEx) || teencodeContent.includes(normEx))) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: `Trúng từ khóa loại trừ: "${exKw}"`,
      }
    }
  }

  // ==========================================
  // CHẾ ĐỘ: SPA & LÀM ĐẸP (SPA_BEAUTY)
  // ==========================================
  if (config.industryMode === 'SPA_BEAUTY') {
    if (config.autoFilterSpam !== false) {
      // Chặn triệt để bài viết phòng trọ và xe ghép
      if (isRoomRentalPost(normContent, teencodeContent)) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: 'Phát hiện bài viết cho thuê phòng trọ/nhà trọ/bất động sản',
        }
      }
      if (isTransportServicePost(normContent, teencodeContent)) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: 'Phát hiện bài viết dịch vụ xe ghép/taxi/nhà xe/vận tải',
        }
      }
      if (authorName && TRANSPORT_AUTHOR_PATTERN.test(normalizeText(authorName))) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: `Phát hiện tài khoản nhà xe/xe ghép ("${authorName}")`,
        }
      }

      // Chặn tài khoản Spa / Thẩm Mỹ / Clinic / Nail / Mi đối thủ
      if (authorName && SPA_AUTHOR_PATTERN.test(normalizeText(authorName))) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: `Phát hiện tài khoản Spa/Thẩm mỹ/Nail/Mi đối thủ ("${authorName}")`,
        }
      }

      // Chặn bài quảng cáo dịch vụ / bảng giá / tuyển mẫu / khóa học của Spa đối thủ
      if (isSpaCompetitorPost(normContent, teencodeContent)) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: 'Phát hiện bài quảng cáo dịch vụ/bảng giá/khóa học của Spa đối thủ',
        }
      }

      // Giới hạn độ dài bài nếu có cài đặt
      const cleanWords = getCleanPostWords(content, authorName, groupName)
      const maxWords = (config.maxPostLength && config.maxPostLength > 0) ? config.maxPostLength : 100
      if (cleanWords.length > maxWords) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: `Bài viết dài hơn ${maxWords} từ (${cleanWords.length} từ - bài PR/quảng cáo của Spa đối thủ)`,
        }
      }

      // Chặn bài viết rỗng hoặc cụt ngủn
      if (cleanWords.length < 2) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: `Bài viết không có nội dung thực tế (${cleanWords.length} từ)`,
        }
      }

      // Chặn link sàn TMĐT / Hotline shop
      for (const pattern of SPAM_SELLER_PATTERNS) {
        if (pattern.test(content)) {
          return {
            matched: false,
            matchedKeywords: [],
            rejectReason: 'Phát hiện bài bán hàng/quảng cáo của shop (Hotline/STK/Link sàn TMĐT)',
          }
        }
      }
    }

    // Khớp từ khóa quét của Spa (trị mụn, nặn mụn, triệt lông, tắm trắng, làm nail...)
    const targetMatched = findMatchedKeywords(effectiveContent, config.keywords)
    if (targetMatched.length === 0) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: 'Không trùng bất kỳ từ khóa nào trong danh sách bạn đã cài đặt',
      }
    }

    return {
      matched: true,
      matchedKeywords: targetMatched,
    }
  }

  // ==========================================
  // CHẾ ĐỘ: TUYỂN DỤNG & VIỆC LÀM (RECRUITMENT)
  // ==========================================
  // Nhận diện nếu bài là câu hỏi tìm việc của ứng viên (VD: "Có cty nào tuyển nữ ko", "Tuyển nam có cty nào thời vụ ko")
  const isCandidateInquiryMatch =
    CANDIDATE_INQUIRY_PATTERN.test(normContent) || CANDIDATE_INQUIRY_PATTERN.test(teencodeContent)

  // Nhận diện nếu bài có dấu hiệu rõ ràng của ứng viên đang tìm việc (hỗ trợ cả teencode, viết tắt, ngữ nghĩa tự nhiên)
  const isCandidateSeeking =
    isCandidateInquiryMatch ||
    CANDIDATE_SEEKING_PATTERNS.some((p) => p.test(normContent) || p.test(teencodeContent)) ||
    CANDIDATE_INTENT_PATTERNS.some((p) => p.test(normContent) || p.test(teencodeContent))

  // 2. Kiểm tra bộ nhận diện bài viết bán hàng của Shop & bài đăng Tuyển dụng của HR/Công ty
  if (config.autoFilterSpam !== false) {
    // Chặn triệt để 100% tất cả các bài viết cho thuê phòng trọ, nhà trọ, tìm phòng trọ, ở ghép
    if (isRoomRentalPost(normContent, teencodeContent)) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: 'Phát hiện bài viết cho thuê phòng trọ/nhà trọ/ở ghép/bất động sản',
      }
    }

    // Chặn triệt để 100% tất cả các bài viết quảng cáo dịch vụ xe ghép, taxi, nhà xe, vận tải
    if (isTransportServicePost(normContent, teencodeContent)) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: 'Phát hiện bài viết dịch vụ xe ghép/taxi/nhà xe/vận chuyển hành khách',
      }
    }

    if (authorName && TRANSPORT_AUTHOR_PATTERN.test(normalizeText(authorName))) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: `Phát hiện tài khoản nhà xe/dịch vụ xe ghép/taxi ("${authorName}")`,
      }
    }

    if (authorName && RECRUITER_AUTHOR_PATTERN.test(normalizeText(authorName))) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: `Phát hiện tài khoản nhà tuyển dụng/HR ("${authorName}")`,
      }
    }

    // Tự động lọc các bài viết quá dài (quy tắc: bản tin tuyển dụng dài của HR/đối thủ)
    const cleanWords = getCleanPostWords(content, authorName, groupName)
    const maxWords = (config.maxPostLength && config.maxPostLength > 0) ? config.maxPostLength : 30
    if (!isCandidateSeeking && cleanWords.length > maxWords) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: `Bài viết dài hơn ${maxWords} từ (${cleanWords.length} từ - bản tin tuyển dụng/JD dài của HR)`,
      }
    }

    // Nếu là ứng viên tìm việc thật nhưng bài viết dài bất thường (> 150 từ, khả năng là HR ngụy trang JD)
    if (isCandidateSeeking && cleanWords.length > 150) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: `Bài viết dài bất thường (${cleanWords.length} từ - vượt quá độ dài bài tìm việc)`,
      }
    }

    // Tự động chặn các bài viết KHÔNG CÓ NỘI DUNG hoặc chỉ có ảnh / chữ quá cụt ngủn (< 2 từ)
    if (cleanWords.length < 2 && !isCandidateSeeking) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: `Bài viết không có nội dung thực tế (${cleanWords.length} từ - chỉ có ảnh/tờ rơi quảng cáo)`,
      }
    }

    // Nếu bài viết chứa nút "Xem thêm" / "See more" / "Ẩn bớt" và nội dung dài (> 50 từ)
    const hasSeeMore =
      /\b(?:xem\s*them|see\s*more|an\s*bot)\b/i.test(normContent) ||
      /\b(?:xem\s*thêm|ẩn\s*bớt)\b/i.test(content) ||
      /[.…]\s*(?:xem\s*thêm|see\s*more)/i.test(content)

    if (hasSeeMore && !isCandidateSeeking && cleanWords.length > 50) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: 'Bài viết dài bị cắt ngắn bởi nút "Xem thêm" (Bản tin tuyển dụng/JD dài của HR)',
      }
    }

    // Tự động nhận diện bản tin tuyển dụng dài có cấu trúc (Địa điểm, Thu nhập, Công việc, Yêu cầu...)
    if (isStructuredRecruiterJD(content)) {
      return {
        matched: false,
        matchedKeywords: [],
        rejectReason: `Phát hiện bài viết dài có cấu trúc bản tin tuyển dụng/JD của HR (${content.length} ký tự)`,
      }
    }

    // Kiểm tra các mẫu CHẮC CHẮN LÀ NHÀ TUYỂN DỤNG (Cần tìm CTV, Ứng tuyển ngay, lương ngày/ca...)
    // Ngoại lệ: Nếu là câu hỏi của ứng viên hỏi có ai tuyển không ("Có cty nào tuyển nữ không", "Tuyển nam có cty nào ko")
    // thì KHÔNG chặn vì đây là người đi tìm việc thật.
    if (!isCandidateInquiryMatch) {
      for (const pattern of HARD_RECRUITER_PATTERNS) {
        if (pattern.test(normContent) || pattern.test(teencodeContent)) {
          return {
            matched: false,
            matchedKeywords: [],
            rejectReason: 'Phát hiện bài đăng của Nhà tuyển dụng/Đối thủ (Cần tìm CTV/Nhân viên/Lương ngày/Ứng tuyển)',
          }
        }
      }
    }

    // Bài bán hàng của shop:
    // Nếu ứng viên đang tìm việc để lại Zalo/SĐT để liên hệ, không chặn nhầm họ.
    // Nếu là bài tuyển dụng ngắn của HR kèm Hotline/Zalo/SĐT (nhưng KHÔNG có STK/Shopee/sản phẩm shop),
    // gắn nhãn bài HR để vẫn được mở bình luận săn ứng viên bên dưới!
    const hasStrictShopMarker =
      SPAM_SELLER_PATTERNS.slice(1).some((p) => p.test(content)) ||
      STRICT_SHOP_PRODUCT_PATTERNS.some((p) => p.test(normContent) || p.test(teencodeContent))
    const hasRecruitmentSignal = RECRUITMENT_POST_SIGNAL_PATTERN.test(normContent)

    for (let i = 0; i < SPAM_SELLER_PATTERNS.length; i++) {
      const pattern = SPAM_SELLER_PATTERNS[i]
      if (i === 0 && isCandidateSeeking) {
        continue // Không chặn SĐT/Zalo của người tìm việc
      }
      if (pattern.test(content)) {
        if (i === 0 && hasRecruitmentSignal && !hasStrictShopMarker) {
          return {
            matched: false,
            matchedKeywords: [],
            rejectReason: 'Phát hiện bài đăng tuyển dụng kèm SĐT/Zalo của HR',
          }
        }
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: 'Phát hiện bài bán hàng/quảng cáo của shop (Hotline/STK/Link sàn TMĐT)',
        }
      }
    }

    // Chặn các bài viết bán hàng, thanh lý, thương mại của shop/cá nhân
    if (!isCandidateSeeking) {
      for (const pattern of HARD_SELLER_PATTERNS) {
        if (pattern.test(normContent) || pattern.test(teencodeContent)) {
          if (
            pattern.source === DOTTED_PHONE_SELLER_PATTERN.source &&
            hasRecruitmentSignal &&
            !hasStrictShopMarker
          ) {
            return {
              matched: false,
              matchedKeywords: [],
              rejectReason: 'Phát hiện bài đăng tuyển dụng kèm SĐT của HR',
            }
          }
          return {
            matched: false,
            matchedKeywords: [],
            rejectReason: 'Phát hiện bài bán hàng/quảng cáo sản phẩm của shop (Freeship/Điện thoại/Chăn ga/Giá bán)',
          }
        }
      }
    }

    // Chặn các bài viết tin tức xã hội, liệt sĩ, rơi giấy tờ, tai nạn, từ thiện
    for (const pattern of COMMUNITY_NON_JOB_PATTERNS) {
      if (pattern.test(normContent) || pattern.test(teencodeContent)) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: 'Phát hiện bài viết tin tức xã hội/liệt sĩ/rơi giấy tờ/tai nạn không liên quan đến tìm việc',
        }
      }
    }

    for (const pattern of RECRUITER_NORMALIZED_PATTERNS) {
      if (pattern.test(normContent)) {
        // Ngoại lệ: Nếu là bài ứng viên hỏi việc (VD: "Ai biết ở đâu tuyển...", "Có chỗ nào tuyển...")
        // và KHÔNG có cấu trúc tuyển dụng của HR (LCB, lương cơ bản, phụ cấp, quyền lợi, công ty TNHH)
        if (
          isCandidateSeeking &&
          !/\b(?:lcb|luong\s*co\s*ban|tong\s*phu\s*cap|tong\s*thu\s*nhap|cong\s*ty\s*tnhh|co\.?\s*ltd)\b|\b(?:quyen\s*loi|phu\s*cap|muc\s*luong)(?:\s*[:.-]|\b)/.test(normContent)
        ) {
          continue
        }
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: 'Phát hiện bài đăng tuyển dụng của HR/Công ty (LCB/Tuyển gấp/Phụ cấp/Quyền lợi)',
        }
      }
    }

    if (
      RECRUITING_PHRASE_PATTERN.test(normContent) &&
      SALARY_OR_BENEFIT_PATTERNS.some((p) => p.test(normContent))
    ) {
      if (
        !isCandidateSeeking ||
        /\b(?:cong\s*ty|tuyen\s*dung|co\s*hoi\s*cho\s*ung\s*vien)\b/.test(normContent)
      ) {
        return {
          matched: false,
          matchedKeywords: [],
          rejectReason: 'Phát hiện bài có "đang tuyển/cần tuyển" kèm quyền lợi hoặc số tiền',
        }
      }
    }
  }

  // 3. Kiểm tra từ khóa quét bài viết (Keywords) - BẮT BUỘC PHẢI KHỚP TỪ KHÓA CỦA BẠN!
  const targetMatched = findMatchedKeywords(effectiveContent, config.keywords)
  if (targetMatched.length === 0) {
    return {
      matched: false,
      matchedKeywords: [],
      rejectReason: 'Không trùng bất kỳ từ khóa nào trong danh sách bạn đã cài đặt',
    }
  }

  // 4. Nếu bạn đang ở chế độ tìm việc (cài từ khóa tìm việc/xin việc/có việc/có vc/có cty/em tìm...),
  // thì ngoài việc trùng từ khóa, BẮT BUỘC bài viết phải có ý định của ứng viên đi tìm việc thật sự!
  const isJobSeekingMode = (config.keywords || []).some((k) => {
    const nk = normalizeText(k)
    return nk.includes('tim viec') || nk.includes('xin viec') || nk.includes('can viec') || nk.includes('viec lam') || nk.includes('tim job') || nk.includes('co viec') || nk.includes('co vc') || nk.includes('co cty') || nk.includes('em tim')
  })

  if (isJobSeekingMode && !isCandidateSeeking) {
    return {
      matched: false,
      matchedKeywords: [],
      rejectReason: 'Không phát hiện ý định tìm việc của ứng viên (không khớp từ ngữ công nhân/người tìm việc)',
    }
  }

  return {
    matched: true,
    matchedKeywords: targetMatched,
  }
}

/** Các dấu hiệu CHẮC CHẮN 100% LÀ NHÀ TUYỂN DỤNG / ĐỐI THỦ */
export const HARD_RECRUITER_PATTERNS = [
  /\b(?:team\s*minh|ben\s*minh|cty|cong\s*ty)\s*(?:dang|can)?\s*tim\b/,
  /(?<!ai\s)(?<!em\s)(?<!minh\s)\b(?:dang|can)\s*tim\s+(?:ctv|cong\s*tac\s*vien|nhan\s*su|nhan\s*vien|cong\s*nhan|nguoi\s*lam|tho|tai\s*xe|ung\s*vien)\b/,
  /(?<!ai\s)(?<!nao\s)(?<!dang\s)(?<!can\s)(?<!o\s)(?<!quan\s)(?<!cho\s)\btuyen\s+(?:gap|ctv|cong\s*tac\s*vien|nhan\s*vien|cong\s*nhan|nguoi\s*lam|tho|tai\s*xe|so\s*luong|nam|nu|ldpt|lao\s*dong|thoi\s*vu)\b/,
  /\b(?:store|shop|kho|xuong|quan|nha\s*hang|cty|cong\s*ty|ben\s*minh|team\s*minh)\s*(?:can|dang|lien\s*tuc)?\s*tuyen\b/,
  /\b(?:can|dang|lien\s*tuc)?\s*tuyen\s+(?:gap|nhan\s*vien|cong\s*nhan|ctv|nam|nu|ca\s*doi|ldpt|tho|lai\s*xe|tai\s*xe|phu\s*xe|dong\s*goi|boc\s*xep|tap\s*vu|phuc\s*vu|ban\s*hang)\b/,
  /\btuyen\s+ca\s+doi\b/,
  /\bkhong\s+nhan\s+(?:part\s*time|thoi\s*vu|sinh\s*vien|hoc\s*sinh)\b/,
  /\b(?:ho\s*tro\s*an\s*o\s*mien\s*phi|ho\s*tro\s*tien\s*xe|ve\s*sinh\s*khep\s*kin|co\s*phong\s*rieng|day\s*du\s*tien\s*nghi)\b/,
  /\b(?:dong\s*goi|boc\s*xep|phu\s*xe|tai\s*xe|phuc\s*vu|tap\s*vu)\s*[:.-]?\s*\d+\s*(?:-\s*\d+)?\s*(?:trieu|tr|k|m)\b/,
  /\blay\s+luong\s+theo\s+tuan\b/,
  /\btuyen\s*dung\b|\btuyen\s*gap\b|\blcb\b|\bpvtt\b|\bung\s*tuyen\s*ngay\b|\blien\s*he\s*ung\s*tuyen\b/,
  // Chặn tuyệt đối các bài đăng báo giá/định mức thù lao tuyển dụng: LCB, số tiền/giờ, số tiền/ngày, số tiền/ca, số tiền/tháng...
  // Ví dụ: lcb 5.500.000, 300.000 / ngày, 35k/1h, 35k/h, 420k/11h, 10 - 13 triệu/tháng, 303k/8,67h
  /\b(?:lcb|luong\s*co\s*ban|luong\s*cung)\b/,
  /\b\d{1,3}(?:[.,]\d{3})*(?:\s*k|\s*tr|\s*trieu)?\s*(?:d|vnd|dong)?\s*(?:-\s*\d+\s*(?:k|tr|trieu)?\s*)?\/\s*(?:\d+(?:[.,]\d+)?\s*)?(?:ngay|ca|thang|gio|buoi|h|tieng)\b/,
  /\b(?:muc\s*luong|thu\s*nhap|luong)\s*[:.-]?\s*\d+/,
  /\bca\s*(?:\d+|[a-z]+|[0-9h:]+).*?(?::\s*|\s+la\s+|\s+duoc\s+)\d+.*?(?:\/|moi\s*)(?:ngay|ca|thang|gio|buoi|h)\b/,
  /\b(?:tra|nhan)\s+luong\s+(?:theo\s+)?ca\s*[:.-]?\s*\d+/,
  /\b(?:thu\s*nhap|luong)\s*(?:&|va)\s*thanh\s*toan\b/,
  /\b(?:quyen\s*loi|ho\s*so\s*bao\s*gom|mo\s*ta\s*cong\s*viec|theo\s*cu\s*phap)\s*[:.-]/,
  /\b(?:yeu\s*cau\s*(?:ung\s*vien|cong\s*viec|ho\s*so|kinh\s*nghiem))\s*[:.-]/,
  /\b(?:chuyen\s*khoan\s*luong|chuyen\s*can|tham\s*nien|an\s*ca\s*mien\s*phi|dao\s*tao\s*khi\s*nhan\s*viec)\b/,
  /\b(?:cong\s*ty\s*tnhh|cong\s*ty\s*co\s*phan|co\.?\s*ltd)\b/,
  /\b(?:ho\s*tro\s*thanh\s*toan|thuong\s*ngay\s*\d+k|thuong\s*nong)\b/,
  /\b(?:tuyen\s+(?:thoi\s*vu|chinh\s*thuc))\b/,
]

/**
 * Nhận diện ý định tìm việc tự nhiên (không cần gõ đúng từ "tìm việc"):
 * - Em muốn đi làm ngay, ai có việc gì hú em với
 * - Có quán nào / chỗ nào nhận người / thiếu người không ạ
 * - Em rảnh ca tối, ai thuê em làm gì không
 * - Kiếm thêm thu nhập phụ giúp gia đình
 * - Tìm việc lương ngày / lương tuần, lấy lương theo ngày
 */
export const CANDIDATE_INTENT_PATTERNS = [
  /\b(?:tim|can|xin|kiem|muon)\s+(?:viec|job|vc|viet|lam)\b/,
  /\b(?:muon|can|xin|muon\s*xin)\s+(?:di\s*lam|lam|di\s*lam\s*ngay|lam\s*lien|lam\s*luon)\b/,
  /\b(?:ranh|trong)\s+(?:ca|gio|buoi|ngay|thoi\s*gian).*(?:nhan|lam|viec|job)/,
  /\b(?:co\s*cho\s*nao|co\s*quan\s*nao|ai\s*nhan|ai\s*thue|co\s*ai\s*thue).*(?:lam|nhan|nguoi|phu)/,
  /\b(?:cho\s*e\s*hoi|ai\s*biet|co\s*ai\s*biet).*(?:thieu\s*nguoi|can\s*nguoi|nhan\s*nguoi|tuyen\s*nguoi)/,
  /\b(?:em|minh|toi|chau|e)\s*(?:muon|can|tim)\s*(?:kiem\s*them\s*)?(?:thu\s*nhap|tien|viec)\b/,
  /\bkiem\s*them\s*thu\s*nhap\s*phu\s*giup\b/,
  /\b(?:tim|can|xin|kiem|co|lam)\s+(?:viec\s+)?luong\s+(?:ngay|tuan)\b/,
  /\b(?:muon|can|tim|xin)\s+(?:viec\s+)?(?:lay|nhan)\s+luong\s+(?:theo\s+)?(?:ngay|tuan)\b/,
  /\b(?:muon|can|tim|xin)\s+(?:viec\s+)?(?:thoi\s*vu|chinh\s*thuc|part\s*time|full\s*time|ca\s*dem|ca\s*ngay|xoay\s*ca|hanh\s*chinh)\b/,
  /\b(?:muon|can|tim|xin)\s+(?:viec\s+)?(?:phu\s*xe|lai\s*xe|tai\s*xe|boc\s*xep|dong\s*goi|co\s*khi|han|dien|nuoc|phu\s*bep|phuc\s*vu|tap\s*vu|bao\s*ve|ban\s*hang|thu\s*ngan|kho|giao\s*hang|shipper)\b/,
]

export function findMatchedKeywords(content: string, keywords: string[]): string[] {
  const norm = normalizeText(content)
  const teencode = normalizeTeencode(norm)

  const matched = keywords.filter((keyword) => {
    const rawNeedle = keyword.trim()
    if (!rawNeedle) return false
    const needle = normalizeText(rawNeedle)
    const teencodeNeedle = normalizeTeencode(needle)

    // Với các từ ngắn (<= 3 ký tự như ib, cv, jd, chấm...) so khớp theo ranh giới từ để tránh nhầm
    if (needle.length <= 3) {
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const regex = new RegExp(`(^|\\s|[.,!?;:()\\/\\-\\[\\]{}"'“”])${escaped}($|\\s|[.,!?;:()\\/\\-\\[\\]{}"'“”])`, 'i')
      return regex.test(norm) || regex.test(teencode)
    }

    // Khớp chuỗi thông thường (hỗ trợ cả text gốc chuẩn hoá VÀ text sau khi giải mã teencode/lỗi gõ)
    return norm.includes(needle) || teencode.includes(needle) || teencode.includes(teencodeNeedle)
  })

  return matched
}

/** Accepts a full group URL, a group slug or a numeric id, returns a canonical group URL or null. */
export function normalizeGroupInput(input: string): string | null {
  const value = input.trim()
  if (!value) return null
  if (GROUP_URL_PATTERN.test(value)) {
    const match = value.match(/groups\/([\w.-]+)/i)
    return match ? `https://www.facebook.com/groups/${match[1]}` : null
  }
  if (NUMERIC_OR_SLUG_PATTERN.test(value)) return `https://www.facebook.com/groups/${value}`
  // Nếu không phải là URL hay ID, thì nó là một từ khóa (keyword). Trả về nguyên gốc.
  return value
}

const RESERVED_PROFILE_PATHS = new Set(['groups', 'messages', 'pages', 'watch', 'marketplace', 'login', 'profile.php'])
const MAX_LEADS_PER_DIGEST = 10

/**
 * Accepts a profile link, messenger link, username or numeric id.
 * Returns the canonical Messenger thread URL, or null when the input is not a valid target.
 */
export function normalizeRecipientInput(input: string): string | null {
  let value = input.trim()
  if (!value) return null

  // Tự động bổ sung https:// nếu người dùng dán link dạng facebook.com/messages/t/... mà không gõ https://
  if (!/^https?:\/\//i.test(value) && /(?:facebook\.com|messenger\.com|m\.me)/i.test(value)) {
    value = `https://${value}`
  }

  if (/^https?:\/\//i.test(value)) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return null
    }
    const host = url.hostname.toLowerCase()
    const isFb = /(^|\.)(facebook|messenger)\.com$/i.test(host) || host === 'm.me'
    if (!isFb) return null

    // 1. Nhóm chat hoặc hội thoại Messenger: /messages/t/ID, /messages/e2ee/t/ID, /t/ID...
    const threadMatch = url.pathname.match(/(?:\/messages)?(?:\/e2ee)?\/t\/([\w.-]+)/i)
    if (threadMatch) return `https://www.facebook.com/messages/t/${threadMatch[1]}`

    // 2. Link m.me/ID hoặc m.me/j/ID hoặc m.me/ch/ID
    if (host === 'm.me') {
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts.length > 0) {
        const id = parts[parts.length - 1]
        return `https://www.facebook.com/messages/t/${id}`
      }
    }

    // 3. Link profile.php?id=...
    const profileId = url.pathname === '/profile.php' ? url.searchParams.get('id') : null
    if (profileId && /^\d+$/.test(profileId)) return `https://www.facebook.com/messages/t/${profileId}`

    // 4. Link username cá nhân
    const username = url.pathname.split('/').filter(Boolean)[0]
    if (username && !RESERVED_PROFILE_PATHS.has(username) && NUMERIC_OR_SLUG_PATTERN.test(username)) {
      return `https://www.facebook.com/messages/t/${username}`
    }
    return null
  }

  return NUMERIC_OR_SLUG_PATTERN.test(value) ? `https://www.facebook.com/messages/t/${value}` : null
}

/** Chuẩn hóa link bài viết Facebook để khớp bình luận với bài viết gốc */
export function normalizePostUrl(url: string): string {
  if (!url) return ''
  const trimmed = url.trim()
  const m = trimmed.match(/(https:\/\/[^/]+\/groups\/[^/]+\/(?:posts|permalink)\/[a-zA-Z0-9]+)/i)
  if (m) return m[1]
  const postId = extractFacebookPostId(trimmed)
  if (postId) {
    const gMatch = trimmed.match(/groups\/([^/?#]+)/i)
    if (gMatch) {
      return `https://www.facebook.com/groups/${gMatch[1]}/posts/${postId}`
    }
    return `https://www.facebook.com/posts/${postId}`
  }
  return trimmed.split('?')[0].split('&')[0].replace(/\/+$/, '')
}

/**
 * Trích xuất canonical Facebook post ID từ URL bài viết Facebook:
 * - /posts/<ID> (kể cả ID số và mã alphanumeric pfbid...)
 * - /permalink/<ID>
 * - multi_permalinks=<ID>
 * - story_fbid=<ID>
 * - fbid=<ID>
 * - set=gm.<ID>
 * - /videos/<ID>, /reel/<ID>, watch/?v=<ID>
 */
export function extractFacebookPostId(url?: string): string | null {
  if (!url) return null
  const trimmed = url.trim()
  if (!trimmed) return null

  const pathMatch = trimmed.match(/\/(?:posts|permalink)\/([a-zA-Z0-9]+)/i)
  if (pathMatch) return pathMatch[1]

  const multiMatch = trimmed.match(/multi_permalinks=([a-zA-Z0-9]+)/i)
  if (multiMatch) return multiMatch[1]

  const storyMatch = trimmed.match(/story_fbid=([a-zA-Z0-9]+)/i)
  if (storyMatch) return storyMatch[1]

  const gmMatch = trimmed.match(/[?&]set=(?:gm|pcb)\.([a-zA-Z0-9]+)/i)
  if (gmMatch) return gmMatch[1]

  const fbidMatch = trimmed.match(/[?&]fbid=([a-zA-Z0-9]+)/i)
  if (fbidMatch) return fbidMatch[1]

  const videoMatch = trimmed.match(/\/(?:videos|reel)\/([a-zA-Z0-9]+)/i) || trimmed.match(/[?&]v=([a-zA-Z0-9]+)/i)
  if (videoMatch) return videoMatch[1]

  return null
}

const VALID_POST_ID_PATTERN = /^(?:\d{10,22}|pfbid[a-zA-Z0-9]{10,})$/i

/**
 * Extracts a canonical Facebook group post URL from a shallow structured payload
 * (e.g. Facebook Comet React Fiber story/feedback props) using STRICT post-only keys
 * (`wwwURL`, `permalink_url`, `url`, `post_id`, `top_level_post_id`, `mf_story_key`).
 * Never reads generic `id` / `group_id` / `actor_id` / `comment_id` keys.
 */
export function extractPostUrlFromCandidatePayload(
  root: unknown,
  currentGroupSlug: string = '',
  maxNodes: number = 140,
): string | null {
  if (!root || typeof root !== 'object') return null
  const groupSlugLower = currentGroupSlug.trim().toLowerCase()
  const visited = new Set<unknown>()
  const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
  let fallbackPostId: string | null = null
  let inspected = 0

  while (queue.length > 0 && inspected < maxNodes) {
    const current = queue.shift()!
    const val = current.value
    if (!val || typeof val !== 'object') continue
    if (visited.has(val)) continue
    visited.add(val)
    inspected++

    if (Array.isArray(val)) {
      if (current.depth < 6) {
        for (let i = 0; i < Math.min(val.length, 10); i++) {
          if (val[i] && typeof val[i] === 'object') {
            queue.push({ value: val[i], depth: current.depth + 1 })
          }
        }
      }
      continue
    }

    const record = val as Record<string, unknown>
    // Skip comment objects so we never mistake a comment URL/ID for the root post
    const typeName = typeof record.__typename === 'string' ? record.__typename.toLowerCase() : ''
    if (typeName === 'comment') continue

    for (const urlKey of ['wwwURL', 'permalink_url', 'url', 'permalink']) {
      const rawUrl = record[urlKey]
      if (typeof rawUrl !== 'string' || rawUrl.length < 15) continue
      const groupPostMatch = rawUrl.match(/(https?:\/\/[^/?#]+\/groups\/[^/?#]+\/(?:posts|permalink)\/[a-zA-Z0-9]+)/i)
      if (groupPostMatch) {
        return groupPostMatch[1].replace(/^http:\/\//i, 'https://')
      }
      const multiMatch = rawUrl.match(/multi_permalinks=([a-zA-Z0-9]+)/i)
      if (multiMatch && currentGroupSlug) {
        return `https://www.facebook.com/groups/${currentGroupSlug}/posts/${multiMatch[1]}`
      }
    }

    if (!fallbackPostId) {
      for (const idKey of ['post_id', 'top_level_post_id', 'mf_story_key']) {
        const rawId = record[idKey]
        if (typeof rawId !== 'string' && typeof rawId !== 'number') continue
        const candidate = String(rawId).trim()
        if (!VALID_POST_ID_PATTERN.test(candidate)) continue
        if (groupSlugLower && candidate.toLowerCase() === groupSlugLower) continue
        fallbackPostId = candidate
        break
      }
    }

    if (current.depth < 6) {
      const keys = Object.keys(record)
      for (let i = 0; i < Math.min(keys.length, 28); i++) {
        const k = keys[i]
        if (k === 'children' || k === 'owner' || k === 'comments' || k === 'comment' || k === 'parent_feedback') continue
        const child = record[k]
        if (child && typeof child === 'object') {
          queue.push({ value: child, depth: current.depth + 1 })
        }
      }
    }
  }

  if (fallbackPostId && currentGroupSlug) {
    return `https://www.facebook.com/groups/${currentGroupSlug}/posts/${fallbackPostId}`
  }
  return null
}

/**
 * Kiểm tra xem URL có phải là link trực tiếp đến bài viết trong nhóm hay không.
 * TUYỆT ĐỐI LOẠI TRỪ nếu chỉ là link nhóm thuần túy (/groups/<id>/ hoặc không có ID bài viết).
 */
export function isExactPostUrl(url?: string): boolean {
  if (!url) return false
  const trimmed = url.trim()
  if (!trimmed) return false

  // Loại trừ tuyệt đối nếu là link nhóm thuần túy (không có post/permalink/story ID)
  if (/^https?:\/\/(?:www\.|m\.|web\.)?facebook\.com\/groups\/[^/?#]+\/?(?:[?#].*)?$/i.test(trimmed)) {
    // Nếu có query param multi_permalinks, story_fbid, set=gm/pcb thì vẫn coi là có ID bài viết
    if (!/(?:multi_permalinks|story_fbid|fbid|set=(?:gm|pcb)\.)/i.test(trimmed)) {
      return false
    }
  }

  // Bắt buộc phải có định dạng bài viết: /posts/<id>, /permalink/<id>, multi_permalinks, story_fbid, set=gm/pcb
  return /\/(?:posts|permalink)\/[a-zA-Z0-9]+/i.test(trimmed) ||
    /(?:story_fbid|multi_permalinks|fbid|set=(?:gm|pcb)\.)/i.test(trimmed)
}

/** Các mẫu bình luận của HR/đối thủ (trả lời ứng viên hoặc cmt tuyển ké dạo) */
export const HR_COMMENT_PATTERN =
  /\b(?:check\s*(?:ib|inbox|tin\s*nhan|tn|tin\s*nhan\s*cho)|da\s*(?:ib|inbox|nhan\s*tin)|(?:minh|em|e|anh|chi)\s*da\s*(?:ib|inbox|nhan)|(?:ib|inbox|nhan\s*tin|nt)\s*(?:cho\s*)?(?:minh|em|e|anh|chi|a|c|ad|ben\s*(?:minh|em|e))?\s*(?:tu\s*van|de\s*trao\s*doi|gui\s*(?:tt|thong\s*tin|bang\s*luong|cv)|ho\s*tro|dang\s*ky|nhe|nha|nha\s*ban|nhe\s*ban|nha\s*em|nhe\s*em|nhe\s*b)|(?:ket\s*ban|kb|nhan|nt|lien\s*he|lh|add|ib|inbox)\s*(?:zalo|zl)|(?:lien\s*he|lh|goi|alo|call)\s*(?:minh|em|e|anh|chi|hotline|truc\s*tiep)?\s*(?:0|\+84)|ben\s*(?:minh|em|e|anh|chi)\s*(?:dang|can|co)?\s*(?:tuyen|nhan|viec|slot|don)|(?:co\s*viec|di\s*lam\s*(?:ngay|luon)|tuyen\s*(?:gap|cong\s*nhan|nam\s*nu)|mien\s*phi\s*ktx|khong\s*mat\s*phi).*?(?:ib|inbox|zalo|zl|lh|0\d{8,9})|(?:ib|inbox|nhan\s*tin|nt)\s*(?:cho\s*)?(?:minh|em|e|anh|chi|a|c)?\s*(?:nhe|nha|nha\s*ban|nhe\s*ban)?\s*(?:zalo|zl|sdt|lh|:|-|\.)?\s*(?:0|\+84)\d{8,9})\b/i

const PHONE_IN_TEXT_PATTERN = /(?<!\d)(?:0|\+?84)[\s.-]*[35789](?:[\s.-]*\d){8}(?!\d)/
const EXPLICIT_CANDIDATE_SEEKER_CONTEXT =
  /\b(?:tim\s*viec|xin\s*viec|can\s*tim\s*viec|can\s*viec|muon\s*di\s*lam|xin\s*di\s*lam|xin\s*slot|xin\s*1\s*slot|con\s*tuyen\s*(?:ko|k|khong|kh)|nam\s*\d{2}\s*t|nu\s*\d{2}\s*t|sinh\s*nam\s*(?:19|20)\d{2}|2k\d|9x|8x)\b/i

/**
 * Returns true if a comment looks like a rival recruiter / job broker trying to poach
 * candidates (e.g. "Ib mình nhé 0867623893", "Kb zalo 09...", "Check ib nhé", bare phone number).
 */
export function isRecruiterCommentText(content: string, authorName?: string): boolean {
  if (
    authorName &&
    (RECRUITER_AUTHOR_PATTERN.test(normalizeText(authorName)) ||
      TRANSPORT_AUTHOR_PATTERN.test(normalizeText(authorName)))
  ) {
    return true
  }
  const raw = (content || '').trim()
  if (!raw) return false
  const norm = normalizeText(raw)
  const teencode = normalizeTeencode(norm)

  if (HR_COMMENT_PATTERN.test(raw) || HR_COMMENT_PATTERN.test(norm) || HR_COMMENT_PATTERN.test(teencode)) {
    return true
  }

  // Comment contains a Vietnamese mobile number without explicit self-introducing job-seeker context
  // (e.g. "Ib mình nhé 0867623893", "0867623893", "Zalo 0867623893", "Ib 0867623893", "Gọi 0867...")
  if (PHONE_IN_TEXT_PATTERN.test(raw) && !EXPLICIT_CANDIDATE_SEEKER_CONTEXT.test(norm) && !EXPLICIT_CANDIDATE_SEEKER_CONTEXT.test(teencode)) {
    return true
  }

  // Short recruiter invitation phrases like "Ib mình nhé", "Ib em nha", "Inbox mình nhé bạn"
  if (/^(?:ib|inbox|nt|nhan\s*tin)\s+(?:cho\s+)?(?:minh|em|e|anh|chi|a|c)\s+(?:nhe|nha|nha\s*ban|nhe\s*ban|nhe\s*b|nha\s*b|tu\s*van|gui\s*tt)[!.\s]*$/i.test(norm)) {
    return true
  }

  return false
}

/** Các mẫu bình luận xin việc đặc trưng của Ứng viên */
export const CANDIDATE_COMMENT_PATTERNS = [
  /\b(?:xin\s*slot|cho\s*e(?:m)?\s*(?:xin\s*)?(?:\d+\s*)?slot|e(?:m)?\s*(?:xin\s*)?(?:\d+\s*)?slot|xin\s*1\s*slot|xin\s*chan|xin\s*ve|cho\s*e(?:m)?\s*(?:xin\s*)?(?:\d+\s*)?(?:ve|chan))\b/i,
  /\b(?:con\s*(?:tuyen|nhan|ca|slot|cho)|còn\s*(?:tuyển|nhận|ca|slot|chỗ))\b/i,
  /\b(?:inbox\s*e(?:m)?|ib\s*e(?:m)?|check\s*ib\s*e(?:m)?|rep\s*e(?:m)?|ib\s*minh|inbox\s*minh|check\s*tin\s*nhan|\bib\s*(?:a|ạ|vs|voi|\.)?|\binbox\s*(?:a|ạ|vs|voi|\.)?)\b/i,
  /\b(?:xin\s*info|xin\s*thong\s*tin|xin\s*tt|cho\s*e(?:m)?\s*(?:xin\s*)?tt|xin\s*jd|chi\s*tiet\s*cong\s*viec|cong\s*viec\s*the\s*nao|lam\s*o\s*dau|dia\s*chi\s*o\s*dau|o\s*dau\s*(?:vay|the|a|ạ)|cv\s*gi\s*vay|lam\s*gi\s*vay)\b/i,
  /\b(?:chua\s*du\s*18|chưa\s*đủ\s*18|\b1[567]\s*(?:tuoi|t\b)|nam\s*(?:duoc|nhan)\s*(?:ko|k|khong|ạ)|nu\s*(?:duoc|nhan)\s*(?:ko|k|khong|ạ)|2k[56789]\s*(?:nhan|duoc)|cap\s*doi|ca\s*doi\s*(?:nhan|duoc))\b/i,
  // Câu hỏi thực tế của công nhân KCN về độ tuổi, điều kiện, công ty, ca làm, lương, KTX, xe đưa đón
  /\b(?:lay\s*tuoi\s*(?:bao\s*nhieu|bn|may|tu|den)|tuoi\s*(?:bao\s*nhieu|bn|tu\s*may)|(?:tu|den)\s*(?:bao\s*nhieu|bn|may)\s*tuoi|bao\s*nhieu\s*tuoi\s*(?:nhan|tuyen|lay|duoc|vay|the|a)?|\b[345]\d\s*(?:tuoi|t\b).*(?:nhan|duoc|lay|ko|k|khong)|sinh\s*nam\s*(?:19|20)?\d{2}.*(?:nhan|duoc|lay|ko|k|khong)|(?:co\s*)?(?:hinh\s*xam|xam\s*hinh|can\s*thi|mu\s*mau)\s*(?:co\s*)?(?:nhan|duoc|lam\s*duoc|ko|k|khong))\b/i,
  // Câu hỏi ngắn/teencode thực tế về ca làm, số đêm/ngày làm, đi làm được không (VD: "lm 2 đêm dc k c", "làm 1 tuần đc ko ạ", "mai đi làm đc k")
  /\b(?:(?:lm|lam)\s+(?:(?:\d+|vai|may|chuc|nua)\s*)?(?:dem|ngay|hom|ca|buoi|toi|sang|tuan|thang|hanh\s*chinh|xoay\s*ca|thoi\s*vu|chinh\s*thuc|part\s*time|full\s*time)|di\s*(?:lm|lam)\s*(?:luon|ngay|dc|duoc)?|(?:toi\s*nay|mai|ngay\s*mai|sang\s*mai)\s*(?:di\s*)?(?:lm|lam)).*?(?:duoc|dc|dk)\s*(?:khong|ko|k|kh|hok|hong)\b/i,
  /\b(?:(?:co\s*)?nhan\s+(?:nguoi|nam|nu|thoi\s*vu|sinh\s*vien|hoc\s*sinh|cap\s*doi|ca\s*doi|2k\d|\d{2}\s*t)\s*(?:khong|ko|k|kh)|(?:nam|nu|1[567]\s*t|\d{2}\s*tuoi)\s*(?:lm|lam)?\s*(?:duoc|dc|dk)\s*(?:khong|ko|k|kh)|cho\s*e(?:m)?\s*(?:di\s*)?(?:lm|lam)\s*(?:voi|vs)|e(?:m)?\s*(?:dk|dang\s*ky)\s*(?:voi|vs|di\s*lam|nhu\s*nao)|(?:pv|phong\s*van)\s*(?:may\s*(?:gio|h)|o\s*dau|khi\s*nao))\b/i,
  /\b(?:cty\s*nao|cong\s*ty\s*nao|khu\s*nao\s*(?:vay|the|a)|dong\s*van\s*may|dv\s*may|lam\s*(?:dung\s*hay\s*ngoi|ngoi\s*hay\s*dung)|co\s*lam\s*ngoi|co\s*xe\s*dua\s*don|co\s*ktx|co\s*cho\s*o|luong\s*(?:sao|the\s*nao|bao\s*nhieu)|tu\s*van\s*(?:em|e|minh)|gui\s*(?:em|e|minh)\s*(?:tt|thong\s*tin))\b/i,
  /\b(?:xin\s*viec|xin\s*việc|tim\s*viec|tìm\s*việc|can\s*viec|cần\s*việc|xin\s*di\s*lam|xin\s*đi\s*làm|di\s*lam\s*ngay|đi\s*làm\s*ngay|nop\s*cv|nộp\s*cv|apply|muon\s*di\s*lam)\b/i,
  /\b(?:thoi\s*vu|thời\s*vụ|ca\s*ngay|ca\s*dem|ca\s*đêm|co\s*coc\s*ko|có\s*cọc\s*không|ho\s*tro\s*an\s*o|hỗ\s*trợ\s*ăn\s*ở|bao\s*an\s*o)\b/i,
  /\b(?:quan\s*tam|qtam|\bqt\b|q\s*tam|cho\s*e(?:m)?\s*dang\s*ky|cho\s*em\s*đăng\s*ký)\b/i,
  /^(?:\.|\.\.+|cham|chấm)$/i,
]

/**
 * Đánh giá xem một bình luận có phải là của Ứng viên thật sự xin việc hoặc khách hàng Spa hay không
 */
export function evaluateCandidateComment(
  content: string,
  authorName?: string,
  customKeywords?: string[],
  industryMode: 'RECRUITMENT' | 'SPA_BEAUTY' = 'RECRUITMENT'
): { matched: boolean; matchedKeywords: string[] } {
  const norm = normalizeText(content)
  const teencode = normalizeTeencode(norm)

  // ==========================================
  // CHẾ ĐỘ: SPA & LÀM ĐẸP (SPA_BEAUTY)
  // ==========================================
  if (industryMode === 'SPA_BEAUTY') {
    // 1. Bỏ qua nếu tác giả là Spa / TMV / Nail / Mi đối thủ hoặc Nhà xe/Taxi
    if (authorName && (SPA_AUTHOR_PATTERN.test(normalizeText(authorName)) || TRANSPORT_AUTHOR_PATTERN.test(normalizeText(authorName)))) {
      return { matched: false, matchedKeywords: [] }
    }

    // 2. Bỏ qua nếu cmt là của đối thủ vào lôi kéo / cướp khách / trả lời khách
    const SPA_SELLER_COMMENT_PATTERN =
      /\b(?:qua\s*(?:em|spa\s*em|ben\s*em)|ghe\s*(?:em|spa\s*em|ben\s*em)|inbox\s*e\s*tu\s*van|ib\s*(?:e|minh)\s*tu\s*van|ben\s*minh\s*(?:co|nhan)|ben\s*e\s*(?:co|nhan)|e\s*co\s*nhan|check\s*ib|da\s*ib)\b/i
    if (SPA_SELLER_COMMENT_PATTERN.test(norm)) {
      return { matched: false, matchedKeywords: [] }
    }

    // 3. Bỏ qua nếu là phòng trọ hoặc xe ghép
    const ROOM_INQUIRY_PATTERN =
      /\b(?:con\s*phong\s*k[ho]|gia\s*phong|o\s*duoc\s*may\s*nguoi|dien\s*nuoc\s*the\s*nao|phong\s*o\s*dau|co\s*cho\s*o\s*ghep\s*ko|cho\s*e\s*xem\s*phong|thue\s*phong|xem\s*phong)\b/i
    if (ROOM_INQUIRY_PATTERN.test(norm) || ROOM_INQUIRY_PATTERN.test(teencode)) {
      return { matched: false, matchedKeywords: [] }
    }
    const TRANSPORT_INQUIRY_PATTERN =
      /\b(?:con\s*(?:cho|ghe)\s*k[ho]|co\s*xe\s*(?:ve|di)\b|may\s*gio\s*(?:chay|co\s*xe)|gia\s*ve|bao\s*xe\s*bao\s*nhieu|don\s*o\s*dau)\b/i
    if (TRANSPORT_INQUIRY_PATTERN.test(norm) || TRANSPORT_INQUIRY_PATTERN.test(teencode)) {
      return { matched: false, matchedKeywords: [] }
    }

    // 4. Khách hỏi giá, hỏi liệu trình, hỏi dịch vụ Spa (Khách nét trong Spa)
    const SPA_LEAD_PATTERNS = [
      /\b(?:gia\s*sao|xin\s*gia|ib\s*gia|inbox\s*gia|bao\s*nhieu\s*tien|bao\s*nhieu\s*1\s*buoi|bao\s*nhieu\s*tien\s*1\s*buoi|may\s*buoi|lieu\s*trinh|o\s*dau\s*vay|dia\s*chi\s*o\s*dau|o\s*dau\s*a|tu\s*van\s*e|tu\s*van\s*minh|co\s*dau\s*ko|co\s*het\s*khong)\b/i,
      /\b(?:tri\s*mun|nan\s*mun|triet\s*long|tam\s*trang|cham\s*soc\s*da|lam\s*nail|noi\s*mi|goi\s*dau\s*duong\s*sinh)\b/i,
    ]
    const matchedKeywords: string[] = []
    for (const pattern of SPA_LEAD_PATTERNS) {
      const m = norm.match(pattern) || teencode.match(pattern)
      if (m) {
        matchedKeywords.push(m[0])
      }
    }

    // 5. Kiểm tra từ khóa riêng người dùng nhập (dùng chung chuẩn hoá dấu, teencode và ranh giới từ ngắn như quét bài viết)
    if (customKeywords && customKeywords.length > 0) {
      matchedKeywords.push(...findMatchedKeywords(content, customKeywords))
    }

    // 6. Kiểm tra số điện thoại / Zalo để lại
    if (/(?:zalo|sdt|lh|lien\s*he|e|em)?\s*:?\s*(?:0\d{9})\b/i.test(content)) {
      matchedKeywords.push('Để lại SĐT/Zalo')
    }

    if (matchedKeywords.length > 0) {
      return { matched: true, matchedKeywords: Array.from(new Set(matchedKeywords)) }
    }

    return { matched: false, matchedKeywords: [] }
  }

  // ==========================================
  // CHẾ ĐỘ: TUYỂN DỤNG & VIỆC LÀM (RECRUITMENT)
  // ==========================================
  // 1 & 2. Chặn cứng HR/cò đối thủ (check ib, đã ib, ib mình nhé + SĐT, zalo/lh + SĐT, hoặc tên tác giả HR)
  if (isRecruiterCommentText(content, authorName)) {
    return { matched: false, matchedKeywords: [] }
  }

  // 3. Bỏ qua nếu là hỏi giá mua hàng của shop (áo này bao nhiêu, freeship không, ib giá...)
  const SHOP_INQUIRY_PATTERN = /\b(?:gia\s*bao\s*nhieu|bao\s*nhieu\s*tien|co\s*freeship|ship\s*ve|ib\s*gia|bao\s*tien|mua\s*hang|gia\s*sao)\b/i
  if (SHOP_INQUIRY_PATTERN.test(norm)) {
    return { matched: false, matchedKeywords: [] }
  }

  // 3b. Bỏ qua nếu là hỏi thuê phòng trọ (còn phòng không, giá phòng sao, ib giá phòng, ở được mấy người...)
  const ROOM_INQUIRY_PATTERN = /\b(?:con\s*phong\s*k[ho]|gia\s*phong|o\s*duoc\s*may\s*nguoi|dien\s*nuoc\s*the\s*nao|phong\s*o\s*dau|co\s*cho\s*o\s*ghep\s*ko|cho\s*e\s*xem\s*phong|thue\s*phong|xem\s*phong)\b/i
  if (ROOM_INQUIRY_PATTERN.test(norm) || ROOM_INQUIRY_PATTERN.test(teencode)) {
    return { matched: false, matchedKeywords: [] }
  }

  // 3c. Bỏ qua nếu là hỏi đặt xe ghép / taxi (có xe về ... ko, mấy giờ có xe, bao xe bao nhiêu...)
  const TRANSPORT_INQUIRY_PATTERN = /\b(?:con\s*(?:cho|ghe)\s*k[ho]|co\s*xe\s*(?:ve|di)\b|may\s*gio\s*(?:chay|co\s*xe)|gia\s*ve|bao\s*xe\s*bao\s*nhieu|don\s*o\s*dau)\b/i
  if (TRANSPORT_INQUIRY_PATTERN.test(norm) || TRANSPORT_INQUIRY_PATTERN.test(teencode)) {
    return { matched: false, matchedKeywords: [] }
  }

  // 4. Kiểm tra các mẫu bình luận xin việc đặc trưng
  const matchedKeywords: string[] = []
  for (const pattern of CANDIDATE_COMMENT_PATTERNS) {
    const m = norm.match(pattern) || teencode.match(pattern)
    if (m) {
      matchedKeywords.push(m[0])
    }
  }

  // 5. Kiểm tra từ khóa bình luận người dùng cài đặt riêng (dùng chung chuẩn hoá dấu, teencode và ranh giới từ ngắn như quét bài viết)
  if (customKeywords && customKeywords.length > 0) {
    matchedKeywords.push(...findMatchedKeywords(content, customKeywords))
  }

  // 6. Chỉ ghi nhận SĐT/Zalo khi bình luận ĐÃ có ngữ cảnh ứng viên tìm việc rõ ràng (tránh bắt nhầm HR thả SĐT mời ib)
  if (
    PHONE_IN_TEXT_PATTERN.test(content) &&
    (EXPLICIT_CANDIDATE_SEEKER_CONTEXT.test(norm) || EXPLICIT_CANDIDATE_SEEKER_CONTEXT.test(teencode))
  ) {
    matchedKeywords.push('Để lại SĐT/Zalo xin việc')
  }

  if (matchedKeywords.length > 0) {
    return { matched: true, matchedKeywords: Array.from(new Set(matchedKeywords)) }
  }

  return { matched: false, matchedKeywords: [] }
}

/**
 * Normalizes a local proxy value returned by LocalProxyService (either a full URL
 * like "http://127.0.0.1:8890" or a plain numeric port like "8890") into a valid
 * proxy server URL without double-prefixing.
 */
export function normalizeLocalProxyUrl(raw?: string | number | null): string | undefined {
  if (raw === null || raw === undefined) return undefined
  const value = String(raw).trim()
  if (!value) return undefined
  if (/^(?:https?|socks[45]h?):\/\/[^\s/]+:\d{1,5}(?:\/.*)?$/i.test(value)) {
    return value
  }
  if (/^\d{1,5}$/.test(value)) {
    const portNum = Number(value)
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
      return `http://127.0.0.1:${portNum}`
    }
  }
  return undefined
}

const SELLER_OR_SPAM_REJECT_MARKERS = [
  'bán hàng',
  'shop',
  'xã hội',
  'liệt sĩ',
  'phòng trọ',
  'nhà trọ',
  'ở ghép',
  'bất động sản',
  'xe ghép',
  'nhà xe',
  'taxi',
  'hành khách',
  'vận tải',
] as const

export function isSellerOrSpamRejectReason(rejectReason?: string): boolean {
  if (!rejectReason) return false
  const lower = rejectReason.toLowerCase()
  if ((lower.includes('tuyển dụng') || lower.includes('của hr')) && !lower.includes('của shop')) {
    return false
  }
  return SELLER_OR_SPAM_REJECT_MARKERS.some((marker) => lower.includes(marker))
}

/**
 * Allows re-checking fresh candidate comments on previously seen HR/recruitment posts
 * ONLY while the post is under 24 hours old (ageDays === 0: "vừa xong", "X phút", "X giờ").
 * Posts 24h+ old (ageDays >= 1) or without a clear timestamp (null) are never re-scanned.
 */
export function shouldRescanHrPostComments(params: {
  isPreviouslyScanned: boolean
  ageDays: number | null
  scanCommentsEnabled: boolean
  postMatchedAsCandidate: boolean
  rejectReason?: string
}): boolean {
  if (!params.isPreviouslyScanned) return false
  if (!params.scanCommentsEnabled) return false
  if (params.ageDays !== 0) return false
  if (params.postMatchedAsCandidate) return false
  if (isSellerOrSpamRejectReason(params.rejectReason)) return false
  return true
}

const COMMENT_STATS_COUNT_PATTERN =
  /^(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\s*(?:bình\s*luận|binh\s*luan|comments?)(?:\s*[·•,]?\s*\d+(?:[.,]\d+)?\s*(?:k|m|nghìn|triệu)?\s*(?:lượt\s*)?(?:chia\s*sẻ|shares?))?$/i

const COMMENT_PREFIX_COUNT_PATTERN =
  /^(?:bình\s*luận|binh\s*luan|comments?)\s*(?:[:(·•-]\s*)?(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\)?$/i

const COMMENT_VIEW_WITH_COUNT_PATTERN =
  /^(?:xem(?:\s+(?:thêm|them|tất\s*cả|tat\s*ca|các|cac))?|view(?:\s+(?:all|more))?)\s+(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\s*(?:(?:more|previous|other|thêm|them|trước|truoc|khác|khac)\s+)?(?:bình\s*luận|binh\s*luan|comments?)(?:\s+(?:trước|truoc|khác|khac|nữa|nua))?(?:\s*(?:[·•(]?\s*\d+\s*(?:\/|trong\s*số|of)\s*\d+\)?|\(\d+\)))?$/i

const COMMENT_INLINE_EXPAND_PATTERN =
  /^(?:xem\s+(?:(?:thêm|them|tất\s*cả|tat\s*ca|các|cac)\s+)?(?:\d+(?:[.,]\d+)?\s*(?:k|m|nghìn|nghin|triệu|trieu|tr)?\s*)?(?:(?:thêm|them|trước|truoc|khác|khac)\s+)?(?:bình\s*luận|binh\s*luan)(?:\s+(?:trước|truoc|khác|khac|nữa|nua))?|view\s+(?:(?:all|more|previous|other)\s+)?(?:\d+(?:[.,]\d+)?\s*[km]?\s+)?(?:(?:more|previous|other)\s+)?comments?)(?:\s*(?:[·•(]?\s*\d+\s*(?:\/|trong\s*số|of)\s*\d+\)?|\(\d+\)))?$/i

/**
 * Computes a natural single-post scroll distance (~48%-64% of viewport height, capped to 320-580px)
 * so the scanner moves smoothly one post at a time without skipping over posts in between.
 */
export function computeGroupFeedScrollDelta(
  viewportHeight: number = 768,
  randomRatio: number = Math.random(),
): number {
  const safeHeight = Math.max(520, Math.min(1200, Math.round(viewportHeight || 768)))
  const clamped = Math.max(0, Math.min(1, randomRatio))
  const ratio = 0.48 + clamped * 0.16
  return Math.max(320, Math.min(580, Math.round(safeHeight * ratio)))
}

export interface StatsBarControlSnapshot {
  text: string
  aria: string
  left: number
  top: number
  bottom: number
  hasIcon: boolean
}

const COMPACT_COUNT_PATTERN = /^(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?$/i
const NON_COMMENT_STATS_ARIA = /(?:chia\s*sẻ|chia\s*se|shares?|lượt\s*xem|luot\s*xem|views?|thích|thich|likes?|cảm\s*xúc|cam\s*xuc|reactions?)/i

/**
 * Identifies Facebook Comet's icon-only comment count button (e.g. "5 💬" next to "2 ↗"
 * on the right side of the stats row directly above the Like/Comment/Share action bar)
 * when Facebook renders a CSS sprite icon without the literal word "bình luận".
 */
export function pickStatsBarCommentCandidateIndex(params: {
  controls: readonly StatsBarControlSnapshot[]
  cardLeft: number
  cardWidth: number
  actionBarTop: number
}): { index: number; count: number } | null {
  if (params.cardWidth <= 0 || params.controls.length === 0) return null
  const rightBoundary = params.cardLeft + params.cardWidth * 0.42
  const candidates: Array<{ index: number; left: number; count: number; explicitComment: boolean }> = []

  for (let i = 0; i < params.controls.length; i++) {
    const c = params.controls[i]
    if (c.bottom > params.actionBarTop + 12 || c.top < params.actionBarTop - 72) continue
    if (c.left < rightBoundary) continue

    const cleanText = (c.text || '').replace(/\s+/g, ' ').trim()
    const cleanAria = (c.aria || '').replace(/\s+/g, ' ').trim()
    if (NON_COMMENT_STATS_ARIA.test(cleanText) || NON_COMMENT_STATS_ARIA.test(cleanAria)) continue

    const numMatch = cleanText.match(COMPACT_COUNT_PATTERN)
    if (!numMatch) continue
    const count = parseScaledCount(numMatch[1], numMatch[2])
    if (count <= 0) continue

    const explicitComment = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(cleanAria)
    if (!c.hasIcon && !explicitComment) continue

    candidates.push({ index: i, left: c.left, count, explicitComment })
  }

  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    if (a.explicitComment !== b.explicitComment) return a.explicitComment ? -1 : 1
    return a.left - b.left
  })
  return { index: candidates[0].index, count: candidates[0].count }
}

/**
 * Identifies Facebook 2026's unified compact icon action row (left-aligned:
 * `[👍 2]  [💬 3]  [↗️]` or `[👍 2]  [💬 2]  [↗️] ... [👍]`, with no literal
 * "Thích / Bình luận / Chia sẻ" text).
 * Deduplicates nested/overlapping role="button" elements at the same (left, top)
 * and returns the middle `[💬 N]` button ONLY when it shows a positive comment count (N > 0).
 */
export function pickInlineActionRowCommentBadgeIndex(
  controls: readonly {
    text: string
    aria: string
    left: number
    top: number
    height: number
    hasIcon: boolean
  }[],
): { index: number; count: number } | null {
  const iconButtons = controls
    .map((c, index) => ({ ...c, index }))
    .filter((c) => c.hasIcon && c.height >= 16 && c.height <= 56)

  // Group icon buttons that sit on the same horizontal row (|topA - topB| <= 14px)
  const rows: Array<typeof iconButtons> = []
  for (const btn of iconButtons) {
    const existingRow = rows.find((row) => Math.abs(row[0].top - btn.top) <= 14)
    if (existingRow) {
      existingRow.push(btn)
    } else {
      rows.push([btn])
    }
  }

  for (const rawRow of rows) {
    // Deduplicate nested/overlapping button wrappers sharing the same horizontal position (|leftA - leftB| <= 18px)
    const sortedRaw = [...rawRow].sort((a, b) => a.left - b.left)
    const deduped: typeof sortedRaw = []
    for (const item of sortedRaw) {
      const prev = deduped[deduped.length - 1]
      if (prev && Math.abs(item.left - prev.left) <= 18) {
        const prevText = (prev.text || '').replace(/\s+/g, ' ').trim()
        const curText = (item.text || '').replace(/\s+/g, ' ').trim()
        const prevHasNum = COMPACT_COUNT_PATTERN.test(prevText)
        const curHasNum = COMPACT_COUNT_PATTERN.test(curText)
        const prevHasCmtAria = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(prev.aria || '')
        const curHasCmtAria = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(item.aria || '')
        if ((!prevHasNum && curHasNum) || (prevHasNum === curHasNum && !prevHasCmtAria && curHasCmtAria)) {
          deduped[deduped.length - 1] = item
        }
        continue
      }
      deduped.push(item)
    }

    if (deduped.length < 3 || deduped.length > 6) continue
    const gap01 = deduped[1].left - deduped[0].left
    const gap12 = deduped[2].left - deduped[1].left
    if (gap01 <= 0 || gap12 <= 0 || gap01 > 220 || gap12 > 220) continue

    const middle = deduped[1]
    const cleanText = (middle.text || '').replace(/\s+/g, ' ').trim()
    const cleanAria = (middle.aria || '').replace(/\s+/g, ' ').trim()
    if (NON_COMMENT_STATS_ARIA.test(cleanText) || NON_COMMENT_STATS_ARIA.test(cleanAria)) continue

    const directCount = parseCommentCountLabel(cleanText) || parseCommentCountLabel(cleanAria)
    if (directCount > 0) {
      return { index: middle.index, count: directCount }
    }

    const numMatch = cleanText.match(COMPACT_COUNT_PATTERN)
    if (!numMatch) continue
    const count = parseScaledCount(numMatch[1], numMatch[2])
    if (count <= 0) continue

    return { index: middle.index, count }
  }

  return null
}

function parseScaledCount(rawNum: string, suffix?: string): number {
  const unit = (suffix || '').toLowerCase()
  if (unit === 'k' || unit === 'nghìn' || unit === 'nghin') {
    const val = parseFloat(rawNum.replace(',', '.'))
    return Number.isFinite(val) ? Math.round(val * 1000) : 0
  }
  if (unit === 'm' || unit === 'tr' || unit === 'triệu' || unit === 'trieu') {
    const val = parseFloat(rawNum.replace(',', '.'))
    return Number.isFinite(val) ? Math.round(val * 1_000_000) : 0
  }
  const integerDigits = rawNum.replace(/[.,]/g, '')
  const val = parseInt(integerDigits, 10)
  return Number.isFinite(val) ? val : 0
}

/**
 * Parses a Facebook comment-count or view-comments label (e.g. "5 bình luận",
 * "1,2K bình luận", "Xem tất cả 12 bình luận", "14 comments") into an integer count.
 * Returns 0 for bare action buttons ("Bình luận", "Comment") or unrelated labels.
 */
export function parseCommentCountLabel(label?: string): number {
  if (!label) return 0
  const clean = label.replace(/\s+/g, ' ').trim()
  if (!clean || clean.length > 80) return 0

  const statsMatch = clean.match(COMMENT_STATS_COUNT_PATTERN)
  if (statsMatch) {
    return parseScaledCount(statsMatch[1], statsMatch[2])
  }

  const prefixMatch = clean.match(COMMENT_PREFIX_COUNT_PATTERN)
  if (prefixMatch) {
    return parseScaledCount(prefixMatch[1], prefixMatch[2])
  }

  const viewMatch = clean.match(COMMENT_VIEW_WITH_COUNT_PATTERN)
  if (viewMatch) {
    return parseScaledCount(viewMatch[1], viewMatch[2])
  }

  return 0
}

/**
 * Returns true if a button/link label opens or expands existing comments on a post
 * (never matches the bare "Bình luận" / "Comment" composer button or "Xem thêm" / "See more").
 */
export function isViewCommentsButtonLabel(label?: string): boolean {
  if (!label) return false
  const clean = label.replace(/\s+/g, ' ').trim()
  if (!clean || clean.length > 80) return false
  if (parseCommentCountLabel(clean) > 0) return true
  return COMMENT_INLINE_EXPAND_PATTERN.test(clean)
}

/**
 * Returns true when a label is an inline comment-expansion button ("Xem thêm bình luận",
 * "Xem tất cả 12 bình luận", "View more comments") rather than the stats count bar.
 */
export function isInlineExpandCommentsLabel(label?: string): boolean {
  if (!label) return false
  const clean = label.replace(/\s+/g, ' ').trim()
  if (!clean || clean.length > 80) return false
  return COMMENT_INLINE_EXPAND_PATTERN.test(clean)
}

const HR_REJECT_REASON_MARKERS = [
  'tuyển dụng',
  'nhà tuyển dụng',
  'hr',
  'đối thủ',
  'xem thêm',
  'bản tin',
  'dài hơn',
  'dài bất thường',
  'đang tuyển',
  'cần tuyển',
  'tờ rơi',
  'banner',
  'chỉ có ảnh',
] as const

const RECRUITMENT_POST_SIGNAL_PATTERN =
  /\b(?:tuyen|tuyen\s*dung|lcb|luong|phu\s*cap|kcn|dong\s*van|cong\s*ty|cty|qisda|wnc|wistron|thoi\s*vu|chinh\s*thuc|ca\s*ngay|ca\s*dem|tang\s*ca|di\s*lam|phong\s*van|pvtt|nam\s*nu|cong\s*nhan|lao\s*dong|thuong|ho\s*tro)\b/i

const SPA_COMPETITOR_REJECT_MARKERS = [
  'spa',
  'thẩm mỹ',
  'bài pr',
  'quảng cáo dịch vụ',
  'bảng giá',
  'dài hơn',
] as const

const HR_EXCLUDE_ALLOW_COMMENTS_PATTERN =
  /^(?:tuyen\s*dung|tuyen\s*gap|thu\s*nhap|muc\s*luong|luong\s*co\s*ban|lcb|phu\s*cap|quyen\s*loi|yeu\s*cau\s*ho\s*so|yeu\s*cau\s*cong\s*viec|yeu\s*cau\s*ung\s*vien|mo\s*ta\s*cong\s*viec|nop\s*ho\s*so|ung\s*tuyen|pvtt|phong\s*van|tang\s*ca|thoi\s*vu|chinh\s*thuc|cong\s*nhan|lao\s*dong|viec\s*lam|kcn)$/i

function isAllowedHrExcludeRejectReason(rejectReason?: string): boolean {
  if (!rejectReason) return false
  const m = rejectReason.match(/từ khóa loại trừ:\s*"([^"]+)"/i)
  if (!m) return false
  return HR_EXCLUDE_ALLOW_COMMENTS_PATTERN.test(normalizeText(m[1]))
}

export function isHrRecruitmentPostCandidateForComments(params: {
  content: string
  rejectReason?: string
  industryMode?: 'RECRUITMENT' | 'SPA_BEAUTY'
}): boolean {
  const lowerReason = (params.rejectReason || '').toLowerCase()
  const isExcludeReject = lowerReason.includes('từ khóa loại trừ')
  const allowHrExcludeComments =
    isExcludeReject &&
    params.industryMode !== 'SPA_BEAUTY' &&
    isAllowedHrExcludeRejectReason(params.rejectReason)
  if (isExcludeReject && !allowHrExcludeComments) return false
  if (isSellerOrSpamRejectReason(params.rejectReason)) return false

  const rawContent = params.content || ''
  const normContent = normalizeText(rawContent)
  const teencodeContent = normalizeTeencode(normContent)
  if (isRoomRentalPost(normContent, teencodeContent) || isTransportServicePost(normContent, teencodeContent)) {
    return false
  }
  if (STRICT_SHOP_PRODUCT_PATTERNS.some((p) => p.test(normContent) || p.test(teencodeContent))) {
    return false
  }

  if (params.industryMode === 'SPA_BEAUTY') {
    return SPA_COMPETITOR_REJECT_MARKERS.some((marker) => lowerReason.includes(marker))
  }

  if (allowHrExcludeComments) {
    return true
  }

  if (HR_REJECT_REASON_MARKERS.some((marker) => lowerReason.includes(marker))) {
    return true
  }

  return RECRUITMENT_POST_SIGNAL_PATTERN.test(normContent)
}

export const MAX_HR_COMMENT_INSPECT_AGE_DAYS = 2

export interface OwnAccountIdentities {
  names: Set<string>
  uids: Set<string>
}

function normalizeIdentityName(raw?: string): string {
  return normalizeText(raw || '')
    .replace(/^[💬📌]\s*/gu, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Builds a fast lookup structure of our own Facebook account names and numeric UIDs
 * so we never save or DM our own accounts, while still inspecting comments under our own posts.
 */
export function buildOwnAccountIdentities(
  accounts: readonly { username?: string; displayName?: string }[],
): OwnAccountIdentities {
  const names = new Set<string>()
  const uids = new Set<string>()
  for (const acc of accounts) {
    const normDisplay = normalizeIdentityName(acc.displayName)
    if (normDisplay.length >= 3) names.add(normDisplay)

    const rawUser = (acc.username || '').trim()
    if (/^\d{8,}$/.test(rawUser)) {
      uids.add(rawUser)
    } else if (rawUser && !rawUser.includes('@')) {
      const normUser = normalizeIdentityName(rawUser)
      if (normUser.length >= 3) names.add(normUser)
    }
  }
  return { names, uids }
}

/**
 * Returns true if the given post/comment author matches one of our own managed accounts.
 */
export function isOwnAccountAuthor(
  authorName: string | undefined,
  authorUrl: string | undefined,
  own: OwnAccountIdentities,
): boolean {
  if (own.names.size === 0 && own.uids.size === 0) return false
  const normName = normalizeIdentityName(authorName)
  if (normName && own.names.has(normName)) return true

  const canonicalUrl = normalizeFacebookProfileLink(authorUrl)
  if (canonicalUrl) {
    const idMatch = canonicalUrl.match(/[?&]id=(\d{8,})/i)
    if (idMatch && own.uids.has(idMatch[1])) return true
  }
  return false
}

/**
 * Detects whether a group post was published by our own team (either matching one of our
 * managed accounts or containing our own recruitment contact phone such as 0888928522,
 * which also catches posts published by our satellite Pro5 Pages).
 */
export function isOwnRecruitmentPost(params: {
  authorName?: string
  authorUrl?: string
  content?: string
  ownIdentities: OwnAccountIdentities
  ownPhones?: readonly string[]
}): boolean {
  if (isOwnAccountAuthor(params.authorName, params.authorUrl, params.ownIdentities)) {
    return true
  }
  if (params.content && params.ownPhones && params.ownPhones.length > 0) {
    const digitsOnly = params.content.replace(/\D/g, '')
    for (const phone of params.ownPhones) {
      const cleanPhone = phone.replace(/\D/g, '')
      if (cleanPhone.length >= 9 && digitsOnly.includes(cleanPhone)) {
        return true
      }
    }
  }
  return false
}

/**
 * Builds the stored lead text for a candidate who commented under an HR or own post,
 * preserving a concise snippet of the original post so AI crafts a context-aware first DM.
 */
export function buildCommentLeadContent(params: {
  commentText: string
  postUrl: string
  postContent?: string
  isOwnPost?: boolean
}): string {
  const badge = params.isOwnPost ? '[Ứng viên bình luận bài nhà mình]' : '[Ứng viên bình luận xin việc]'
  const snippet = (params.postContent || '')
    .replace(/\s+/g, ' ')
    .replace(/\s*(?:xem thêm|see more)\s*$/i, '')
    .trim()
    .slice(0, 140)
  const contextLine = snippet ? `\n📋 Ngữ cảnh bài gốc: "${snippet}"` : ''
  const sourceLabel = params.isOwnPost ? '📌 Bài viết nhà mình' : '📌 Bài viết gốc của HR'
  return `${badge}: "${params.commentText}"${contextLine}\n\n${sourceLabel}: ${params.postUrl}`
}

/**
 * Decides whether the scanner should open/inspect comments on a rejected feed post
 * to harvest genuine job-seeker comments.
 *
 * Rules:
 * - Never opens comments on candidate job-seeker posts (those comments are rival HRs).
 * - Never opens comments on spam, seller, room-rental, transport, or excluded-keyword posts.
 * - Never opens comments when the post has zero comments and no comment-view trigger.
 * - Caps comment inspection strictly to <= 2 days old (`MAX_HR_COMMENT_INSPECT_AGE_DAYS`).
 * - Previously scanned rival HR posts are re-checked ONLY while < 24h (`ageDays === 0`);
 *   our own recruitment posts (`isOwnPost: true`) are re-checked for up to 2 days.
 */
export function shouldInspectHrPostComments(params: {
  scanCommentsEnabled: boolean
  isPreviouslyScanned: boolean
  ageDays: number | null
  maxAgeDays: number
  postMatchedAsCandidate: boolean
  rejectReason?: string
  content: string
  industryMode?: 'RECRUITMENT' | 'SPA_BEAUTY'
  commentCount: number
  hasCommentTrigger: boolean
  visibleCommentCount: number
  isOwnPost?: boolean
  maxCommentInspectAgeDays?: number
}): boolean {
  if (!params.scanCommentsEnabled) return false
  if (params.postMatchedAsCandidate && !params.isOwnPost) return false

  const hasAnyComments =
    params.commentCount > 0 || params.hasCommentTrigger || params.visibleCommentCount > 0
  if (!hasAnyComments) return false

  const commentAgeCap = Math.min(
    Math.max(1, params.maxAgeDays),
    Math.max(1, params.maxCommentInspectAgeDays ?? MAX_HR_COMMENT_INSPECT_AGE_DAYS),
  )

  if (params.isOwnPost) {
    if (params.isPreviouslyScanned) {
      return params.ageDays !== null && params.ageDays <= commentAgeCap
    }
    return params.ageDays === null || params.ageDays <= commentAgeCap
  }

  if (params.isPreviouslyScanned) {
    if (params.ageDays !== 0) return false
  } else if (params.ageDays !== null && params.ageDays > commentAgeCap) {
    return false
  }

  return isHrRecruitmentPostCandidateForComments({
    content: params.content,
    rejectReason: params.rejectReason,
    industryMode: params.industryMode,
  })
}

/**
 * Returns explicit competitor page search targets ONLY when competitor page scanning is enabled
 * AND explicit `competitorPageKeywords` are configured.
 * NEVER falls back to post-filter `config.keywords` (such as "tìm việc", "xin việc").
 */
export function resolveCompetitorPageSearchTargets(
  config: Pick<ScannerConfig, 'scanCompetitorPages' | 'competitorPageKeywords'>,
): string[] {
  if (!config.scanCompetitorPages) return []
  return (config.competitorPageKeywords || [])
    .map((k) => k.trim())
    .filter((k) => k.length >= 3)
    .slice(0, 5)
}

export function computeNextGroupCursor(
  totalGroups: number,
  startCursor: number,
  advancedCount: number,
): { nextCursor: number; roundCompleted: boolean; remainingGroups: number } {
  if (totalGroups <= 0) {
    return { nextCursor: 0, roundCompleted: true, remainingGroups: 0 }
  }
  const safeStart = startCursor >= 0 && startCursor < totalGroups ? startCursor : 0
  const nextRaw = safeStart + Math.max(0, Math.floor(advancedCount))
  if (nextRaw >= totalGroups) {
    return { nextCursor: 0, roundCompleted: true, remainingGroups: 0 }
  }
  return {
    nextCursor: nextRaw,
    roundCompleted: false,
    remainingGroups: totalGroups - nextRaw,
  }
}

export function selectNextScannerAccount<
  T extends { id: string; platform?: string; status?: string },
>(params: {
  accounts: readonly T[]
  pendingQueue: readonly string[]
  isBusy: (accountId: string) => boolean
  getStats: (accountId: string) => { scansToday: number; lastActiveAt?: number }
  lastUsedAccountId?: string
}): { account: T; fromQueue: boolean } | null {
  const eligible = params.accounts.filter(
    (a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE' && !params.isBusy(a.id),
  )
  if (eligible.length === 0) return null

  const pool =
    params.lastUsedAccountId && eligible.length > 1
      ? eligible.filter((a) => a.id !== params.lastUsedAccountId)
      : eligible

  for (const queuedId of params.pendingQueue) {
    const match = pool.find((a) => a.id === queuedId)
    if (match) return { account: match, fromQueue: true }
  }

  const sorted = [...pool].sort((a, b) => {
    const statA = params.getStats(a.id)
    const statB = params.getStats(b.id)
    if (statA.scansToday !== statB.scansToday) return statA.scansToday - statB.scansToday
    return (statA.lastActiveAt || 0) - (statB.lastActiveAt || 0)
  })
  return { account: sorted[0], fromQueue: false }
}

export class ScannerService {
  private timer: NodeJS.Timeout | null = null
  private cycleInProgress = false
  private offHoursLogged = false
  private lastIpv6ProbeAt = 0
  private groupScanCursor = 0
  private lastScannedAccountId: string | undefined = undefined

  private isWithinActiveHours(): boolean {
    const aiCfg = this.store.getAiConfig()
    if (aiCfg.activeHoursEnabled === false) return true
    const startHour = Math.max(0, Math.min(23, Math.floor(aiCfg.activeStartHour ?? 8)))
    const endHour = Math.max(1, Math.min(24, Math.floor(aiCfg.activeEndHour ?? 21)))
    if (startHour === endHour) return true
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date())
    const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0)
    return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour
  }
  private quickScanGroupIndex = 0 // Xoay vòng nhóm khi quét luân phiên
  private currentContext: BrowserContext | null = null
  private keywordGroupCache = new Map<string, { urls: string[]; cachedAt: number }>()
  private competitorTargetCache = new Map<string, { urls: string[]; cachedAt: number }>()

  constructor(
    private readonly store: StoreService,
    private readonly ipv6Service: Ipv6Service,
    private readonly localProxyService: LocalProxyService,
    private readonly createContext: CreateContext,
    private readonly isWorkerBusy: () => boolean,
    private readonly pushEvent: PushEvent,
    private readonly isAccountBusy: (accountId: string) => boolean = () => false,
  ) { }

  getConfig(): ScannerConfig {
    return this.store.getScannerConfig()
  }

  /** Validates and persists config. Returns error message when invalid. */
  saveConfig(input: {
    industryMode?: 'RECRUITMENT' | 'SPA_BEAUTY'
    groupSourceMode?: 'keywords' | 'joined'
    groups: string[]
    groupsByKeyword?: string[]
    joinedGroups?: string[]
    keywords: string[]
    intentKeywords?: string[]
    commentKeywords?: string[]
    excludeKeywords?: string[]
    autoFilterSpam?: boolean
    scanComments?: boolean
    scanCompetitorPages?: boolean
    competitorPageKeywords?: string[]
    maxPostAgeDays?: number
    maxPostLength?: number
    intervalMinutes: number
    notifyRecipient?: string
  }): { success: boolean; error?: string } {
    const normalizeGroups = (values: string[]) => Array.from(new Set(values.map(normalizeGroupInput).filter((g): g is string => g !== null)))
    const groupSourceMode = input.groupSourceMode || 'keywords'
    const groupsByKeyword = normalizeGroups(input.groupsByKeyword ?? (groupSourceMode === 'keywords' ? input.groups : []))
    const joinedGroups = normalizeGroups(input.joinedGroups ?? (groupSourceMode === 'joined' ? input.groups : []))
    const groups = groupSourceMode === 'joined' ? joinedGroups : groupsByKeyword
    const keywords = Array.from(new Set(input.keywords.map((k) => k.trim()).filter((k) => k.length > 0)))
    const intentKeywords = Array.from(new Set((input.intentKeywords ?? []).map((k) => k.trim()).filter((k) => k.length > 0)))
    const commentKeywords = Array.from(new Set((input.commentKeywords ?? []).map((k) => k.trim()).filter((k) => k.length > 0)))
    const excludeKeywords = Array.from(new Set((input.excludeKeywords ?? []).map((k) => k.trim()).filter((k) => k.length > 0)))

    const competitorPageKeywords = Array.from(new Set((input.competitorPageKeywords ?? []).map((k) => k.trim()).filter((k) => k.length > 0)))
    if (groups.length === 0 && competitorPageKeywords.length === 0) {
      return { success: false, error: 'Cần ít nhất 1 nhóm mục tiêu hoặc 1 từ khóa/link Quét Page đối thủ' }
    }
    if (groups.length > MAX_GROUPS) return { success: false, error: `Tối đa ${MAX_GROUPS} nhóm` }
    if (groups.length > 0 && keywords.length === 0) return { success: false, error: 'Cần ít nhất 1 từ khóa lọc bài viết khi quét nhóm' }
    if (groupSourceMode === 'keywords' && keywords.length === 0 && competitorPageKeywords.length === 0) return { success: false, error: 'Cần ít nhất 1 từ khóa tìm kiếm' }
    if (groupSourceMode === 'joined' && joinedGroups.some((group) => !group.includes('facebook.com/groups/'))) return { success: false, error: 'Chế độ nhóm đã tham gia chỉ nhận URL hoặc ID nhóm, không nhận từ khóa.' }

    const rawRecipient = (input.notifyRecipient ?? '').trim()
    const notifyRecipient = rawRecipient ? normalizeRecipientInput(rawRecipient) : ''
    if (rawRecipient && !notifyRecipient) {
      return { success: false, error: 'Người nhận thông báo không hợp lệ (dán link Nhóm chat Messenger, trang cá nhân, username hoặc ID)' }
    }

    const intervalMinutes = Math.max(MIN_INTERVAL_MINUTES, Math.floor(Number(input.intervalMinutes) || 1))
    const maxPostAgeDays = Math.max(1, Math.min(30, Math.floor(Number(input.maxPostAgeDays) || 3)))
    const maxPostLength = Math.max(0, Math.floor(Number(input.maxPostLength) || 0))
    const currentConfig = this.store.getScannerConfig()
    this.store.updateScannerConfig({
      industryMode: input.industryMode ?? 'RECRUITMENT',
      groupSourceMode,
      groups,
      groupsByKeyword,
      joinedGroups,
      keywords,
      intentKeywords,
      commentKeywords,
      excludeKeywords,
      autoFilterSpam: input.autoFilterSpam ?? true,
      scanComments: input.scanComments ?? currentConfig.scanComments ?? true,
      scanCompetitorPages: input.scanCompetitorPages ?? false,
      competitorPageKeywords,
      maxPostAgeDays,
      maxPostLength,
      intervalMinutes,
      notifyRecipient: notifyRecipient || undefined,
    })
    this.groupScanCursor = 0
    return { success: true }
  }

  isRunning(): boolean {
    return this.store.getScannerConfig().isRunning
  }

  start(): { success: boolean; error?: string } {
    const config = this.store.getScannerConfig()
    const hasPageTargets = (config.competitorPageKeywords?.length ?? 0) > 0
    if ((config.groups.length === 0 && !hasPageTargets) || ((config.groupSourceMode !== 'joined' && config.keywords.length === 0) && !hasPageTargets)) {
      return { success: false, error: 'Hãy lưu danh sách nhóm (hoặc Page đối thủ) và từ khóa trước' }
    }
    this.store.updateScannerConfig({ isRunning: true })
    this.log('▶️ Bắt đầu săn khách')
    this.scheduleNext(0)
    this.emitStatus()
    return { success: true }
  }

  async stop(): Promise<void> {
    this.store.updateScannerConfig({ isRunning: false })
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.currentContext) {
      try {
        await this.currentContext.close()
      } catch (err) {
        console.warn('[Scanner] Failed to close context:', (err as Error).message)
      }
      this.currentContext = null
    }
    this.log('⏹ Đã dừng săn khách')
    this.emitStatus()
  }

  /** Called on app boot to resume a scan the user left running. */
  resumeIfNeeded(): void {
    if (this.isRunning()) this.scheduleNext(30 * 1000)
  }

  private scheduleNext(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer)
    if (!this.isRunning()) return
    this.timer = setTimeout(() => {
      this.runCycle().catch((err) => console.error('[Scanner] Cycle crashed:', err))
    }, delayMs)
  }

  private async runCycle(): Promise<void> {
    if (!this.isRunning()) return
    if (!this.isWithinActiveHours()) {
      if (!this.offHoursLogged) {
        const aiCfg = this.store.getAiConfig()
        this.log(`🌙 Ngoài khung giờ hoạt động (${aiCfg.activeStartHour ?? 8}h–${aiCfg.activeEndHour ?? 21}h), Săn UV tạm nghỉ cho an toàn...`)
        this.offHoursLogged = true
      }
      this.scheduleNext(60_000)
      return
    }
    this.offHoursLogged = false
    const configuredMinutes = this.store.getScannerConfig().intervalMinutes

    // Chế độ chạy liên tục: nếu cấu hình <= 3 phút thì nghỉ ngẫu nhiên từ 1 đến 3 phút (60s - 180s)
    // Nếu cấu hình > 3 phút thì thêm ±15% ngẫu nhiên quanh mức cấu hình để tránh nhịp máy móc
    const getNextDelayMs = (): number => {
      if (configuredMinutes <= 3) {
        return randomBetween(60_000, 180_000)
      }
      const baseMs = configuredMinutes * 60 * 1000
      const jitter = Math.round(baseMs * 0.15)
      return randomBetween(Math.max(60_000, baseMs - jitter), baseMs + jitter)
    }

    if (this.cycleInProgress || this.isWorkerBusy()) {
      this.scheduleNext(BUSY_RETRY_MS)
      return
    }

    const account = this.claimAccount()
    if (!account) {
      if (this.isRunning()) {
        this.log('⏳ Hiện chưa có nick Facebook rảnh (đang chạy tác vụ khác), thử lại sau 1 phút...')
      }
      this.scheduleNext(BUSY_RETRY_MS)
      return
    }

    let turnResult: {
      roundCompleted: boolean
      groupsScanned: number
      totalGroups: number
      remainingGroups: number
      aborted: boolean
    } = {
      roundCompleted: true,
      groupsScanned: 0,
      totalGroups: 0,
      remainingGroups: 0,
      aborted: false,
    }
    this.cycleInProgress = true
    this.emitStatus()
    try {
      turnResult = await this.scanAllGroups(account)
    } catch (err) {
      this.log(`❌ Lỗi khi quét: ${(err as Error).message}`)
    } finally {
      this.cycleInProgress = false
      this.currentContext = null
      this.lastScannedAccountId = account.id
      this.emitStatus()

      const hasAnotherReadyAccount = this.store
        .getAccounts()
        .some(
          (a) =>
            a.id !== account.id &&
            (a.platform || '').toUpperCase() === 'FACEBOOK' &&
            a.status === 'ACTIVE' &&
            !this.isAccountBusy(a.id),
        )

      const shouldContinueRoundSoon =
        !turnResult.roundCompleted &&
        !turnResult.aborted &&
        turnResult.groupsScanned > 0 &&
        turnResult.totalGroups > 0

      let nextDelayMs: number
      if (shouldContinueRoundSoon) {
        if (hasAnotherReadyAccount) {
          // Vẫn còn nhóm trong vòng hiện tại và có nick khác rảnh -> nghỉ ngắn 25-55s rồi đổi nick quét nối tiếp
          nextDelayMs = randomInt(25_000, 55_000)
        } else {
          // Chỉ có 1 nick duy nhất -> nghỉ 2-4 phút (không vượt chu kỳ) để tránh 1 nick chạy dồn dập
          nextDelayMs = Math.max(90_000, Math.min(getNextDelayMs(), randomInt(120_000, 240_000)))
        }
      } else {
        nextDelayMs = getNextDelayMs()
      }

      if (this.isRunning()) {
        const totalSecs = Math.round(nextDelayMs / 1000)
        const minsPart = Math.floor(totalSecs / 60)
        const secsPart = totalSecs % 60
        const waitText = minsPart > 0
          ? (secsPart > 0 ? `${minsPart} phút ${secsPart} giây` : `${minsPart} phút`)
          : `${secsPart} giây`
        if (shouldContinueRoundSoon) {
          this.log(
            hasAnotherReadyAccount
              ? `🔄 Đã quét ${turnResult.groupsScanned} nhóm với ${account.username} (còn ${turnResult.remainingGroups}/${turnResult.totalGroups} nhóm trong vòng) → nghỉ ${waitText} rồi đổi nick khác quét nối tiếp...`
              : `⏳ Đã quét ${turnResult.groupsScanned} nhóm (còn ${turnResult.remainingGroups}/${turnResult.totalGroups} nhóm trong vòng), nghỉ ${waitText} rồi quét tiếp...`,
          )
        } else {
          this.log(`⏳ Nghỉ ngẫu nhiên ${waitText} để thu hồi RAM & tránh checkpoint Facebook, sau đó sẽ tự động vào vòng quét tiếp theo...`)
        }
      }
      this.scheduleNext(nextDelayMs)
    }
  }

  private claimAccount(): ScannerAccount | null {
    const selected = selectNextScannerAccount({
      accounts: this.store.getAccounts(),
      pendingQueue: this.store.getPendingScanQueue(),
      isBusy: (id) => this.isAccountBusy(id),
      getStats: (id) => this.store.getAccountDailyStats(id),
      lastUsedAccountId: this.lastScannedAccountId,
    })
    if (!selected) return null
    if (selected.fromQueue) {
      this.store.dequeueAccountForScan(selected.account.id)
    }
    return selected.account
  }

  private async scanAllGroups(
    account: ScannerAccount,
  ): Promise<{ roundCompleted: boolean; groupsScanned: number; totalGroups: number; remainingGroups: number; aborted: boolean }> {
    const config = this.store.getScannerConfig()
    const batchBudget = randomInt(MIN_GROUPS_PER_ACCOUNT_TURN, MAX_GROUPS_PER_ACCOUNT_TURN)
    const isStartOfRound = this.groupScanCursor === 0

    this.store.incrementAccountDailyScan(account.id)
    const scanStats = this.store.getAccountDailyStats(account.id)
    this.log(`🔍 Bắt đầu lượt quét (tối đa ${batchBudget} nhóm/nick) bằng tài khoản ${account.username} (lượt #${scanStats.scansToday} hôm nay)`)

    let proxyUrl: string | undefined
    if (!account.proxy) {
      if (!this.ipv6Service.isAvailable && Date.now() - this.lastIpv6ProbeAt > 10 * 60_000) {
        this.lastIpv6ProbeAt = Date.now()
        await this.ipv6Service.getBasePrefix().catch(() => null)
      }
      if (this.ipv6Service.isAvailable) {
        const fixedIp = this.ipv6Service.generateFixedIpv6ForAccount(account.id)
        const bound = await this.ipv6Service.bindIpToSystem(fixedIp)
        if (bound) {
          const dedicatedProxy = await this.localProxyService.ensureProxyForBindIp(fixedIp)
          proxyUrl = normalizeLocalProxyUrl(dedicatedProxy)
        }
      }
    }

    const { context, page: initialPage } = await this.createContext(account, proxyUrl)
    let page = initialPage
    this.currentContext = context
    let browserClosedExternally = false
    let stoppedByUs = false
    context.on('close', () => {
      if (!stoppedByUs) browserClosedExternally = true
    })

    // Tự động đóng các tab popup mở ngoài ý muốn để trình duyệt luôn chỉ giữ duy nhất 1 tab
    context.on('page', async (newPage) => {
      try {
        await sleep(500)
        if (!newPage.isClosed() && newPage !== page) {
          const url = newPage.url()
          if (url === 'about:blank' || !url.includes('facebook.com')) {
            await newPage.close().catch(() => { })
          }
        }
      } catch { }
    })

    // Bật chế độ tiết kiệm RAM: chặn video/reels tự tải ngầm
    await this.enableMemorySaver(page)
    // Cài đặt bộ lắng nghe phát hiện người dùng can thiệp để tạm dừng 30s
    await this.setupUserInteractionDetector(page)

    let newLeads = 0
    const cycleLeads: ScrapedLead[] = []
    let totalPostsRead = 0
    let groupsScanned = 0
    let finalGroupList: string[] = []
    let roundCompleted = true
    let remainingGroups = 0

    try {
      // 1. KIỂM TRA VÀ CHUYỂN NGAY VỀ TÀI KHOẢN CÁ NHÂN NẾU ĐANG KẸT Ở FANPAGE
      await this.ensurePersonalProfile(page)

      // 2. Chỉ quét Fanpage & Bài viết đối thủ khi ĐÃ BẬT "Quét Page đối thủ" VÀ có nhập riêng từ khóa/link Page đối thủ.
      // TUYỆT ĐỐI KHÔNG lấy từ khóa lọc bài viết (`config.keywords`) đem đi tìm kiếm trên Facebook Search!
      const searchKeywords = resolveCompetitorPageSearchTargets(config)
      if ((isStartOfRound || config.groups.length === 0) && this.isRunning() && !browserClosedExternally && searchKeywords.length > 0) {
        if (searchKeywords.length > 0) {
          this.log(`🎯 Đang tìm Fanpage & Bài viết đối thủ (${searchKeywords.join(', ')})...`)
          const competitorPosts = await this.discoverCompetitorPostUrls(page, searchKeywords)
          const limitedPosts = competitorPosts.slice(0, 12)
          this.log(`📌 Tìm thấy ${competitorPosts.length} bài viết/video từ Page còn hoạt động (<= 2 tháng), tiến hành quét bình luận ${limitedPosts.length} bài...`)

          for (const postUrl of limitedPosts) {
            if (!this.isRunning() || browserClosedExternally) break
            try {
              const compResult = await this.scanCompetitorPostComments(page, postUrl, config)
              cycleLeads.push(...compResult.newLeads)
              newLeads += compResult.newLeads.length
              if (compResult.newLeads.length > 0 && config.notifyRecipient && this.isRunning() && !browserClosedExternally) {
                try {
                  await this.sendDigest(page, config.notifyRecipient, compResult.newLeads, compResult.pageName || 'Page đối thủ')
                  this.log(`📨 Đã gửi ${compResult.newLeads.length} khách bình luận từ Page đối thủ vào Messenger`)
                } catch (err) {
                  this.log(`⚠️ Chưa gửi được tin nhắn báo khách Page đối thủ: ${(err as Error).message}`)
                }
              }
            } catch (err) {
              if ((err as Error).message === 'SESSION_EXPIRED') {
                this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
                this.store.updateAccountStatus(account.id, 'CHECKPOINT')
                break
              }
              this.log(`⚠️ Bỏ qua bài viết đối thủ ${postUrl}: ${(err as Error).message}`)
            }
            await sleep(randomBetween(2000, 3500))
          }
        }
      }

      // 3. Biến đổi danh sách nhóm đầu vào (chứa cả URL và Từ khóa) thành danh sách URL nhóm thuần
      const targetGroupUrls = new Set<string>()
      for (const input of config.groups) {
        if (!this.isRunning()) break
        if (input.includes('facebook.com/groups/')) {
          targetGroupUrls.add(input)
          continue
        }
        if (config.groupSourceMode === 'joined') continue

        // Nếu là từ khoá, ưu tiên dùng cache 3 giờ để tránh gọi trang Search liên tục mỗi 1-3 phút
        const kwKey = input.trim().toLowerCase()
        const cached = this.keywordGroupCache.get(kwKey)
        if (cached && Date.now() - cached.cachedAt < 3 * 60 * 60_000 && cached.urls.length > 0) {
          this.log(`⚡ Dùng lại ${cached.urls.length} nhóm đã tìm cho từ khoá "${input}" (tránh tìm kiếm lặp lại)`)
          for (const u of cached.urls) targetGroupUrls.add(u)
          continue
        }

        this.log(`🔍 Tìm kiếm các nhóm cho từ khoá: "${input}"...`)
        try {
          await page.goto(`https://www.facebook.com/groups/search/groups/?q=${encodeURIComponent(input)}`, { waitUntil: 'domcontentloaded' })
          await sleep(3000)

          let foundCount = 0
          const foundForKeyword: string[] = []
          for (let i = 0; i < 5; i++) { // Scroll 5 lần để kiếm cỡ 10-20 nhóm là đẹp
            const urls = await page.evaluate(() => {
              const resultUrls: string[] = []
              const groupPattern = /\/groups\/([a-zA-Z0-9._-]+)/i
              const reserved = new Set(['search', 'discover', 'feed', 'joins', 'create', 'category', 'notifications', 'requests', 'you'])

              // 1. Tìm toàn bộ các thẻ <a> (hỗ trợ cả URL tuyệt đối và đường dẫn tương đối /groups/...)
              const allLinks = Array.from(document.querySelectorAll('a[href*="/groups/"]'))
              for (const a of allLinks) {
                const href = (a as HTMLAnchorElement).href || a.getAttribute('href') || ''
                const match = href.match(groupPattern)
                if (match) {
                  const slug = match[1]
                  if (slug && !reserved.has(slug.toLowerCase())) {
                    resultUrls.push(`https://www.facebook.com/groups/${slug}`)
                  }
                }
              }

              // 2. Tìm trong role="link" hoặc các thẻ div chứa thuộc tính data
              const clickableNodes = Array.from(document.querySelectorAll('[role="link"], [data-headline], div[aria-label]'))
              for (const node of clickableNodes) {
                const href = (node as any).href || node.getAttribute('href') || ''
                const match = href.match(groupPattern)
                if (match) {
                  const slug = match[1]
                  if (slug && !reserved.has(slug.toLowerCase())) {
                    resultUrls.push(`https://www.facebook.com/groups/${slug}`)
                  }
                }
              }

              return Array.from(new Set(resultUrls))
            })

            for (const url of urls) {
              if (!targetGroupUrls.has(url)) {
                targetGroupUrls.add(url)
                foundForKeyword.push(url)
                foundCount++
              }
            }
            if (foundCount >= 15) break // Lấy tối đa 15 nhóm tốt nhất mỗi từ khóa
            await this.humanWheelScroll(page, randomBetween(1150, 1650))
            await sleep(randomBetween(1500, 2600))
          }
          if (foundForKeyword.length > 0) {
            this.keywordGroupCache.set(kwKey, { urls: foundForKeyword, cachedAt: Date.now() })
          }
          this.log(`✅ Đã tìm thấy ${foundCount} nhóm cho từ khóa "${input}"`)
        } catch (err) {
          this.log(`⚠️ Lỗi khi tìm nhóm cho từ khóa "${input}": ${(err as Error).message}`)
        }
      }

      finalGroupList = Array.from(targetGroupUrls)
      const startCursor = finalGroupList.length > 0 && this.groupScanCursor < finalGroupList.length ? this.groupScanCursor : 0
      const remainingInRound = finalGroupList.slice(startCursor)
      const maxAttempts = Math.min(remainingInRound.length, Math.max(batchBudget * 2, 8))
      let advancedCount = 0

      if (finalGroupList.length > 0) {
        const previewEnd = Math.min(finalGroupList.length, startCursor + batchBudget)
        this.log(`🚀 Lượt này ${account.username} quét tối đa ${batchBudget} nhóm (nhóm #${startCursor + 1}..#${previewEnd} / tổng ${finalGroupList.length} nhóm)...`)
      }

      for (const groupUrl of remainingInRound) {
        if (groupsScanned >= batchBudget || advancedCount >= maxAttempts) break
        if (!this.isRunning()) break
        if (browserClosedExternally) {
          this.log('⚠️ Trình duyệt bị đóng giữa chừng, kết thúc lượt quét sớm')
          break
        }

        // Đảm bảo chỉ có 1 tab duy nhất, đóng sạch tab thừa nếu có popup vô tình mở ra
        try {
          const allPages = context.pages()
          if (allPages.length > 1) {
            for (const p of allPages) {
              if (p !== page && !p.isClosed()) {
                await p.close().catch(() => { })
              }
            }
          }
        } catch { }

        // Giải phóng RAM định kỳ sau mỗi 2 nhóm qua V8 Garbage Collector mà KHÔNG cần đóng/mở tab mới
        if (groupsScanned > 0 && groupsScanned % 2 === 0) {
          this.log(`🧹 Đang thu hồi bộ nhớ RAM (${groupsScanned}/${batchBudget} nhóm trong lượt)...`)
          try {
            const client = await page.context().newCDPSession(page).catch(() => null)
            if (client) {
              await client.send('HeapProfiler.collectGarbage').catch(() => { })
              await client.detach().catch(() => { })
            }
          } catch (e) {
            console.warn('[Scanner] Failed to collect garbage:', (e as Error).message)
          }
        }

        try {
          const result = await this.scanGroup(page, groupUrl, config)
          advancedCount++
          if (!result.skippedNotJoined) {
            cycleLeads.push(...result.newLeads)
            newLeads += result.newLeads.length
            totalPostsRead += result.postsRead
            groupsScanned++
          }

          // BÁO NGAY VÀO NHÓM CHAT MESSENGER KHI TÌM ĐƯỢC KHÁCH MỚI Ở NHÓM NÀY:
          if (result.newLeads.length > 0 && config.notifyRecipient && this.isRunning() && !browserClosedExternally) {
            try {
              const currentGroupName = (await page.title()).replace(/\s*\|\s*Facebook.*$/i, '').trim() || groupUrl
              await this.sendDigest(page, config.notifyRecipient, result.newLeads, currentGroupName)
              this.log(`📨 Đã gửi ngay ${result.newLeads.length} khách mới từ nhóm này vào Nhóm chat Messenger`)
            } catch (err) {
              this.log(`⚠️ Chưa gửi được tin nhắn báo khách vào nhóm chat: ${(err as Error).message}`)
            }
          }
        } catch (err) {
          if ((err as Error).message === 'SESSION_EXPIRED') {
            this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập/bị yêu cầu xác minh -> đánh dấu CHECKPOINT`)
            this.store.updateAccountStatus(account.id, 'CHECKPOINT')
            break
          }
          advancedCount++
          this.log(`⚠️ Bỏ qua nhóm ${groupUrl}: ${(err as Error).message}`)
        }
        if (groupsScanned < batchBudget && advancedCount < maxAttempts) {
          await sleep(randomBetween(2500, 4500))
        }
      }

      const cursorState = computeNextGroupCursor(finalGroupList.length, startCursor, advancedCount)
      this.groupScanCursor = cursorState.nextCursor
      roundCompleted = cursorState.roundCompleted
      remainingGroups = cursorState.remainingGroups

      if (this.isRunning() && !browserClosedExternally) {
        const cookies = await context.cookies()
        if (cookies.length > 0) this.store.updateAccountCookie(account.id, JSON.stringify(cookies))
      }
    } finally {
      stoppedByUs = true
      try {
        await context.close()
      } catch (err) {
        console.warn('[Scanner] Failed to close context:', (err as Error).message)
      }
    }

    this.log(
      roundCompleted
        ? `✅ Xong trọn vòng quét: lượt này ${groupsScanned} nhóm (tổng ${finalGroupList.length} nhóm), đọc ${totalPostsRead} bài, ${newLeads} khách mới`
        : `✅ Xong lượt nick ${account.username}: ${groupsScanned}/${batchBudget} nhóm, đọc ${totalPostsRead} bài, ${newLeads} khách mới (còn ${remainingGroups}/${finalGroupList.length} nhóm trong vòng)`,
    )
    if (!browserClosedExternally && this.store.getAccounts().some((a) => a.id === account.id && a.status === 'ACTIVE')) {
      this.store.enqueueAccountForPost(account.id)
    }
    return {
      roundCompleted,
      groupsScanned,
      totalGroups: finalGroupList.length,
      remainingGroups,
      aborted: browserClosedExternally || !this.isRunning(),
    }
  }

  private async discoverCompetitorPostUrls(page: Page, keywords: string[]): Promise<string[]> {
    const discovered = new Set<string>()
    const reserved = new Set([
      'search', 'discover', 'feed', 'joins', 'create', 'category', 'notifications',
      'requests', 'you', 'groups', 'watch', 'marketplace', 'events', 'stories', 'login', 'help', 'pages', 'ads',
    ])

    for (const kw of keywords) {
      if (!this.isRunning() || page.isClosed()) break
      const kwKey = kw.trim().toLowerCase()
      const cached = this.competitorTargetCache.get(kwKey)
      if (cached && Date.now() - cached.cachedAt < 3 * 60 * 60_000 && cached.urls.length > 0) {
        for (const u of cached.urls) discovered.add(u)
        continue
      }

      const foundForKw = new Set<string>()
      try {
        // Nếu người dùng dán trực tiếp Link Fanpage hoặc Link Bài viết của Page -> quét thẳng luôn
        if (/^https?:\/\/(?:www|m|web)\.facebook\.com\//i.test(kw.trim()) && !kw.includes('/groups/')) {
          const directUrl = kw.trim().split('#')[0].replace(/^https?:\/\/(?:m|web)\.facebook\.com/i, 'https://www.facebook.com')
          if (/\/posts\/[a-zA-Z0-9]+/i.test(directUrl) || /permalink\.php\?story_fbid=/i.test(directUrl) || /\/(?:videos|reel)\/[a-zA-Z0-9]+/i.test(directUrl)) {
            foundForKw.add(directUrl)
          } else {
            await page.goto(directUrl, { waitUntil: 'domcontentloaded', timeout: 25000 })
            await sleep(randomBetween(2000, 3200))
            await this.humanWheelScroll(page, randomBetween(750, 1100))
            await sleep(randomBetween(1200, 2000))
            const postsOnDirectPage = await page.evaluate(() => {
              const out: string[] = []
              const links = Array.from(document.querySelectorAll('a[href]')) as HTMLAnchorElement[]
              for (const a of links) {
                const href = a.href || ''
                if (href.includes('/groups/')) continue
                if (/\/posts\/[a-zA-Z0-9]+/i.test(href) || /permalink\.php\?story_fbid=/i.test(href)) {
                  const clean = href.split('#')[0].replace(/^https?:\/\/(?:m|web)\.facebook\.com/i, 'https://www.facebook.com')
                  out.push(clean.includes('permalink.php') ? clean : clean.split('?')[0])
                }
              }
              return Array.from(new Set(out)).slice(0, 4)
            }).catch(() => [] as string[])
            for (const p of postsOnDirectPage) foundForKw.add(p)
            if (postsOnDirectPage.length > 0) {
              const pageTitle = await this.extractRealPageName(page, directUrl)
              this.saveDiscoveredPage(directUrl, pageTitle, kw, postsOnDirectPage[0], 0)
            }
          }
          const kwUrls = Array.from(foundForKw)
          if (kwUrls.length > 0) {
            this.competitorTargetCache.set(kwKey, { urls: kwUrls, cachedAt: Date.now() })
            for (const u of kwUrls) discovered.add(u)
          }
          continue
        }

        // 1. Tìm trực tiếp các bài viết công khai (từ Page/cá nhân, loại bỏ link nhóm)
        await page.goto(`https://www.facebook.com/search/posts/?q=${encodeURIComponent(kw)}`, {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        })
        await sleep(3000)

        for (let s = 0; s < 3; s++) {
          if (!this.isRunning() || page.isClosed()) break
          const postLinks = await page.evaluate(() => {
            const out: string[] = []
            const links = Array.from(document.querySelectorAll('a[href]')) as HTMLAnchorElement[]
            for (const a of links) {
              const href = a.href || a.getAttribute('href') || ''
              if (!href || href.includes('/groups/')) continue
              if (
                /\/posts\/[a-zA-Z0-9]+/i.test(href) ||
                /permalink\.php\?story_fbid=/i.test(href) ||
                /\/(?:videos|reel)\/[a-zA-Z0-9]+/i.test(href)
              ) {
                const clean = href.split('#')[0].replace(/^https?:\/\/(?:m|web)\.facebook\.com/i, 'https://www.facebook.com')
                out.push(clean.includes('permalink.php') ? clean : clean.split('?')[0])
              }
            }
            return Array.from(new Set(out))
          }).catch(() => [] as string[])

          for (const link of postLinks) {
            if (foundForKw.size >= 5) break
            foundForKw.add(link)
          }
          if (foundForKw.size >= 5) break
          await this.humanWheelScroll(page, randomBetween(950, 1400))
          await sleep(randomBetween(1300, 2200))
        }

        // 2. Cuộn lấy FULL danh sách Fanpage đối thủ theo từ khoá & kiểm tra bài viết / video trong 2 tháng gần nhất (<= 60 ngày)
        await page.goto(`https://www.facebook.com/search/pages/?q=${encodeURIComponent(kw)}`, {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        })
        await sleep(3000)

        const allPageLinks = new Set<string>()
        let noNewPagesRounds = 0
        for (let scrollRound = 0; scrollRound < 6; scrollRound++) {
          if (!this.isRunning() || page.isClosed()) break
          const batchLinks = await page.evaluate((reservedArr: string[]) => {
            const reservedSet = new Set(reservedArr)
            const out: string[] = []
            // CHỈ lấy link kết quả nằm trong khu vực danh sách tìm kiếm chính (div[role="main"]), tránh quơ nhầm menu/sidebar
            const resultScope = document.querySelector('div[role="main"]')
            if (!resultScope) return out
            const cards = Array.from(resultScope.querySelectorAll('div[role="article"]'))
            const linkElements = cards.length > 0
              ? cards.flatMap((c) => Array.from(c.querySelectorAll('a[href]')) as HTMLAnchorElement[])
              : (Array.from(resultScope.querySelectorAll('a[href]')) as HTMLAnchorElement[])

            for (const a of linkElements) {
              const href = (a.href || '').split('?')[0].replace(/\/+$/, '')
              const m = href.match(/^https:\/\/(?:www|m|web)\.facebook\.com\/([a-zA-Z0-9._-]+)$/i)
              if (!m) continue
              const slug = m[1]
              if (!slug || reservedSet.has(slug.toLowerCase()) || slug.endsWith('.php')) continue
              out.push(`https://www.facebook.com/${slug}`)
            }
            return Array.from(new Set(out))
          }, Array.from(reserved)).catch(() => [] as string[])

          const beforeSize = allPageLinks.size
          for (const pl of batchLinks) {
            if (allPageLinks.size >= 15) break
            allPageLinks.add(pl)
          }
          if (allPageLinks.size >= 15) break
          if (allPageLinks.size === beforeSize) {
            noNewPagesRounds++
            if (noNewPagesRounds >= 2) break
          } else {
            noNewPagesRounds = 0
          }
          await this.humanWheelScroll(page, randomBetween(1100, 1600))
          await sleep(randomBetween(1500, 2500))
        }

        const pageLinks = Array.from(allPageLinks)
        this.log(`🔎 Tìm thấy ${pageLinks.length} Fanpage cho từ khoá "${kw}", đang kiểm tra bài viết & video trong 2 tháng gần nhất...`)

        for (const pageUrl of pageLinks) {
          if (!this.isRunning() || page.isClosed()) break
          try {
            await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 25000 })
            await sleep(randomBetween(2000, 3200))
            await this.humanWheelScroll(page, randomBetween(850, 1300))
            await sleep(randomBetween(1200, 2100))
            // Hover các thẻ thời gian để Facebook nhả link bài viết thật thay vì href="#"
            await this.revealLazyPostLinks(page)

            const collectPageMediaAndAges = async () => page.evaluate(() => {
              const mediaUrls: string[] = []
              const mainEl = document.querySelector('div[role="main"]') || document.body
              const links = Array.from(mainEl.querySelectorAll('a[href]')) as HTMLAnchorElement[]
              for (const a of links) {
                const href = a.href || ''
                if (!href || href.includes('/groups/')) continue
                if (
                  /\/posts\/[a-zA-Z0-9]+/i.test(href) ||
                  /permalink\.php\?story_fbid=/i.test(href) ||
                  /\/(?:videos|reel)\/[a-zA-Z0-9]+/i.test(href) ||
                  /watch\/\?v=\d+/i.test(href)
                ) {
                  const clean = href.split('#')[0].replace(/^https?:\/\/(?:m|web)\.facebook\.com/i, 'https://www.facebook.com')
                  mediaUrls.push(clean.includes('permalink.php') || clean.includes('watch/?v=') ? clean : clean.split('?')[0])
                }
              }

              const timeTexts: string[] = []
              for (const a of links) {
                const label = (a.getAttribute('aria-label') || a.innerText || '').trim()
                if (/(?:vừa xong|just now|hôm qua|yesterday|phút|giờ|ngày|tuần|tháng|năm|mins?|hrs?|days?|weeks?|months?|years?)/i.test(label) && label.length < 45) {
                  timeTexts.push(label)
                }
              }

              return {
                urls: Array.from(new Set(mediaUrls)).slice(0, 3),
                timeTexts: Array.from(new Set(timeTexts)).slice(0, 8),
              }
            }).catch(() => ({ urls: [] as string[], timeTexts: [] as string[] }))

            let pageCheck = await collectPageMediaAndAges()

            // Nếu tường chính không thấy bài/video -> kiểm tra thêm tab /videos của Fanpage
            if (pageCheck.urls.length === 0 && !page.isClosed()) {
              await page.goto(`${pageUrl}/videos`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => { })
              await sleep(2000)
              pageCheck = await collectPageMediaAndAges()
            }

            const pageTitle = await this.extractRealPageName(page, pageUrl)
            if (pageCheck.urls.length === 0) {
              this.log(`⏭️ Bỏ qua "${pageTitle}" (không tìm thấy bài viết/video công khai)`)
              continue
            }

            // Kiểm tra hoạt động trong 2 tháng gần nhất (<= 60 ngày)
            const parsedAges = pageCheck.timeTexts
              .map((t) => parsePostAgeDays(t))
              .filter((d): d is number => d !== null)
            const minAgeDays = parsedAges.length > 0 ? Math.min(...parsedAges) : null
            if (minAgeDays !== null && minAgeDays > 60) {
              this.log(`⏭️ Bỏ qua "${pageTitle}" vì bài/video mới nhất đã quá 2 tháng (${minAgeDays} ngày trước)`)
              continue
            }

            this.log(`✅ Lưu Page "${pageTitle}" (${pageCheck.urls.length} bài/video${minAgeDays !== null ? `, mới nhất ${minAgeDays} ngày trước` : ''})`)
            for (const p of pageCheck.urls) foundForKw.add(p)
            this.saveDiscoveredPage(pageUrl, pageTitle, kw, pageCheck.urls[0], 0)
          } catch { }
        }
      } catch (err) {
        this.log(`⚠️ Lỗi tìm Page/Bài viết cho từ khoá "${kw}": ${(err as Error).message}`)
      }

      const kwUrls = Array.from(foundForKw)
      if (kwUrls.length > 0) {
        this.competitorTargetCache.set(kwKey, { urls: kwUrls, cachedAt: Date.now() })
        for (const u of kwUrls) discovered.add(u)
      }
    }

    return Array.from(discovered)
  }

  private async scanCompetitorPostComments(
    page: Page,
    postUrl: string,
    config: ScannerConfig,
  ): Promise<{ pageName: string; newLeads: ScrapedLead[] }> {
    if (page.isClosed()) throw new Error('PAGE_CLOSED')
    await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 35000 })
    await sleep(3000)

    const isLoginScreen = await page
      .evaluate(() => !!document.querySelector('input[name="email"], input[name="pass"]') || /login|checkpoint/i.test(location.href))
      .catch(() => false)
    if (isLoginScreen) throw new Error('SESSION_EXPIRED')

    // Nếu là Reel hoặc Video mà khung bình luận đang đóng -> bấm mở khung bình luận trước
    if (/\/(?:reel|videos)\//i.test(postUrl) || /watch\/\?v=/i.test(postUrl)) {
      try {
        const openCmtBtn = page.locator('div[aria-label="Bình luận"][role="button"], div[aria-label="Comment"][role="button"]').first()
        if (await openCmtBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await this.safeHumanClick(openCmtBtn)
          await sleep(randomBetween(1100, 1800))
        }
      } catch { }
    }

    // Chuyển bộ lọc bình luận từ "Phù hợp nhất" sang "Tất cả bình luận" (ưu tiên số 1 để mở khóa comment ngắn như ".", "ib")
    await this.switchCommentsToAll(page, 1)
    try {
      const viewMoreBtn = page.locator('div[role="button"], span').filter({
        hasText: /Xem thêm bình luận|View more comments|Xem bình luận trước/i,
      }).first()
      if (await viewMoreBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await this.safeHumanClick(viewMoreBtn)
        await sleep(randomBetween(1500, 2400))
      }
    } catch { }

    const extracted = await page.evaluate(() => {
      const invalidNames = new Set(['video', 'trang chủ', 'trang chu', 'home', 'watch', 'facebook', 'fanpage', 'thông báo', 'notifications'])
      const isValidName = (s: string) => s && !invalidNames.has(s.toLowerCase())

      const rawTitle = (document.title || '').replace(/\s*\|\s*Facebook.*$/i, '').trim()
      const mainHeading = (document.querySelector('div[role="main"] h1, div[role="main"] h2 span a')?.textContent || '').trim()
      const pageHeading = isValidName(mainHeading) ? mainHeading : (isValidName(rawTitle) ? rawTitle : '')
      const comments: Array<{ authorName: string; authorUrl?: string; content: string }> = []

      const nodes = Array.from(document.querySelectorAll('div[role="article"], div[aria-label*="bình luận" i], div[aria-label*="comment" i]')) as HTMLElement[]
      for (const node of nodes) {
        const isNested = !!node.parentElement?.closest('div[role="article"]')
        const aria = node.getAttribute('aria-label') || ''
        if (!isNested && !/bình luận|comment/i.test(aria)) continue

        const authorLink = node.querySelector('a[href*="/user/"], a[role="link"]') as HTMLAnchorElement | null
        const strongAuthor = node.querySelector('strong, span[dir="auto"]') as HTMLElement | null
        const authorName = (authorLink?.innerText || strongAuthor?.innerText || '').trim()
        if (!authorName) continue

        const authorUrl = authorLink?.href ? authorLink.href.split('?')[0] : undefined
        let content = ''
        const dirEls = Array.from(node.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]
        for (const el of dirEls) {
          const t = (el.innerText || el.textContent || '').trim()
          if (!t || t === authorName) continue
          if (/^(?:thích|phản hồi|trả lời|chia sẻ|like|reply|share|\d+\s*(?:giờ|ngày|phút|h|d|m|w|tuần))/i.test(t)) continue
          content = t
          break
        }
        if (content && content.length <= 500) {
          comments.push({ authorName, authorUrl, content })
        }
      }

      return { pageName: pageHeading, comments }
    }).catch(() => ({ pageName: 'Fanpage', comments: [] as Array<{ authorName: string; authorUrl?: string; content: string }> }))

    const pageNameLower = extracted.pageName.toLowerCase()
    const defaultCommentKws = [
      'ib', 'inbox', 'tư vấn', 'tu van', 'chấm', '.', 'xin việc', 'xin viec',
      'tìm việc', 'tim viec', 'còn tuyển', 'con tuyen', 'làm ở đâu', 'lam o dau',
      'lương', 'luong', 'ứng tuyển', 'ung tuyen', 'slot', 'zalo', 'sdt', 'quan tâm',
    ]
    const filterKws = Array.from(new Set([
      ...(config.commentKeywords || []),
      ...(config.keywords || []),
      ...defaultCommentKws,
    ]))

    const newLeads: ScrapedLead[] = []
    for (const cmt of extracted.comments) {
      // Bỏ qua bình luận trả lời của chính chủ Fanpage
      if (pageNameLower && cmt.authorName.toLowerCase() === pageNameLower) continue

      const evalRes = evaluateCandidateComment(cmt.content, cmt.authorName, filterKws, config.industryMode)
      if (!evalRes.matched || evalRes.matchedKeywords.length === 0) continue

      const cleanUrl = normalizePostUrl(postUrl)
      const hash = createHash('sha1').update(`${cleanUrl}|${cmt.authorName}|${cmt.content}`).digest('hex').slice(0, 14)
      const lead: ScrapedLead = {
        id: `fb_page_cmt_${hash}`,
        groupName: `Page đối thủ: ${extracted.pageName}`,
        authorName: cmt.authorName,
        authorUrl: cmt.authorUrl,
        content: `[Bình luận Page/Ads] "${cmt.content}"`,
        postUrl: cleanUrl,
        postTimeText: 'Bình luận Page',
        matchedKeywords: Array.from(new Set([...evalRes.matchedKeywords, 'Bình luận Page đối thủ'])),
        timestamp: Date.now(),
        status: 'new',
      }

      if (this.store.addLead(lead)) {
        newLeads.push(lead)
        this.pushEvent('scanner:new_lead', lead)
      }
    }

    // Lưu/cập nhật Page đối thủ đang hoạt động vào kho Page tiềm năng
    const pageUrlMatch = postUrl.match(/^(https:\/\/(?:www|m|web)\.facebook\.com\/([^/?#]+))/i)
    const fallbackSlug = pageUrlMatch ? pageUrlMatch[2] : 'Fanpage'
    const resolvedPageName = extracted.pageName || fallbackSlug
    if (pageUrlMatch && !['groups', 'permalink.php', 'watch', 'reel', 'videos'].includes(pageUrlMatch[2].toLowerCase())) {
      this.saveDiscoveredPage(
        `https://www.facebook.com/${pageUrlMatch[2]}`,
        resolvedPageName,
        undefined,
        postUrl,
        newLeads.length,
      )
    }

    return { pageName: resolvedPageName, newLeads }
  }

  private async extractRealPageName(page: Page, pageUrl: string): Promise<string> {
    const fallback = pageUrl.split('/').filter(Boolean).pop() || 'Fanpage'
    try {
      const name = await page.evaluate(() => {
        const invalid = new Set(['video', 'trang chủ', 'trang chu', 'home', 'watch', 'facebook', 'fanpage', 'thông báo', 'notifications'])
        const h1 = (document.querySelector('div[role="main"] h1')?.textContent || '').trim()
        if (h1 && !invalid.has(h1.toLowerCase())) return h1
        const title = (document.title || '').replace(/\s*\|\s*Facebook.*$/i, '').trim()
        if (title && !invalid.has(title.toLowerCase())) return title
        return ''
      })
      return name || fallback
    } catch {
      return fallback
    }
  }

  private saveDiscoveredPage(
    pageUrl: string,
    name: string,
    matchedKeyword: string | undefined,
    lastPostUrl: string | undefined,
    addedLeads: number,
  ): void {
    const slugMatch = pageUrl.match(/facebook\.com\/([^/?#]+)/i)
    const id = (slugMatch ? slugMatch[1] : pageUrl).toLowerCase()
    this.store.upsertDiscoveredPage({
      id,
      name,
      pageUrl,
      matchedKeyword,
      lastPostUrl,
      hasActivePosts: true,
      lastScannedAt: Date.now(),
      addedLeads,
    })
    this.pushEvent('scanner:pages_updated', this.store.getDiscoveredPages())
  }

  /**
   * Switches Facebook's default "Most relevant / Phù hợp nhất" comment filter
   * to "All comments / Tất cả bình luận" (or "Newest / Mới nhất" fallback) so short
   * comments like ".", "ib", "chấm" are not hidden by Facebook's relevance filter.
   * When scopeSelector is provided, only targets the sort button inside that post card or modal.
   */
  private async switchCommentsToAll(page: Page, maxDropdowns: number = 1, scopeSelector?: string): Promise<void> {
    if (page.isClosed()) return
    try {
      const root = scopeSelector ? page.locator(scopeSelector).first() : page
      for (let attempt = 0; attempt < maxDropdowns; attempt++) {
        if (page.isClosed()) break
        const sortBtn = root
          .locator('div[role="button"], span[role="button"]')
          .filter({ hasText: /^Phù hợp nhất$|^Most relevant$/i })
          .first()
        if (!(await sortBtn.isVisible({ timeout: 1000 }).catch(() => false))) break

        await this.safeHumanClick(sortBtn)
        await sleep(randomBetween(550, 950))

        // Facebook renders dropdown menus inside a root portal, so always locate menu items on `page`
        const allCommentsItem = page
          .locator('div[role="menuitem"], div[role="menuitemradio"]')
          .filter({ hasText: /Tất cả bình luận|All comments/i })
          .first()
        if (await allCommentsItem.isVisible({ timeout: 1000 }).catch(() => false)) {
          await this.safeHumanClick(allCommentsItem)
          await sleep(randomBetween(950, 1550))
          continue
        }

        const newestItem = page
          .locator('div[role="menuitem"], div[role="menuitemradio"]')
          .filter({ hasText: /Mới nhất|Newest/i })
          .first()
        if (await newestItem.isVisible({ timeout: 800 }).catch(() => false)) {
          await this.safeHumanClick(newestItem)
          await sleep(randomBetween(950, 1550))
        } else {
          await page.keyboard.press('Escape').catch(() => { })
          break
        }
      }
    } catch { }
  }

  private async scanGroup(
    page: Page,
    groupUrl: string,
    config: ScannerConfig,
  ): Promise<{ postsRead: number; newLeads: ScrapedLead[]; skippedNotJoined?: boolean }> {
    if (page.isClosed()) throw new Error('PAGE_CLOSED')
    await page.goto(`${groupUrl}?sorting_setting=CHRONOLOGICAL`, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(async (err) => {
      if (err.message?.includes('crash') || err.message?.includes('Target closed') || page.isClosed()) {
        throw new Error('PAGE_CRASHED')
      }
      // Thử reload lại một lần nếu gặp lỗi tải trang
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => { })
    })
    await sleep(randomBetween(1500, 2500))

    if (page.isClosed()) throw new Error('PAGE_CRASHED')

    const isLoginScreen = await page
      .evaluate(() => !!document.querySelector('input[name="email"], input[name="pass"]') || /login|checkpoint/i.test(location.href))
      .catch(() => false)
    if (isLoginScreen) throw new Error('SESSION_EXPIRED')

    if (config.groupSourceMode === 'joined') {
      const membership = await page.evaluate(() => {
        const labels = Array.from(document.querySelectorAll('[role="button"], button')).map((node) =>
          `${node.getAttribute('aria-label') || ''} ${(node as HTMLElement).innerText || node.textContent || ''}`.toLowerCase().trim(),
        )
        if (labels.some((label) => /đã tham gia|joined/.test(label))) return 'joined'
        if (labels.some((label) => /hủy yêu cầu|cancel request|đã gửi yêu cầu/.test(label))) return 'pending'
        return 'not_joined'
      }).catch(() => 'not_joined')
      if (membership !== 'joined') {
        this.log(`⏭️ Bỏ qua nhóm ${groupUrl}: tài khoản chưa tham gia hoặc yêu cầu vẫn đang chờ duyệt.`)
        return { postsRead: 0, newLeads: [], skippedNotJoined: true }
      }
    }

    // Lọc nhóm dưới 10.000 thành viên (chỉ bỏ qua khi đọc được rõ số thành viên < 10.000)
    const memberCountText = await page.evaluate(() => {
      const header = document.querySelector('div[role="main"]') || document.body
      const candidates = Array.from(header.querySelectorAll('a, span, div')).slice(0, 120)
      for (const el of candidates) {
        const txt = ((el as HTMLElement).innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
        if (txt.length > 0 && txt.length <= 50 && /(?:members|thành\s*viên)/i.test(txt) && /\d/.test(txt)) {
          return txt
        }
      }
      return ''
    }).catch(() => '')

    const memberCount = parseGroupMemberCount(memberCountText)
    if (memberCount !== null && memberCount < MIN_GROUP_MEMBERS) {
      this.log(`⏭️ Bỏ qua nhóm ${groupUrl}: chỉ có ${memberCount.toLocaleString()} thành viên (< ${MIN_GROUP_MEMBERS.toLocaleString()}).`)
      return { postsRead: 0, newLeads: [] }
    }

    // Kích hoạt bộ cảm biến phát hiện người dùng chạm/thao tác màn hình để tạm dừng 30s
    await this.setupUserInteractionDetector(page)

    const groupName = (await page.title()).replace(/\s*\|\s*Facebook.*$/i, '').trim()
    const newLeads: ScrapedLead[] = []

    // Facebook virtualizes the feed (old posts leave the DOM), so accumulate posts across scroll rounds
    const collected = new Map<string, RawPost>()
    const maxAgeDays = config.maxPostAgeDays ?? 3
    let consecutiveOldPosts = 0
    let consecutiveScannedPosts = 0
    const existingLeads = this.store.getLeads()
    const scannedPostIds = new Set(this.store.getScannedPostIds())
    const newlyScannedIds: string[] = []
    const inspectedCommentPostKeys = new Set<string>()
    const matchedPostIds = new Set<string>()
    const skippedOldOrSpamPostIds = new Set<string>()
    const previouslyScannedInSessionIds = new Set<string>()
    const MAX_DIAGNOSTIC_LOGS_PER_GROUP = 5
    let diagnosticLoggedCount = 0
    let loggedMissingUrlHint = false
    const ownIdentities = buildOwnAccountIdentities([
      ...this.store.getAccounts(),
      ...this.store.getAiAccounts(),
    ])
    const ownPhones: string[] = Array.from(
      new Set(
        (this.store.getAiConfig().jobs || [])
          .map((j) => (j.contactInfo || '').replace(/\D/g, ''))
          .filter((p) => p.length >= 9),
      ),
    )

    const defaultCandidateCommentKws = config.industryMode === 'SPA_BEAUTY' ? [
      'gia sao', 'giá sao', 'xin gia', 'xin giá', 'ib gia', 'ib giá', 'inbox gia', 'inbox giá',
      'bao nhieu tien', 'bao nhiêu tiền', 'bao nhieu 1 buoi', 'bao nhiêu 1 buổi', 'may buoi', 'mấy buổi',
      'o dau vay', 'ở đâu vậy', 'dia chi o dau', 'địa chỉ ở đâu', 'o dau a', 'ở đâu ạ',
      'tu van', 'tư vấn', 'tu van em', 'tư vấn em', 'co dau ko', 'có đau không',
      'tri mun', 'trị mụn', 'nan mun', 'nặn mụn', 'triet long', 'triệt lông',
      'lam nail', 'làm nail', 'noi mi', 'nối mi', 'cham soc da', 'chăm sóc da',
    ] : [
      'xin viec', 'xin việc', 'tim viec', 'tìm việc', 'can viec', 'cần việc',
      'con tuyen', 'còn tuyển', 'con tuyen ko', 'còn tuyển không', 'con nhan ko', 'còn nhận không',
      'con khong a', 'còn không ạ', 'con ko a', 'còn ko ạ', 'con ca', 'còn ca',
      'xin jd', 'apply', 'nop cv', 'nộp cv', 'xin info', 'xin tt', 'xin thong tin', 'cho e xin tt', 'cho em xin tt',
      'ib', 'inbox', 'quan tam', 'quan tâm', 'qtam', 'e quan tam', 'em quan tam',
      'nhan nam', 'nhan nu', 'nhận nam', 'nhận nữ', 'nam duoc ko', 'nam được không',
      'nu duoc ko', 'nữ được không', 'chua du 18', 'chưa đủ 18', 'du 18 tuoi',
      'ca dem', 'ca ngay', 'thoi vu', 'thời vụ', 'co nhan thoi vu ko',
      'lam o dau', 'làm ở đâu', 'cty nao', 'công ty nào', 'cv gi', 'công việc gì',
      'xin slot', 'e xin slot', 'em xin slot', 'cho e 1 slot', '1 slot',
      'di lam ngay', 'đi làm ngay', 'di lam luon', 'đi làm luôn',
    ]
    const commentFilterKws = Array.from(new Set([
      ...(config.commentKeywords || []),
      ...(config.keywords || []),
      ...defaultCandidateCommentKws,
    ]))
    const scanCommentsEnabled = Boolean(config.scanComments || (config.commentKeywords && config.commentKeywords.length > 0))
    if (!scanCommentsEnabled) {
      this.log(`⚠️ [Cấu hình] Tùy chọn "Quét bình luận" đang TẮT -> bỏ qua mở bình luận bài HR.`)
    }

    const collect = async (): Promise<boolean> => {
      // Chỉ đóng popup chắn màn hình — TUYỆT ĐỐI KHÔNG bấm "Xem thêm / See more" vào bài dài của HR
      await this.prepareFeedViewportNaturally(page)
      await this.revealLazyPostLinks(page)

      const posts = await this.extractPosts(page)
      this.log(`[Debug] Lượt này bóc được ${posts.length} bài trên màn hình, tổng đã gom: ${collected.size + posts.length}`)
      if (posts.length === 0 && !loggedMissingUrlHint) {
        loggedMissingUrlHint = true
        const domDiag = await page
          .evaluate(() => {
            const feed = document.querySelector('div[role="feed"]')
            const articles = document.querySelectorAll('div[role="article"]').length
            const posinsets = document.querySelectorAll('div[aria-posinset]').length
            const storyMsgs = document.querySelectorAll(
              'div[data-ad-preview="message"], div[data-ad-comet-preview="message"], div[data-ad-rendering-role="story_message"], div[data-ad-rendering-role="profile_name"]',
            ).length
            const feedChildren = feed ? feed.children.length : 0
            const mainScope = feed || document.querySelector('div[role="main"]') || document.body
            const sampleHrefs = Array.from(mainScope.querySelectorAll('a[href]'))
              .map((a) => (a as HTMLAnchorElement).getAttribute('href') || '')
              .filter((h) => h && h !== '#' && !/\/(?:notifications|messages|watch|marketplace|bookmarks|friends)/i.test(h))
              .slice(0, 4)
              .map((h) => h.slice(0, 60))
            return {
              url: location.href.slice(0, 80),
              articles,
              posinsets,
              feedChildren,
              storyMsgs,
              sampleHrefs,
            }
          })
          .catch(() => null)
        if (domDiag) {
          this.log(
            `⚠️ [Debug DOM 0 bài] url=${domDiag.url} | feed=${domDiag.feedChildren} art=${domDiag.articles} pos=${domDiag.posinsets} msg=${domDiag.storyMsgs} | links=${domDiag.sampleHrefs.join(' ; ') || 'none'}`,
          )
        }
      }

      const harvestCandidateCommentsForHrPost = async (
        post: RawPost,
        cleanUrl: string,
        evalResult: EvaluationResult,
        isPreviouslyScanned: boolean,
        ageDays: number | null,
        isOwnPost: boolean,
      ): Promise<Array<{ authorName: string; authorUrl?: string; content: string; matchedKeywords: string[] }>> => {
        if (
          !shouldInspectHrPostComments({
            scanCommentsEnabled,
            isPreviouslyScanned,
            ageDays,
            maxAgeDays,
            postMatchedAsCandidate: evalResult.matched,
            rejectReason: evalResult.rejectReason,
            content: post.content,
            industryMode: config.industryMode,
            commentCount: post.commentCount ?? 0,
            hasCommentTrigger: Boolean(post.hasCommentTrigger),
            visibleCommentCount: post.comments?.length ?? 0,
            isOwnPost,
          })
        ) {
          return []
        }

        const mergedRawComments: RawComment[] = post.comments ? [...post.comments] : []
        const visibleCount = post.comments?.length ?? 0
        const expectedCount = post.commentCount ?? 0
        const needsClickExpansion = Boolean(
          post.hasCommentTrigger ||
          post.hasCommentSortFilter ||
          (expectedCount > 0 && visibleCount < expectedCount),
        )

        if (
          needsClickExpansion &&
          !inspectedCommentPostKeys.has(cleanUrl) &&
          this.isRunning() &&
          !page.isClosed()
        ) {
          inspectedCommentPostKeys.add(cleanUrl)
          const countHint = post.commentCount && post.commentCount > 0 ? ` (${post.commentCount} bình luận)` : ''
          const postTag = isOwnPost ? 'Bài nhà mình có bình luận' : 'Bài HR có bình luận'
          this.log(`💬 [${postTag}] "${post.authorName}"${countHint} -> bấm xem bình luận tìm ứng viên...`)

          const expandedComments = await this.inspectCommentsForHrPost(page, post)
          await sleep(randomBetween(450, 850))
          for (const expanded of expandedComments) {
            if (
              !mergedRawComments.some(
                (existing) =>
                  existing.authorName.toLowerCase() === expanded.authorName.toLowerCase() &&
                  existing.content.toLowerCase() === expanded.content.toLowerCase(),
              )
            ) {
              mergedRawComments.push(expanded)
            }
          }
          this.log(`🔎 [Đọc bình luận] "${post.authorName}": bóc được ${mergedRawComments.length} bình luận để lọc ứng viên.`)
        }

        const matchedCandidates: Array<{ authorName: string; authorUrl?: string; content: string; matchedKeywords: string[] }> = []
        for (const cmt of mergedRawComments) {
          // Tuyệt đối không lưu bình luận của chính các nick nhà mình làm ứng viên
          if (isOwnAccountAuthor(cmt.authorName, cmt.authorUrl, ownIdentities)) continue

          const evalCmt = evaluateCandidateComment(cmt.content, cmt.authorName, commentFilterKws, config.industryMode)
          if (evalCmt.matched && evalCmt.matchedKeywords.length > 0) {
            if (
              !matchedCandidates.some(
                (item) =>
                  item.authorName.toLowerCase() === cmt.authorName.toLowerCase() &&
                  item.content.toLowerCase() === cmt.content.toLowerCase(),
              )
            ) {
              matchedCandidates.push({
                authorName: cmt.authorName,
                authorUrl: cmt.authorUrl,
                content: cmt.content,
                matchedKeywords: evalCmt.matchedKeywords,
              })
            }
          }
        }

        return matchedCandidates
      }

      // Quét và lọc bài viết ngay lập tức trong từng lượt cuộn (Real-time Stream)
      for (const post of posts) {
        if (!this.isRunning() || page.isClosed()) break

        // KIỂM TRA BẮT BUỘC: PHẢI CÓ LINK BÀI VIẾT CHÍNH XÁC, TUYỆT ĐỐI KHÔNG LẤY MỖI LINK NHÓM
        if (!isExactPostUrl(post.postUrl)) {
          continue
        }

        const postId = extractFacebookPostId(post.postUrl)
        const id = this.buildLeadId(post)
        const cleanUrl = normalizePostUrl(post.postUrl)

        // Nếu bài HR/bài nhà mình đã thấy phần đầu ở lượt cuộn trước (chưa lộ phần chân bài có bình luận),
        // mà lượt cuộn này vừa lộ nút bình luận -> bấm xem bình luận ngay để không bỏ sót!
        if (collected.has(id)) {
          const hasVisibleCommentInfo = Boolean(
            post.hasCommentTrigger ||
            post.hasCommentSortFilter ||
            (post.commentCount ?? 0) > 0 ||
            (post.comments?.length ?? 0) > 0,
          )
          if (
            scanCommentsEnabled &&
            hasVisibleCommentInfo &&
            !matchedPostIds.has(id) &&
            !skippedOldOrSpamPostIds.has(id) &&
            !inspectedCommentPostKeys.has(cleanUrl)
          ) {
            const ageDays = parsePostAgeDays(post.postTimeText)
            const isOwnPost = isOwnRecruitmentPost({
              authorName: post.authorName,
              authorUrl: post.authorUrl,
              content: post.content,
              ownIdentities,
              ownPhones,
            })
            const wasPreviouslyScanned = previouslyScannedInSessionIds.has(id)
            const evalResult = evaluatePostMatch(post.content, config, post.authorName, groupName)
            const lateComments = await harvestCandidateCommentsForHrPost(
              post,
              cleanUrl,
              evalResult,
              wasPreviouslyScanned,
              ageDays,
              isOwnPost,
            )
            for (const cmt of lateComments) {
              const cmtLeadId = `fb_cmt_${createHash('sha1').update(`${cleanUrl}_${cmt.authorName}_${cmt.content}`).digest('hex').slice(0, 16)}`
              const cmtLead: ScrapedLead = {
                id: cmtLeadId,
                groupName,
                authorName: `💬 ${cmt.authorName}`,
                authorUrl: cmt.authorUrl || undefined,
                content: buildCommentLeadContent({
                  commentText: cmt.content,
                  postUrl: post.postUrl,
                  postContent: post.content,
                  isOwnPost,
                }),
                postUrl: post.postUrl,
                postTimeText: post.postTimeText,
                matchedKeywords: [
                  isOwnPost ? 'Ứng viên bình luận bài nhà mình' : 'Ứng viên bình luận xin việc',
                  ...cmt.matchedKeywords,
                ],
                timestamp: Date.now(),
                status: 'new',
              }
              if (this.store.addLead(cmtLead)) {
                existingLeads.unshift(cmtLead)
                newLeads.push(cmtLead)
                this.pushEvent('scanner:new_lead', cmtLead)
                const tag = isOwnPost ? 'Bắt ứng viên từ cmt bài nhà mình' : 'Bắt ứng viên từ cmt bài HR'
                this.log(`🎯 [${tag}]: "${cmt.authorName}" - "${cmt.content.slice(0, 50)}"`)
              }
            }
          }
          continue
        }

        if (!collected.has(id)) {
          collected.set(id, post)

          // 1. NẾU BÀI NÀY ĐÃ TỪNG ĐƯỢC BẮT HOẶC ĐÃ QUÉT QUA Ở CÁC LƯỢT TRƯỚC:
          // - Bài nhà mình đăng (<= 2 ngày): tiếp tục bấm xem bình luận mới để không sót khách chính chủ.
          // - Bài HR đối thủ đăng < 24h (ageDays === 0): bấm xem bình luận để bóc thêm ứng viên MỚI (quá 24h không quét lại).
          // - Mọi bài khác: bỏ qua ngay lập tức.
          const tempLead: ScrapedLead = {
            id,
            authorName: post.authorName,
            content: post.content,
            postUrl: post.postUrl,
            timestamp: Date.now(),
            status: 'new',
            matchedKeywords: [],
          }
          const isAlreadyInLeads = existingLeads.some((l) => !l.id.startsWith('fb_cmt_') && isSameLead(l, tempLead))
          const isPreviouslyScanned = Boolean((postId && scannedPostIds.has(postId)) || isAlreadyInLeads)
          const ageDays = parsePostAgeDays(post.postTimeText)
          const isOwnPost = isOwnRecruitmentPost({
            authorName: post.authorName,
            authorUrl: post.authorUrl,
            content: post.content,
            ownIdentities,
            ownPhones,
          })

          if (isPreviouslyScanned) {
            previouslyScannedInSessionIds.add(id)
            let addedFreshCommentLeads = 0
            const eligibleForCommentRecheck =
              scanCommentsEnabled &&
              (ageDays === 0 || (isOwnPost && ageDays !== null && ageDays <= MAX_HR_COMMENT_INSPECT_AGE_DAYS))

            if (eligibleForCommentRecheck) {
              const prevEval = evaluatePostMatch(post.content, config, post.authorName, groupName)
              const canRecheck =
                isOwnPost ||
                shouldRescanHrPostComments({
                  isPreviouslyScanned: true,
                  ageDays,
                  scanCommentsEnabled,
                  postMatchedAsCandidate: prevEval.matched,
                  rejectReason: prevEval.rejectReason,
                })
              if (canRecheck) {
                const postCandidateComments = await harvestCandidateCommentsForHrPost(
                  post,
                  cleanUrl,
                  prevEval,
                  true,
                  ageDays,
                  isOwnPost,
                )
                for (const cmt of postCandidateComments) {
                  const cmtLeadId = `fb_cmt_${createHash('sha1').update(`${cleanUrl}_${cmt.authorName}_${cmt.content}`).digest('hex').slice(0, 16)}`
                  const cmtLead: ScrapedLead = {
                    id: cmtLeadId,
                    groupName,
                    authorName: `💬 ${cmt.authorName}`,
                    authorUrl: cmt.authorUrl || undefined,
                    content: buildCommentLeadContent({
                      commentText: cmt.content,
                      postUrl: post.postUrl,
                      postContent: post.content,
                      isOwnPost,
                    }),
                    postUrl: post.postUrl,
                    postTimeText: post.postTimeText,
                    matchedKeywords: [
                      isOwnPost ? 'Ứng viên bình luận bài nhà mình' : 'Ứng viên bình luận xin việc',
                      ...cmt.matchedKeywords,
                    ],
                    timestamp: Date.now(),
                    status: 'new',
                  }
                  if (this.store.addLead(cmtLead)) {
                    existingLeads.unshift(cmtLead)
                    newLeads.push(cmtLead)
                    addedFreshCommentLeads++
                    this.pushEvent('scanner:new_lead', cmtLead)
                    const label = isOwnPost ? 'bài nhà mình ≤2 ngày' : 'bài HR <24h'
                    this.log(`🎯 [Bắt thêm ứng viên cmt mới trên ${label}]: "${cmt.authorName}" - "${cmt.content.slice(0, 50)}"`)
                  }
                }
              }
            }

            if (addedFreshCommentLeads > 0) {
              consecutiveScannedPosts = 0
              continue
            }

            const scannedStep = evaluateGroupFeedAgeStep({
              ageDays,
              maxAgeDays,
              isPreviouslyScanned: true,
              consecutiveOldPosts,
              consecutiveScannedPosts,
            })
            consecutiveOldPosts = scannedStep.nextConsecutiveOldPosts
            consecutiveScannedPosts = scannedStep.nextConsecutiveScannedPosts
            this.log(`⏩ [Đã quét từ trước]: "${post.authorName}" (${consecutiveScannedPosts}/${MAX_CONSECUTIVE_SCANNED_POSTS_STOP} bài liên tiếp)`)
            if (scannedStep.stopGroup) {
              this.log(`⏱ Gặp ${MAX_CONSECUTIVE_SCANNED_POSTS_STOP} bài liên tiếp đã quét từ trước -> Dừng nhóm để chuyển nhóm mới!`)
              return true
            }
            continue
          }

          // 2. Lọc thời gian đăng bài (bỏ qua ngay bài cũ quá maxAgeDays; gặp 3 bài liên tiếp cũ quá maxAgeDays -> dừng nhóm luôn!)
          const ageStep = evaluateGroupFeedAgeStep({
            ageDays,
            maxAgeDays,
            isPreviouslyScanned: false,
            consecutiveOldPosts,
            consecutiveScannedPosts,
          })
          consecutiveOldPosts = ageStep.nextConsecutiveOldPosts
          consecutiveScannedPosts = ageStep.nextConsecutiveScannedPosts

          if (ageStep.skipPost) {
            skippedOldOrSpamPostIds.add(id)
            this.log(
              `⏳ [Bỏ qua bài cũ > ${maxAgeDays} ngày] "${post.authorName}" (${post.postTimeText || `${ageDays} ngày trước`} · ${ageDays} ngày) [${consecutiveOldPosts}/${MAX_CONSECUTIVE_OLD_POSTS_STOP} bài cũ liên tiếp]`,
            )
            if (ageStep.stopGroup) {
              this.log(
                `⏭️ Gặp ${MAX_CONSECUTIVE_OLD_POSTS_STOP} bài liên tiếp cũ hơn ${maxAgeDays} ngày -> Bỏ qua phần còn lại của nhóm & chuyển nhóm mới ngay!`,
              )
              return true
            }
            continue
          }

          if (postId) {
            scannedPostIds.add(postId)
            newlyScannedIds.push(postId)
          }

          const evalResult = evaluatePostMatch(post.content, config, post.authorName, groupName)

          // NẾU BÀI VIẾT KHỚP (VÀ KHÔNG PHẢI BÀI NHÀ MÌNH ĐĂNG):
          // Lưu bài viết của chính ứng viên (KHÔNG bấm xem bình luận vì dưới bài ứng viên chủ yếu là HR đối thủ vào mời việc!)
          if (evalResult.matched && !isOwnPost) {
            matchedPostIds.add(id)
            const finalContent = post.content.slice(0, 2000)
            const allKeywords = [...evalResult.matchedKeywords]

            const lead: ScrapedLead = {
              id,
              groupName,
              authorName: post.authorName,
              authorUrl: post.authorUrl || undefined,
              content: finalContent,
              postUrl: post.postUrl,
              postTimeText: post.postTimeText,
              matchedKeywords: Array.from(new Set(allKeywords)),
              timestamp: Date.now(),
              status: 'new',
            }

            if (this.store.addLead(lead)) {
              existingLeads.unshift(lead)
              newLeads.push(lead)
              this.pushEvent('scanner:new_lead', lead)
              this.log(`🎯 Khách mới: ${lead.authorName} (${evalResult.matchedKeywords.join(', ')})`)
            }
          } else {
            // NẾU BÀI VIẾT LÀ BÀI NHÀ MÌNH ĐĂNG HOẶC BÀI TUYỂN DỤNG CỦA HR VÀ CÓ BÌNH LUẬN (<= 2 ngày):
            // KHÔNG bấm "Xem thêm" — chỉ bấm xem bình luận để tìm ứng viên xin việc bên dưới!
            const postCandidateComments = await harvestCandidateCommentsForHrPost(
              post,
              cleanUrl,
              evalResult,
              false,
              ageDays,
              isOwnPost,
            )
            if (postCandidateComments.length > 0) {
              const logPrefix = isOwnPost ? '🏠 [Bài nhà mình]' : '🛡️ [Bỏ qua bài HR]'
              this.log(`${logPrefix} "${post.authorName}": giữ lại ${postCandidateComments.length} ứng viên cmt xin việc bên dưới.`)
              for (const cmt of postCandidateComments) {
                const cmtLeadId = `fb_cmt_${createHash('sha1').update(`${cleanUrl}_${cmt.authorName}_${cmt.content}`).digest('hex').slice(0, 16)}`
                const cmtLead: ScrapedLead = {
                  id: cmtLeadId,
                  groupName,
                  authorName: `💬 ${cmt.authorName}`,
                  authorUrl: cmt.authorUrl || undefined,
                  content: buildCommentLeadContent({
                    commentText: cmt.content,
                    postUrl: post.postUrl,
                    postContent: post.content,
                    isOwnPost,
                  }),
                  postUrl: post.postUrl,
                  postTimeText: post.postTimeText,
                  matchedKeywords: [
                    isOwnPost ? 'Ứng viên bình luận bài nhà mình' : 'Ứng viên bình luận xin việc',
                    ...cmt.matchedKeywords,
                  ],
                  timestamp: Date.now(),
                  status: 'new',
                }
                if (this.store.addLead(cmtLead)) {
                  existingLeads.unshift(cmtLead)
                  newLeads.push(cmtLead)
                  this.pushEvent('scanner:new_lead', cmtLead)
                  const tag = isOwnPost ? 'Bắt ứng viên từ cmt bài nhà mình' : 'Bắt ứng viên từ cmt bài HR'
                  this.log(`🎯 [${tag}]: "${cmt.authorName}" - "${cmt.content.slice(0, 50)}"`)
                }
              }
            } else if (isOwnPost) {
              this.log(`🏠 [Bài nhà mình] "${post.authorName}" (${post.commentCount ?? 0} cmt${post.postTimeText ? ` · ${post.postTimeText}` : ''}): chưa có bình luận ứng viên mới.`)
            } else if (isSellerOrSpamRejectReason(evalResult.rejectReason)) {
              skippedOldOrSpamPostIds.add(id)
              this.log(`🛡️ [Né bài bán hàng/quảng cáo] "${post.authorName}": ${evalResult.rejectReason}`)
            } else if (evalResult.rejectReason) {
              const cmtDiag = `${post.commentCount ?? 0} cmt${post.hasCommentTrigger ? '/có nút' : ''}${post.postTimeText ? ` · ${post.postTimeText}` : ''}`
              this.log(`🛡️ [Né bài] "${post.authorName}" (${cmtDiag}): ${evalResult.rejectReason}`)
              if (
                diagnosticLoggedCount < MAX_DIAGNOSTIC_LOGS_PER_GROUP &&
                (post.commentCount ?? 0) === 0 &&
                !post.hasCommentTrigger &&
                post.debugControlHints
              ) {
                diagnosticLoggedCount++
                this.log(`🔍 [Debug nút bài] "${post.authorName}": ${post.debugControlHints}`)
              }
            }
          }
        }
      }

      // Không tự động lấy comment từ bài chưa kịp phân tích postCard (tránh hốt nhầm HR bình luận dưới bài tìm việc của ứng viên)
      return false
    }

    try {
      // Đọc lứa bài đầu tiên trên màn hình — nếu cả đầu nhóm đã toàn bài cũ quá maxAgeDays -> bỏ qua nhóm ngay!
      const stopImmediately = await collect()

      let stalledRounds = 0
      const MAX_ROUNDS = 140

      for (let round = 0; !stopImmediately && round < MAX_ROUNDS && collected.size < TARGET_POSTS_PER_GROUP; round++) {
        if (!this.isRunning() || page.isClosed()) break

        // 0. Nếu người dùng vừa chạm/lăn chuột/thao tác vào màn hình -> Tạm dừng 30s để người dùng xem
        await this.checkUserPause(page)
        if (!this.isRunning() || page.isClosed()) break

        const sizeBefore = collected.size
        // Cuộn êm từng bài một (~48%-64% chiều cao màn hình) để không bao giờ nhảy vọt qua 2 bài cùng lúc
        const vpHeight = page.viewportSize()?.height ?? 768
        const scrollAmount = computeGroupFeedScrollDelta(vpHeight)
        await this.humanWheelScroll(page, scrollAmount)

        // Nhịp nghỉ tự nhiên giữa các lần lướt (thỉnh thoảng dừng lâu hơn như đang liếc đọc bài)
        const pauseMs = Math.random() < 0.16
          ? randomBetween(1800, 2900)
          : randomBetween(950, 1700)
        await sleep(pauseMs)

        await this.checkUserPause(page)

        const reachedOld = await collect()
        if (reachedOld) {
          break
        }

        stalledRounds = collected.size > sizeBefore ? 0 : stalledRounds + 1

        // Nếu Facebook tải chậm làm nghẽn lượt bóc bài: cuộn nhích thêm vừa phải (tránh nhảy vọt nhiều bài)
        if (stalledRounds >= 3 && stalledRounds < 6) {
          await this.checkUserPause(page)
          await this.humanWheelScroll(page, randomBetween(680, 920))
          await sleep(randomBetween(1100, 1800))
        }

        // Ngưỡng dừng cuộn: Nếu nhóm mới bóc được ít bài (< 25 bài), kiên nhẫn thử đến 10 lần cuộn
        const maxStalledLimit = collected.size < 25 ? 10 : 6
        if (stalledRounds >= maxStalledLimit) {
          this.log(`[Debug] Đã cuộn hết bảng tin nhóm hoặc không có thêm bài mới sau ${maxStalledLimit} lần cuộn, hoàn thành nhóm.`)
          break
        }
      }
    } finally {
      if (newlyScannedIds.length > 0) {
        this.store.addScannedPostIds(newlyScannedIds)
      }
    }

    this.log(`📄 ${groupName || groupUrl}: đọc ${collected.size} bài, ${newLeads.length} khách tiềm năng phù hợp`)
    return { postsRead: collected.size, newLeads }
  }

  /**
   * Quét nhanh một nhóm trực tiếp từ tab Playwright đang mở của Worker (chế độ Luân phiên Đăng bài 🔄 Săn khách)
   * Không mở lại browser mới, tận dụng luôn tab hiện tại.
   */
  async scanQuicklyWithPage(page: Page, maxGroups: number = 2): Promise<number> {
    const config = this.store.getScannerConfig()
    if (!config.isRunning || config.groups.length === 0 || config.keywords.length === 0) {
      return 0
    }

    // For keyword mode, use URLs discovered in the full cycle cache as well as explicitly listed URLs.
    const groups = config.groupSourceMode === 'joined'
      ? config.groups.filter(g => g.includes('facebook.com/groups/'))
      : Array.from(new Set([
        ...config.groups.filter(g => g.includes('facebook.com/groups/')),
        ...config.groups.flatMap((input) => this.keywordGroupCache.get(input.trim().toLowerCase())?.urls ?? []),
      ]))
    if (groups.length === 0) return 0

    // Giữ chỉ số trước mọi await để 3 nick quét cùng lúc không lấy trùng nhóm
    const selectedGroups: string[] = []
    const totalGroups = groups.length
    const numToPick = Math.min(maxGroups, totalGroups)
    for (let i = 0; i < numToPick; i++) {
      const idx = (this.quickScanGroupIndex + i) % totalGroups
      selectedGroups.push(groups[idx])
    }
    this.quickScanGroupIndex = (this.quickScanGroupIndex + numToPick) % totalGroups

    await this.ensurePersonalProfile(page)

    let foundLeadsCount = 0

    for (const groupUrl of selectedGroups) {
      if (page.isClosed()) break
      try {
        this.log(`🔍 [Luân phiên] Quét săn khách nhóm ${selectedGroups.indexOf(groupUrl) + 1}/${selectedGroups.length}: ${groupUrl}`)
        const result = await this.scanGroup(page, groupUrl, config)
        foundLeadsCount += result.newLeads.length
      } catch (err) {
        this.log(`⚠️ [Luân phiên] Lỗi quét nhanh nhóm ${groupUrl}: ${(err as Error).message}`)
      }
      await sleep(randomBetween(3000, 5000))
    }

    return foundLeadsCount
  }

  /**
   * Đánh dấu thời điểm bot chuẩn bị thao tác để bộ phát hiện không nhầm lẫn với tương tác của người dùng
   */
  private async markBotActing(page: Page): Promise<void> {
    if (page.isClosed()) return
    await page.evaluate(() => {
      (window as any).__agy_bot_acting = Date.now()
    }).catch(() => { })
  }

  /**
   * Kiểm tra xem người dùng có vừa tương tác (chạm, click, lăn chuột, phím) vào màn hình không.
   * Nếu có, tự động tạm dừng 30 giây để người dùng thoải mái xem bài viết.
   */
  private async checkUserPause(page: Page): Promise<void> {
    if (page.isClosed()) return

    const getRemaining = async () => {
      return page.evaluate(() => {
        const until = (window as any).__agy_user_paused_until || 0
        return Math.max(0, until - Date.now())
      }).catch(() => 0)
    }

    let remaining = await getRemaining()
    if (remaining <= 0) return

    this.log(`⏸ Phát hiện bạn đang thao tác trên màn hình -> Tạm dừng quét 30s để bạn xem bài viết...`)

    // KHI TẠM DỪNG:
    // 1. Dừng ngay lập tức mọi hiệu ứng cuộn dở dang
    // 2. Khôi phục hoàn toàn CSS mặc định cho body và html để người dùng vuốt lên/xuống tự do
    await page.evaluate(() => {
      try {
        window.scrollTo({ top: window.scrollY, behavior: 'instant' as any })
        if (document.body) {
          document.body.style.overflow = ''
          document.body.style.pointerEvents = 'auto'
        }
        if (document.documentElement) {
          document.documentElement.style.overflow = ''
          document.documentElement.style.pointerEvents = 'auto'
        }
      } catch { }
    }).catch(() => { })

    while (remaining > 0 && this.isRunning() && !page.isClosed()) {
      await sleep(500)
      remaining = await getRemaining()
    }

    if (this.isRunning() && !page.isClosed()) {
      this.log(`▶️ Hết 30s tạm dừng, tiếp tục tự động quét...`)
    }
  }

  /**
   * Cài đặt bộ lắng nghe phát hiện tương tác thực của người dùng (chuột, bàn phím, con lăn, cảm ứng)
   */
  private async setupUserInteractionDetector(page: Page): Promise<void> {
    try {
      if (page.isClosed()) return

      const scriptContent = () => {
        if ((window as any).__agy_detector_installed) return
        (window as any).__agy_detector_installed = true

        let badgeTimer: any = null
        const updateBadge = (secondsLeft: number) => {
          let badge = document.getElementById('__agy_pause_badge')
          if (secondsLeft <= 0) {
            if (badge) badge.remove()
            if (badgeTimer) clearInterval(badgeTimer)
            badgeTimer = null
            return
          }
          if (!badge) {
            badge = document.createElement('div')
            badge.id = '__agy_pause_badge'
            badge.style.cssText = `
              position: fixed;
              top: 16px;
              right: 20px;
              z-index: 2147483647;
              background: rgba(15, 23, 42, 0.92);
              color: #ffffff;
              padding: 10px 18px;
              border-radius: 9999px;
              font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              font-size: 13px;
              font-weight: 600;
              box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.4);
              border: 1px solid rgba(255, 255, 255, 0.15);
              display: flex;
              align-items: center;
              gap: 8px;
              pointer-events: none;
              user-select: none;
            `
            document.body?.appendChild(badge)
          }
          badge.innerHTML = `<span style="display:inline-block;width:8px;height:8px;background:#f59e0b;border-radius:50%;"></span> Tạm dừng quét do bạn thao tác (${secondsLeft}s)`
        }

        const onUserAction = (e: any) => {
          // 1. Chỉ chấp nhận sự kiện vật lý thật từ người dùng (loại bỏ event giả lập từ script)
          if (e && e.isTrusted === false) return

          // 2. Bỏ qua các phím hệ thống bot có thể bấm (Escape, PageDown, PageUp)
          if (e && e.type === 'keydown' && ['Escape', 'PageDown', 'PageUp'].includes(e.key)) return

          // 2.5. Bỏ qua cú click chuột thật do chính bot thực hiện (Xem thêm, bộ lọc bình luận, đóng popup)
          if (e && e.type === 'mousedown') {
            const botClickUntil = (window as any).__agy_bot_click_until || 0
            if ((window as any).__agy_bot_clicking || Date.now() < botClickUntil) {
              return
            }
          }

          // 3. Xử lý sự kiện WHEEL (cuộn chuột):
          if (e && e.type === 'wheel') {
            // NẾU NGƯỜI DÙNG CUỘN NGƯỢC LÊN TRÊN (deltaY < 0):
            // Bot tuyệt đối không bao giờ cuộn lên trên. Chắc chắn 100% là người dùng!
            if (e.deltaY < 0) {
              // Hợp lệ: Người dùng chủ động vuốt ngược lên!
            } else {
              // Nếu cuộn xuống (deltaY > 0): Kiểm tra xem có phải là trớn quán tính từ lệnh cuộn của bot không
              const botScrollUntil = (window as any).__agy_bot_scroll_until || 0
              if ((window as any).__agy_bot_scrolling || Date.now() < botScrollUntil) {
                // Đây là trớn cuộn quán tính của bot -> BỎ QUA HOÀN TOÀN!
                return
              }
            }
          }

          // Xác nhận: Đúng là người dùng thao tác vào màn hình trình duyệt!
          (window as any).__agy_user_paused_until = Date.now() + 30000
          updateBadge(30)
          if (badgeTimer) clearInterval(badgeTimer)
          badgeTimer = setInterval(() => {
            const until = (window as any).__agy_user_paused_until || 0
            const left = Math.ceil((until - Date.now()) / 1000)
            updateBadge(left)
          }, 1000)
        }

          ;['mousedown', 'keydown', 'wheel', 'touchstart'].forEach((evt) => {
            window.addEventListener(evt, onUserAction, { capture: true, passive: true })
          })
      }

      await page.addInitScript(scriptContent).catch(() => { })
      await page.evaluate(scriptContent).catch(() => { })
    } catch (err) {
      console.warn('[Scanner] Failed to setup user interaction detector:', (err as Error).message)
    }
  }

  /** Gửi tin nhắn danh sách bài viết mới vào Nhóm chat Messenger hoặc Inbox cá nhân */
  private async sendDigest(page: Page, recipientUrl: string, leads: ScrapedLead[], fromGroupName?: string): Promise<boolean> {
    // CHỈ GỬI CÁC BÀI VIẾT CÓ LINK CHUẨN XÁC VÀO BÀI VIẾT TRONG NHÓM
    // TUYỆT ĐỐI KHÔNG GỬI MỖI LINK NHÓM!
    const validLeads = leads.filter(l => isExactPostUrl(l.postUrl))
    if (validLeads.length === 0) {
      this.log(`ℹ️ Không có bài viết nào có link bài viết chính xác để gửi vào nhóm chat Messenger`)
      return false
    }

    this.log(`💬 Đang mở cuộc trò chuyện Messenger để gửi ${validLeads.length} bài viết mới...`)

    const shown = validLeads.slice(0, MAX_LEADS_PER_DIGEST)
    const title = fromGroupName ? `🎯 [${fromGroupName}] Có ${validLeads.length} bài viết mới:` : `🎯 Có ${validLeads.length} bài viết mới từ FollowFree:`
    const lines: string[] = [title]
    shown.forEach((lead, index) => {
      const snippet = lead.content.replace(/\s+/g, ' ').slice(0, 140)
      lines.push('', `${index + 1}. ${lead.authorName} (${lead.matchedKeywords.join(', ')})`, `"${snippet}"`, lead.postUrl)
    })
    if (validLeads.length > shown.length) lines.push('', `... và ${validLeads.length - shown.length} khách khác trong app`)

    // Mở trực tiếp URL cuộc trò chuyện Messenger
    await page.goto(recipientUrl, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await sleep(randomBetween(2500, 4000))

    // Tự động đóng modal, popup nếu có trên Messenger (E2EE notice, Not Now, etc.)
    await page.keyboard.press('Escape').catch(() => { })
    await sleep(500)
    await page.keyboard.press('Escape').catch(() => { })

    // Đóng các popup thông báo hoặc cookie nếu có
    const dismissButtons = page.locator('button:has-text("Đã hiểu"), button:has-text("Để sau"), button:has-text("Lúc khác"), button:has-text("Không phải bây giờ"), [aria-label="Đóng" i]')
    if ((await dismissButtons.count().catch(() => 0)) > 0) {
      await this.safeHumanClick(dismissButtons.first())
    }

    // Tìm ô nhập tin nhắn Messenger (loại trừ ô tìm kiếm hội thoại)
    const textboxCandidates = [
      'div[role="textbox"][contenteditable="true"][aria-label*="tin nhắn" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="message" i]',
      'div[data-lexical-editor="true"][role="textbox"]',
      'div[role="textbox"][contenteditable="true"]:not([aria-label*="tìm kiếm" i]):not([placeholder*="tìm kiếm" i]):not([aria-label*="search" i])',
      'div[aria-label*="Tin nhắn" i][contenteditable="true"]',
      'div[aria-label*="Message" i][contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
    ]

    let textbox: Locator | null = null
    for (const sel of textboxCandidates) {
      const loc = page.locator(sel).last()
      if (await loc.isVisible().catch(() => false)) {
        textbox = loc
        break
      }
    }

    if (!textbox) {
      textbox = page.locator('div[role="textbox"][contenteditable="true"]').last()
      await textbox.waitFor({ state: 'visible', timeout: 25000 })
    }

    await sleep(randomBetween(900, 1800))
    if (textbox) await this.safeHumanClick(textbox)
    await sleep(randomBetween(380, 720))

    for (let i = 0; i < lines.length; i++) {
      if (i > 0) await page.keyboard.press('Shift+Enter')
      if (lines[i]) await page.keyboard.insertText(lines[i])
      await sleep(randomBetween(55, 130))
    }
    await sleep(randomBetween(950, 1750))
    await page.keyboard.press('Enter')
    await sleep(randomBetween(1200, 1900))

    // Fallback: Nếu phím Enter chưa gửi đi, thử bấm nút Gửi (Send icon)
    const sendBtn = page.locator('div[aria-label="Nhấn Enter để gửi" i], div[aria-label*="Gửi" i][role="button"], div[aria-label*="Send" i][role="button"]').last()
    if (await sendBtn.isVisible().catch(() => false)) {
      await this.safeHumanClick(sendBtn)
      await sleep(randomBetween(1200, 1800))
    }

    await sleep(randomBetween(2000, 3000))
    this.log(`✅ Đã gửi thành công ${validLeads.length} link bài viết vào nhóm chat Messenger!`)
    return true
  }

  private buildLeadId(post: RawPost): string {
    const postId = extractFacebookPostId(post.postUrl)
    if (postId) return `fb_${postId}`
    const stableSnippet = (post.content || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase().slice(0, 80)
    const stableAuthor = (post.authorName || 'unknown').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase().slice(0, 30)
    return `fb_${createHash('sha1').update(`${stableAuthor}_${stableSnippet}`).digest('hex').slice(0, 16)}`
  }

  /**
   * Executes a real trusted mouse click while temporarily flagging bot activity so
   * setupUserInteractionDetector does not misclassify the scanner's own click as user input.
   */
  private async safeHumanClickPoint(page: Page, x: number, y: number): Promise<void> {
    if (page.isClosed()) return
    await page.evaluate(() => {
      const w = window as any
      w.__agy_bot_clicking = true
      w.__agy_bot_click_until = Date.now() + 1800
      w.__agy_bot_acting = Date.now()
    }).catch(() => { })
    try {
      await humanClickPoint(page, x, y)
    } finally {
      await page.evaluate(() => {
        const w = window as any
        w.__agy_bot_clicking = false
        w.__agy_bot_click_until = Date.now() + 350
        w.__agy_bot_acting = Date.now()
      }).catch(() => { })
    }
  }

  private async safeHumanClick(locator: Locator): Promise<boolean> {
    const page = locator.page()
    if (page.isClosed()) return false
    await page.evaluate(() => {
      const w = window as any
      w.__agy_bot_clicking = true
      w.__agy_bot_click_until = Date.now() + 2500
      w.__agy_bot_acting = Date.now()
    }).catch(() => { })
    try {
      return await humanClick(locator)
    } finally {
      await page.evaluate(() => {
        const w = window as any
        w.__agy_bot_clicking = false
        w.__agy_bot_click_until = Date.now() + 350
        w.__agy_bot_acting = Date.now()
      }).catch(() => { })
    }
  }

  /**
   * Scrolls the page using segmented, variable-speed mouse wheel bursts inside the
   * feed area rather than instantaneous JS window.scrollBy jumps.
   */
  private async humanWheelScroll(page: Page, totalDeltaY: number): Promise<void> {
    if (page.isClosed()) return
    const vp = page.viewportSize() ?? { width: 1366, height: 768 }
    const targetX = randomBetween(Math.round(vp.width * 0.34), Math.round(vp.width * 0.66))
    const targetY = randomBetween(Math.round(vp.height * 0.28), Math.round(vp.height * 0.68))

    await page.evaluate(() => {
      const w = window as any
      w.__agy_bot_scrolling = true
      w.__agy_bot_scroll_until = Date.now() + 4000
      w.__agy_bot_acting = Date.now()
    }).catch(() => { })

    try {
      await humanMoveTo(page, targetX, targetY)
      const bursts = totalDeltaY < 600 ? randomBetween(2, 4) : randomBetween(3, 5)
      let remaining = Math.max(160, totalDeltaY)
      for (let i = 0; i < bursts && remaining > 0; i++) {
        if (page.isClosed()) break
        const isLast = i === bursts - 1
        const ideal = Math.round(remaining / (bursts - i))
        const step = isLast
          ? remaining
          : Math.max(70, Math.min(remaining, Math.round(ideal * (0.72 + Math.random() * 0.56))))
        remaining -= step
        await page.mouse.wheel(0, step).catch(() => { })
        await sleep(randomBetween(55, 135))
      }
    } finally {
      await page.evaluate(() => {
        const w = window as any
        w.__agy_bot_scrolling = false
        w.__agy_bot_scroll_until = Date.now() + 2500
        w.__agy_bot_acting = Date.now()
      }).catch(() => { })
    }
  }

  /**
   * Dismisses blocking modal dialogs with Escape / real close button click.
   * Intentionally does NOT click "Xem thêm / See more" on feed posts so long HR JDs
   * are never expanded pointlessly — comment inspection is handled selectively on HR posts with comments.
   */
  private async prepareFeedViewportNaturally(page: Page): Promise<void> {
    if (page.isClosed()) return
    try {
      // Đóng popup/modal chắn giữa màn hình bằng nút Đóng thật hoặc phím Escape (tránh dialog.remove thô bạo)
      const closePoint = await page.evaluate((): { x: number; y: number } | null => {
        const dialogs = Array.from(document.querySelectorAll('div[role="dialog"], div[aria-modal="true"]')) as HTMLElement[]
        for (const dialog of dialogs) {
          const dRect = dialog.getBoundingClientRect()
          if (dRect.width < 220 || dRect.height < 160) continue
          const closeBtn = dialog.querySelector(
            'div[aria-label="Đóng"], div[aria-label="Close"], [role="button"][aria-label*="Đóng" i], [role="button"][aria-label*="Close" i], [role="button"][aria-label*="Thoát" i]',
          ) as HTMLElement | null
          if (closeBtn) {
            const r = closeBtn.getBoundingClientRect()
            if (r.width > 4 && r.height > 4 && r.top >= 0 && r.bottom <= window.innerHeight) {
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
            }
          }
        }
        return null
      }).catch(() => null)

      if (closePoint) {
        await this.safeHumanClickPoint(page, closePoint.x, closePoint.y)
        await sleep(randomBetween(220, 420))
      } else {
        const hasBlockingModal = await page.evaluate(() => {
          const dialogs = Array.from(document.querySelectorAll('div[aria-modal="true"]')) as HTMLElement[]
          return dialogs.some((d) => {
            const r = d.getBoundingClientRect()
            return r.width > 260 && r.height > 200
          })
        }).catch(() => false)
        if (hasBlockingModal) {
          await page.keyboard.press('Escape').catch(() => { })
          await sleep(randomBetween(180, 350))
        }
      }
    } catch { }
  }

  /**
   * Facebook lazy-populates permalink hrefs on timestamp anchors ("1 phút", "2 giờ", ...)
   * only after pointer hover/focus. Inspects each visible post card that still lacks a real
   * permalink URL and smoothly moves the cursor over its header timestamp anchor (using
   * visible `innerText` rather than obfuscated `textContent`, with header-position fallback).
   */
  private async revealLazyPostLinks(page: Page): Promise<void> {
    if (page.isClosed()) return
    try {
      const hoverPoints = await page.evaluate((): Array<{ x: number; y: number }> => {
        const isCommentArticleEl = (el: Element): boolean => {
          const aria = (el.getAttribute('aria-label') || '').toLowerCase()
          if (/bình\s*luận|binh\s*luan|comment|phản\s*hồi|phan\s*hoi|reply/i.test(aria)) return true
          if (el.closest('ul, ol, form')) return true
          return false
        }
        const postPermalinkRe = /\/(?:posts|permalink)\/[a-zA-Z0-9]+|multi_permalinks=|story_fbid=|[?&]set=(?:gm|pcb)\./i
        const timestampRe =
          /(?:vừa xong|just now|hôm qua|yesterday|\b\d+\s*(?:phút|giờ|ngày|tuần|tháng|thg\.?|năm|mins?|hrs?|days?|weeks?|months?|years?|m|h|d|w|y)\b|\d{1,2}\s+(?:tháng|thg\.?)\s+\d{1,2}|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}|\d{1,2}\/\d{1,2})/i

        const collectCards = (): HTMLElement[] => {
          const picked: HTMLElement[] = []
          const feed = document.querySelector('div[role="feed"]') as HTMLElement | null
          if (feed) {
            const unwrap = (container: HTMLElement, depth: number): void => {
              const kids = Array.from(container.children) as HTMLElement[]
              for (const child of kids) {
                const r = child.getBoundingClientRect()
                if (r.height < 90) continue
                const profileCount = child.querySelectorAll('[data-ad-rendering-role="profile_name"]').length
                if (profileCount >= 2 && depth < 2) {
                  unwrap(child, depth + 1)
                  continue
                }
                const hasPostMarker = Boolean(
                  child.querySelector(
                    '[data-ad-rendering-role="story_message"], [data-ad-rendering-role="profile_name"], [data-ad-preview="message"], [data-ad-comet-preview="message"], a[href*="/posts/"], a[href*="/permalink/"], a[href*="/user/"], a[href*="profile.php"], [aria-label*="Bình luận" i], [aria-label*="Comment" i], [aria-label*="Thích" i], [aria-label*="Like" i], [aria-label*="Chia sẻ" i], [aria-label*="Share" i]',
                  ),
                )
                if (hasPostMarker) picked.push(child)
              }
            }
            unwrap(feed, 0)
          }
          const rawLegacy = Array.from(document.querySelectorAll('div[role="article"], div[aria-posinset]')) as HTMLElement[]
          for (const card of rawLegacy) {
            if (isCommentArticleEl(card)) continue
            if (card.parentElement?.closest('div[role="article"]')) continue
            if (card.getAttribute('role') !== 'article') {
              const innerArticles = Array.from(card.querySelectorAll('div[role="article"]'))
              if (innerArticles.some((a) => !isCommentArticleEl(a))) continue
            }
            if (!picked.some((existing) => existing === card || existing.contains(card) || card.contains(existing))) {
              picked.push(card)
            }
          }
          return picked
        }

        const cards = collectCards()
        const pts: Array<{ x: number; y: number }> = []

        for (const card of cards) {
          if (pts.length >= 8) break
          const cardRect = card.getBoundingClientRect()
          if (cardRect.bottom < 15 || cardRect.top > window.innerHeight - 15) continue

          const anchors = Array.from(card.querySelectorAll('a')) as HTMLAnchorElement[]
          if (anchors.some((a) => postPermalinkRe.test(a.href || a.getAttribute('href') || ''))) {
            continue
          }

          let chosen: HTMLAnchorElement | null = null
          let headerFallback: HTMLAnchorElement | null = null

          for (const a of anchors) {
            if (a.closest('ul, ol, form')) continue
            const nestedArticle = a.closest('div[role="article"]')
            if (nestedArticle && nestedArticle !== card && isCommentArticleEl(nestedArticle)) continue
            const r = a.getBoundingClientRect()
            if (r.width < 8 || r.height < 8 || r.height > 44) continue
            if (r.top < 15 || r.bottom > window.innerHeight - 15) continue

            const visibleText = ((a.innerText || '') + ' ' + (a.getAttribute('aria-label') || '') + ' ' + (a.getAttribute('title') || '')).trim()
            if (timestampRe.test(visibleText)) {
              chosen = a
              break
            }

            // Fallback: Facebook 2026 may obfuscate timestamp text with hidden spans;
            // pick the compact non-profile anchor in the top 150px header of the post card.
            if (!headerFallback && r.top - cardRect.top <= 150 && r.width <= 200) {
              const rawHref = a.getAttribute('href') || a.href || ''
              const isProfileLink = /\/user\/|profile\.php/i.test(rawHref) || Boolean(a.closest('h2, h3, h4, strong'))
              const isAvatarOrMedia = Boolean(a.querySelector('svg, img, image'))
              if (!isProfileLink && !isAvatarOrMedia) {
                headerFallback = a
              }
            }
          }

          const target = chosen || headerFallback
          if (target) {
            const r = target.getBoundingClientRect()
            pts.push({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
          }
        }
        return pts
      }).catch(() => [] as Array<{ x: number; y: number }>)

      for (const pt of hoverPoints) {
        if (page.isClosed()) break
        await humanMoveTo(page, pt.x, pt.y)
        await sleep(randomBetween(130, 240))
      }
    } catch { }
  }

  private async extractPosts(page: Page): Promise<RawPost[]> {
    return page.evaluate((): RawPost[] => {
      const results: RawPost[] = []

      // Lấy group slug từ URL trang hiện tại để tái tạo link chính xác
      const currentUrl = window.location.href
      const gMatch = currentUrl.match(/groups\/([^/?#]+)/i)
      const currentGroupSlug = gMatch ? gMatch[1] : ''
      const groupSlugLower = currentGroupSlug.toLowerCase()

      const isCommentArticleEl = (el: Element): boolean => {
        const aria = (el.getAttribute('aria-label') || '').toLowerCase()
        if (/bình\s*luận|binh\s*luan|comment|phản\s*hồi|phan\s*hoi|reply/i.test(aria)) return true
        if (el.closest('ul, ol, form')) return true
        return false
      }

      const isInsideCommentNode = (el: Element, card: Element): boolean => {
        if (el.closest('form')) return true
        const art = el.closest('div[role="article"]')
        if (art && art !== card) {
          if (isCommentArticleEl(art)) return true
          if (card.getAttribute('role') === 'article') return true
        }
        return false
      }

      const extractPostUrlFromFiber = (card: HTMLElement, seedNodes: Array<Element | null>): string => {
        const validPostIdRe = /^(?:\d{10,22}|pfbid[a-zA-Z0-9]{10,})$/i
        const scanPayload = (root: unknown): string | null => {
          if (!root || typeof root !== 'object') return null
          const visited = new Set<unknown>()
          const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
          let fallbackId: string | null = null
          let count = 0
          while (queue.length > 0 && count < 140) {
            const cur = queue.shift()!
            const v = cur.value
            if (!v || typeof v !== 'object' || visited.has(v)) continue
            visited.add(v)
            count++
            if (Array.isArray(v)) {
              if (cur.depth < 6) {
                for (let i = 0; i < Math.min(v.length, 10); i++) {
                  if (v[i] && typeof v[i] === 'object') queue.push({ value: v[i], depth: cur.depth + 1 })
                }
              }
              continue
            }
            const rec = v as Record<string, unknown>
            const tn = typeof rec.__typename === 'string' ? rec.__typename.toLowerCase() : ''
            if (tn === 'comment') continue
            for (const urlKey of ['wwwURL', 'permalink_url', 'url', 'permalink']) {
              const rawUrl = rec[urlKey]
              if (typeof rawUrl !== 'string' || rawUrl.length < 15) continue
              const gm = rawUrl.match(/(https?:\/\/[^/?#]+\/groups\/[^/?#]+\/(?:posts|permalink)\/[a-zA-Z0-9]+)/i)
              if (gm) return gm[1].replace(/^http:\/\//i, 'https://')
              const mm = rawUrl.match(/multi_permalinks=([a-zA-Z0-9]+)/i)
              if (mm && currentGroupSlug) return `https://www.facebook.com/groups/${currentGroupSlug}/posts/${mm[1]}`
            }
            if (!fallbackId) {
              for (const idKey of ['post_id', 'top_level_post_id', 'mf_story_key']) {
                const rawId = rec[idKey]
                if (typeof rawId !== 'string' && typeof rawId !== 'number') continue
                const cid = String(rawId).trim()
                if (!validPostIdRe.test(cid)) continue
                if (groupSlugLower && cid.toLowerCase() === groupSlugLower) continue
                fallbackId = cid
                break
              }
            }
            if (cur.depth < 6) {
              const keys = Object.keys(rec)
              for (let i = 0; i < Math.min(keys.length, 28); i++) {
                const k = keys[i]
                if (k === 'children' || k === 'owner' || k === 'comments' || k === 'comment' || k === 'parent_feedback') continue
                const ch = rec[k]
                if (ch && typeof ch === 'object') queue.push({ value: ch, depth: cur.depth + 1 })
              }
            }
          }
          if (fallbackId && currentGroupSlug) {
            return `https://www.facebook.com/groups/${currentGroupSlug}/posts/${fallbackId}`
          }
          return null
        }

        const nodes = [card, ...seedNodes].filter((n): n is Element => Boolean(n))
        for (const node of nodes) {
          try {
            const ownKeys = Object.keys(node as unknown as Record<string, unknown>)
            const propsKey = ownKeys.find((k) => k.startsWith('__reactProps$'))
            if (propsKey) {
              const found = scanPayload((node as unknown as Record<string, unknown>)[propsKey])
              if (found) return found
            }
            const fiberKey = ownKeys.find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'))
            if (fiberKey) {
              let fiber = (node as unknown as Record<string, any>)[fiberKey]
              for (let step = 0; step < 16 && fiber; step++) {
                const found = scanPayload(fiber.memoizedProps)
                if (found) return found
                fiber = fiber.return
              }
            }
          } catch { }
        }
        return ''
      }

      // Bộ tìm postCard 3 tầng: hỗ trợ đồng thời Facebook Desktop 2026 (div[role="feed"] > div không có role="article"),
      // Facebook Comet 2024-2025 (div[aria-posinset] / div[role="article"]), và fallback theo story_message/profile_name
      const postCards: HTMLElement[] = []
      const isComposerCard = (el: HTMLElement): boolean => {
        const txt = (el.innerText || '').slice(0, 140).toLowerCase()
        return /(?:bạn viết gì đi|write something|tạo bài viết công khai|create a public post)/i.test(txt) &&
          !el.querySelector('[data-ad-rendering-role="story_message"], [data-ad-preview="message"], [data-ad-comet-preview="message"]')
      }

      const feed = document.querySelector('div[role="feed"]') as HTMLElement | null
      if (feed) {
        const unwrapFeedContainer = (container: HTMLElement, depth: number): void => {
          const kids = Array.from(container.children) as HTMLElement[]
          for (const child of kids) {
            const r = child.getBoundingClientRect()
            if (r.height < 90) continue
            if (isComposerCard(child)) continue
            const profileNodes = Array.from(child.querySelectorAll('[data-ad-rendering-role="profile_name"]')).filter(
              (n) => !isCommentArticleEl(n),
            )
            if (profileNodes.length >= 2 && depth < 2) {
              unwrapFeedContainer(child, depth + 1)
              continue
            }
            const hasPostMarker = Boolean(
              child.querySelector(
                '[data-ad-rendering-role="story_message"], [data-ad-rendering-role="profile_name"], [data-ad-preview="message"], [data-ad-comet-preview="message"], a[href*="/posts/"], a[href*="/permalink/"], a[href*="/user/"], a[href*="profile.php"], [aria-label*="Bình luận" i], [aria-label*="Comment" i], [aria-label*="Thích" i], [aria-label*="Like" i], [aria-label*="Chia sẻ" i], [aria-label*="Share" i]',
              ),
            )
            if (hasPostMarker) {
              postCards.push(child)
            }
          }
        }
        unwrapFeedContainer(feed, 0)
      }

      const rawLegacyCards = Array.from(document.querySelectorAll('div[role="article"], div[aria-posinset]')) as HTMLElement[]
      for (const card of rawLegacyCards) {
        if (isCommentArticleEl(card)) continue
        if (card.parentElement?.closest('div[role="article"]')) continue
        if (card.getAttribute('role') !== 'article') {
          const innerArticles = Array.from(card.querySelectorAll('div[role="article"]'))
          if (innerArticles.some((a) => !isCommentArticleEl(a))) continue
        }
        if (postCards.some((existing) => existing === card || existing.contains(card) || card.contains(existing))) {
          continue
        }
        postCards.push(card)
      }

      if (postCards.length === 0) {
        const markers = Array.from(
          document.querySelectorAll(
            'div[data-ad-rendering-role="story_message"], div[data-ad-preview="message"], div[data-ad-comet-preview="message"], div[data-ad-rendering-role="profile_name"]',
          ),
        ) as HTMLElement[]
        const mainRoot = feed || (document.querySelector('div[role="main"]') as HTMLElement | null) || document.body
        for (const marker of markers) {
          if (isCommentArticleEl(marker)) continue
          let cur: HTMLElement | null = marker
          let best: HTMLElement | null = null
          while (cur && cur !== mainRoot && cur !== document.body) {
            const parent: HTMLElement | null = cur.parentElement
            if (!parent || parent === mainRoot) {
              best = cur
              break
            }
            const pr = parent.getBoundingClientRect()
            if (pr.height > 3600) {
              best = cur
              break
            }
            const parentProfileCount = parent.querySelectorAll('[data-ad-rendering-role="profile_name"]').length
            if (parentProfileCount >= 2) {
              best = cur
              break
            }
            best = cur
            cur = parent
          }
          if (best && !postCards.some((existing) => existing === best || existing.contains(best!) || best!.contains(existing))) {
            postCards.push(best)
          }
        }
      }

      postCards.forEach((postCard) => {

        // 1. Bóc tách nội dung văn bản thực tế của bài viết
        let postText = ''
        const cometMsg = postCard.querySelector('div[data-ad-preview="message"], div[data-ad-comet-preview="message"], div[data-ad-rendering-role="story_message"]') as HTMLElement | null
        if (cometMsg) {
          postText = (cometMsg.innerText || cometMsg.textContent || '').trim()
        }

        if (!postText) {
          const bodyCandidates = Array.from(postCard.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]
          const chunks: string[] = []
          for (const el of bodyCandidates) {
            if (el.closest('ul') || el.closest('ol') || el.closest('form')) continue
            const t = (el.innerText || el.textContent || '').trim()
            if (!t) continue
            if (/^(?:thích|bình luận|chia sẻ|gửi|vừa xong|theo dõi|tham gia|\d+\s*(?:giờ|ngày|phút|tháng|năm|h|d|m|tiếng))/i.test(t)) continue
            if (!chunks.includes(t)) chunks.push(t)
          }
          postText = chunks.join('\n').trim()
        }

        const cleanContent = postText.replace(/(Facebook\s*){3,}/gi, ' ').trim()
        if (cleanContent.length < 2) return

        const allLinks = Array.from(postCard.querySelectorAll('a[href]')) as HTMLAnchorElement[]

        let postUrl = ''
        let authorName = 'Thành viên nhóm'
        let authorUrl = ''

        // --- TRÍCH XUẤT LINK BÀI VIẾT CHÍNH XÁC (TUYỆT ĐỐI KHÔNG LẤY MỖI LINK NHÓM) ---
        // 1. Quét tất cả thẻ a có chứa cấu trúc /groups/<slug>/(posts|permalink)/<id>
        for (const a of allLinks) {
          const m = a.href.match(/(https:\/\/[^/]+\/groups\/[^/]+\/(?:posts|permalink)\/([a-zA-Z0-9]+))/i)
          if (m) {
            postUrl = m[1]
            break
          }
        }

        // 2. Quét href tương đối
        if (!postUrl && currentGroupSlug) {
          for (const a of allLinks) {
            const rawHref = a.getAttribute('href') || ''
            const m = rawHref.match(/(?:\/groups\/[^/]+)?\/(?:posts|permalink)\/([a-zA-Z0-9]+)/i)
            if (m) {
              postUrl = `https://www.facebook.com/groups/${currentGroupSlug}/posts/${m[1]}`
              break
            }
          }
        }

        // 3. Quét link bài viết cá nhân/fanpage đăng trong nhóm dạng /<user>/posts/<id>
        if (!postUrl) {
          for (const a of allLinks) {
            const m = a.href.match(/https:\/\/(?:www|m|web)\.facebook\.com\/([a-zA-Z0-9._-]+)\/posts\/([a-zA-Z0-9]+)/i)
            if (m && !['groups', 'watch', 'stories', 'reel', 'photo', 'events'].includes(m[1].toLowerCase())) {
              postUrl = currentGroupSlug
                ? `https://www.facebook.com/groups/${currentGroupSlug}/posts/${m[2]}`
                : `https://www.facebook.com/${m[1]}/posts/${m[2]}`
              break
            }
          }
        }

        // 4. Link multi_permalinks=...
        if (!postUrl && currentGroupSlug) {
          for (const a of allLinks) {
            const m = a.href.match(/multi_permalinks=([a-zA-Z0-9]+)/i)
            if (m) {
              postUrl = `https://www.facebook.com/groups/${currentGroupSlug}/posts/${m[1]}`
              break
            }
          }
        }

        // 4. Link ảnh đính kèm bài viết nhóm (có dạng set=gm.<post_id> hoặc set=pcb.<post_id>)
        if (!postUrl && currentGroupSlug) {
          for (const a of allLinks) {
            const m = a.href.match(/[?&]set=(?:gm|pcb)\.([a-zA-Z0-9]+)/i)
            if (m) {
              postUrl = `https://www.facebook.com/groups/${currentGroupSlug}/posts/${m[1]}`
              break
            }
          }
        }

        // 5. Link story_fbid hoặc fbid
        if (!postUrl) {
          for (const a of allLinks) {
            const m = a.href.match(/[?&](?:story_fbid|fbid)=([a-zA-Z0-9]+)/i)
            if (m) {
              if (currentGroupSlug) {
                postUrl = `https://www.facebook.com/groups/${currentGroupSlug}/posts/${m[1]}`
              } else {
                postUrl = `https://www.facebook.com/permalink.php?story_fbid=${m[1]}`
              }
              break
            }
          }
        }

        // 6. Input hidden ft_ent_identifier
        if (!postUrl && currentGroupSlug) {
          const hiddenIdInput = postCard.querySelector('input[name="ft_ent_identifier"]') as HTMLInputElement | null
          if (hiddenIdInput?.value && /^\d+$/.test(hiddenIdInput.value)) {
            postUrl = `https://www.facebook.com/groups/${currentGroupSlug}/posts/${hiddenIdInput.value}`
          }
        }

        // 7. Thuộc tính data-ft
        if (!postUrl && currentGroupSlug) {
          const ftElements = Array.from(postCard.querySelectorAll('[data-ft]'))
          if (postCard.hasAttribute('data-ft')) ftElements.unshift(postCard)
          for (const el of ftElements) {
            const val = el.getAttribute('data-ft') || ''
            const idMatch = val.match(/"(?:top_level_post_id|mf_story_key)":"(\d+)"/)
            if (idMatch) {
              postUrl = `https://www.facebook.com/groups/${currentGroupSlug}/posts/${idMatch[1]}`
              break
            }
          }
        }

        // 8. Quét thẻ timestamp (thời gian đăng bài - Facebook luôn đặt link permalink bài viết ở đây)
        if (!postUrl) {
          const timeCandidate = allLinks.find(a =>
            /ngày|giờ|phút|hôm qua|tháng|vừa xong|mins?|hrs?|yesterday|just now/i.test(a.innerText || a.getAttribute('aria-label') || '')
          )
          if (timeCandidate) {
            const tHref = timeCandidate.href || timeCandidate.getAttribute('href') || ''
            const pMatch = tHref.match(/\/(?:posts|permalink)\/([a-zA-Z0-9]+)/i)
            const numMatch = pMatch || tHref.match(/(\d{8,})/i)
            if (numMatch && currentGroupSlug) {
              postUrl = `https://www.facebook.com/groups/${currentGroupSlug}/posts/${numMatch[1]}`
            } else if (tHref.startsWith('http') && !tHref.endsWith('/groups/')) {
              postUrl = tHref.split('?')[0]
            }
          }
        }

        // 9. Nguồn React Fiber/Props (Facebook Desktop 2026 không gắn href /posts/ trực tiếp trên DOM khi chưa bấm)
        if (!postUrl) {
          postUrl = extractPostUrlFromFiber(postCard, [
            cometMsg,
            postCard.querySelector('[data-ad-rendering-role="profile_name"]'),
            ...allLinks.slice(0, 6),
          ])
        }

        // NẾU VẪN KHÔNG TÌM THẤY ID BÀI VIẾT:
        // TUYỆT ĐỐI KHÔNG FALLBACK VỀ LINK NHÓM! BỎ QUA HOÀN TOÀN!
        if (!postUrl) {
          return
        }

        // Tìm tác giả (CHỈ quét phần header bài viết, TUYỆT ĐỐI loại trừ khu vực bình luận bên dưới
        // để bài đăng ẩn danh không bao giờ bị gán nhầm tên & link của HR/người bình luận đầu tiên!)
        const isInsideCommentArea = (el: Element): boolean => {
          if (el.closest('ul, ol, form')) return true
          if (isInsideCommentNode(el, postCard)) return true
          const commentBox = el.closest('[aria-label*="bình luận" i], [aria-label*="comment" i]')
          if (commentBox && commentBox !== postCard) return true
          return false
        }

        const anonymousHeaderRe =
          /^(?:người\s*tham\s*gia\s*ẩn\s*danh|thành\s*viên\s*ẩn\s*danh|anonymous\s*participant|anonymous\s*member)(?:\s+\d+)?$/i

        const headerTextNodes = Array.from(
          postCard.querySelectorAll('h2, h3, h4, strong, span[dir="auto"]'),
        ) as HTMLElement[]
        let isAnonymousPost = false
        for (const el of headerTextNodes.slice(0, 16)) {
          if (isInsideCommentArea(el)) continue
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
          if (txt && anonymousHeaderRe.test(txt)) {
            isAnonymousPost = true
            authorName = 'Thành viên ẩn danh'
            authorUrl = ''
            break
          }
        }

        if (!isAnonymousPost) {
          const headerLinks = allLinks.filter((a) => !isInsideCommentArea(a))
          const isValidAuthorHref = (href: string): boolean => {
            if (!href || !href.includes('facebook.com')) return false
            if (/\/(?:posts|permalink|photo|videos|reel|hashtag|watch|events|share)\b/i.test(href)) return false
            if (/\/groups\/[^/?#]+\/?(?:\?.*)?$/i.test(href)) return false
            return true
          }
          const authorLink = headerLinks.find(
            (a) =>
              isValidAuthorHref(a.href) &&
              (a.href.includes('/user/') ||
                a.href.includes('profile.php') ||
                Boolean(a.querySelector('strong, h2, h3, h4')) ||
                Boolean(a.closest('h2, h3, h4, strong'))),
          )

          if (authorLink && authorLink.innerText.trim()) {
            const candidateName = authorLink.innerText.replace(/\s+/g, ' ').trim()
            if (anonymousHeaderRe.test(candidateName)) {
              authorName = 'Thành viên ẩn danh'
              authorUrl = ''
            } else {
              authorName = candidateName
              const profileIdMatch = authorLink.href.match(/profile\.php\?[^#]*\bid=(\d+)/i)
              authorUrl = profileIdMatch
                ? `https://www.facebook.com/profile.php?id=${profileIdMatch[1]}`
                : authorLink.href.split('?')[0]
            }
          } else {
            const strongTag = headerTextNodes.find(
              (el) => !isInsideCommentArea(el) && /^(?:STRONG|H2|H3|H4|B)$/.test(el.tagName) && (el.innerText || '').trim().length > 0,
            )
            if (strongTag && strongTag.innerText.trim()) {
              const candidateName = strongTag.innerText.replace(/\s+/g, ' ').trim()
              authorName = anonymousHeaderRe.test(candidateName) ? 'Thành viên ẩn danh' : candidateName
            }
          }
        }

        // Tìm thời gian đăng bài (CHỈ lấy trong phần HEADER bài viết, TUYỆT ĐỐI loại trừ bình luận
        // và phần nội dung bài viết để bài cũ không bao giờ bị lấy nhầm mốc giờ của bình luận mới!)
        let postTimeText = ''
        const headerOnlyLinks = allLinks.filter((a) => !isInsideCommentArea(a) && !(cometMsg && cometMsg.contains(a)))
        const timePattern =
          /(?:vừa xong|vừa đăng|hôm qua|just now|yesterday|\d+\s*(?:phút|giờ|tiếng|ngày|tuần|tháng|thg\.?|năm|mins?|hrs?|days?|weeks?|months?|years?|\b[mhdwy]\b)|\d{1,2}\s+(?:tháng|thg\.?)\s+\d{1,2}|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b|\d{1,2}\/\d{1,2}(?:\/\d{4})?)/i

        // Ưu tiên 1: Chính thẻ <a> permalink (/posts/ hoặc /permalink/) ở header bài viết — đây luôn là nút timestamp thật của Facebook
        const permalinkHeaderLink = headerOnlyLinks.find((a) => {
          const href = a.href || a.getAttribute('href') || ''
          if (!/\/(?:posts|permalink)\/[a-zA-Z0-9]+|multi_permalinks=|story_fbid=/i.test(href)) return false
          const label = (a.getAttribute('aria-label') || a.getAttribute('title') || a.innerText || '').trim()
          return Boolean(label && timePattern.test(label))
        })
        if (permalinkHeaderLink) {
          postTimeText = (
            permalinkHeaderLink.getAttribute('aria-label') ||
            permalinkHeaderLink.getAttribute('title') ||
            permalinkHeaderLink.innerText ||
            ''
          ).trim()
        }

        // Ưu tiên 2: Bất kỳ link nào ở header khớp định dạng thời gian (kể cả "10 thg 12", "2 tuần", "1 năm", "Dec 10")
        if (!postTimeText) {
          const timeCandidate = headerOnlyLinks.find((a) => {
            const label = (a.getAttribute('aria-label') || a.getAttribute('title') || a.innerText || '').trim()
            return Boolean(label && label.length <= 60 && timePattern.test(label))
          })
          if (timeCandidate) {
            postTimeText = (
              timeCandidate.getAttribute('aria-label') ||
              timeCandidate.getAttribute('title') ||
              timeCandidate.innerText ||
              ''
            ).trim()
          }
        }

        // Ưu tiên 3: Thẻ span/abbr ở phần header bài viết (ngoài comment & ngoài nội dung bài)
        if (!postTimeText) {
          const headerSpans = Array.from(postCard.querySelectorAll('abbr, span[dir="auto"], span')) as HTMLElement[]
          const timeSpan = headerSpans.find((s) => {
            if (isInsideCommentArea(s)) return false
            if (cometMsg && cometMsg.contains(s)) return false
            const txt = (s.getAttribute('aria-label') || s.getAttribute('title') || s.innerText || '').trim()
            return Boolean(txt && txt.length <= 45 && timePattern.test(txt))
          })
          if (timeSpan) {
            postTimeText = (
              timeSpan.getAttribute('aria-label') ||
              timeSpan.getAttribute('title') ||
              timeSpan.innerText ||
              ''
            ).trim()
          }
        }
        postTimeText = postTimeText.replace(/[·•🌐\n\r]/gu, ' ').replace(/\s+/g, ' ').trim()

        // 8. Gắn ID DOM ổn định cho postCard & kiểm tra bài viết có bình luận / nút mở bình luận không
        let cardDomId = postCard.getAttribute('data-agy-card-id') || ''
        if (!cardDomId) {
          const w = window as any
          w.__agy_card_seq = (w.__agy_card_seq || 0) + 1
          cardDomId = `agy_card_${w.__agy_card_seq}`
          postCard.setAttribute('data-agy-card-id', cardDomId)
        }

        const statsCountRe =
          /^(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\s*(?:bình\s*luận|binh\s*luan|comments?)(?:\s*[·•,]?\s*\d+(?:[.,]\d+)?\s*(?:k|m|nghìn|triệu)?\s*(?:lượt\s*)?(?:chia\s*sẻ|shares?))?$/i
        const statsCountPrefixRe =
          /^(?:bình\s*luận|binh\s*luan|comments?)\s*(?:[:(·•-]\s*)?(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\)?$/i
        const viewCountRe =
          /^(?:xem(?:\s+(?:thêm|them|tất\s*cả|tat\s*ca|các|cac))?|view(?:\s+(?:all|more))?)\s+(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\s*(?:(?:more|previous|other|thêm|them|trước|truoc|khác|khac)\s+)?(?:bình\s*luận|binh\s*luan|comments?)(?:\s+(?:trước|truoc|khác|khac|nữa|nua))?(?:\s*(?:[·•(]?\s*\d+\s*(?:\/|trong\s*số|of)\s*\d+\)?|\(\d+\)))?$/i
        const inlineExpandRe =
          /^(?:xem\s+(?:(?:thêm|them|tất\s*cả|tat\s*ca|các|cac)\s+)?(?:\d+(?:[.,]\d+)?\s*(?:k|m|nghìn|nghin|triệu|trieu|tr)?\s*)?(?:(?:thêm|them|trước|truoc|khác|khac)\s+)?(?:bình\s*luận|binh\s*luan)(?:\s+(?:trước|truoc|khác|khac|nữa|nua))?|view\s+(?:(?:all|more|previous|other)\s+)?(?:\d+(?:[.,]\d+)?\s*[km]?\s+)?(?:(?:more|previous|other)\s+)?comments?)(?:\s*(?:[·•(]?\s*\d+\s*(?:\/|trong\s*số|of)\s*\d+\)?|\(\d+\)))?$/i
        const compactCountRe = /^(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?$/i

        const parseScaledDomNum = (rawNum: string, suffix?: string): number => {
          const unit = (suffix || '').toLowerCase()
          if (unit === 'k' || unit === 'nghìn' || unit === 'nghin') return Math.round(parseFloat(rawNum.replace(',', '.')) * 1000)
          if (unit === 'm' || unit === 'tr' || unit === 'triệu' || unit === 'trieu') return Math.round(parseFloat(rawNum.replace(',', '.')) * 1_000_000)
          const num = parseInt(rawNum.replace(/[.,]/g, ''), 10)
          return Number.isFinite(num) ? num : 0
        }

        const parseDomCommentCount = (label: string): number => {
          const clean = label.replace(/\s+/g, ' ').trim()
          if (!clean || clean.length > 80) return 0
          const m = clean.match(statsCountRe) || clean.match(statsCountPrefixRe) || clean.match(viewCountRe)
          if (!m) return 0
          return parseScaledDomNum(m[1], m[2])
        }

        const hasIconVisual = (el: HTMLElement): boolean =>
          el.getAttribute('data-visualcompletion') === 'css-img' ||
          Boolean(el.querySelector('i, svg, img, [data-visualcompletion="css-img"]'))

        const readSiblingOrCompactCount = (el: HTMLElement): number => {
          const ownTxt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
          const ownMatch = ownTxt.match(compactCountRe)
          if (ownMatch) return parseScaledDomNum(ownMatch[1], ownMatch[2])

          const rect = el.getBoundingClientRect()
          for (const sib of [el.nextElementSibling, el.previousElementSibling] as Array<HTMLElement | null>) {
            if (!sib) continue
            const sr = sib.getBoundingClientRect()
            if (sr.width <= 0 || sr.height <= 0 || Math.abs(sr.top - rect.top) > 14) continue
            const horizGap = Math.max(sr.left - rect.right, rect.left - sr.right)
            if (horizGap > 28) continue
            const st = (sib.innerText || sib.textContent || '').replace(/\s+/g, ' ').trim()
            const sm = st.match(compactCountRe)
            if (sm) return parseScaledDomNum(sm[1], sm[2])
          }

          const parent = el.parentElement
          if (parent && parent !== postCard) {
            const pr = parent.getBoundingClientRect()
            if (pr.width > 0 && pr.width <= 150 && pr.height > 0 && pr.height <= 56) {
              const pt = (parent.innerText || parent.textContent || '').replace(/\s+/g, ' ').trim()
              const pm = pt.match(compactCountRe)
              if (pm) return parseScaledDomNum(pm[1], pm[2])
              const pc = parseDomCommentCount(pt)
              if (pc > 0) return pc
            }
          }
          return 0
        }

        const collectNestedAria = (el: HTMLElement): string => {
          const parts: string[] = []
          for (const attr of ['aria-label', 'title']) {
            const ownVal = (el.getAttribute(attr) || '').trim()
            if (ownVal && !parts.includes(ownVal)) parts.push(ownVal)
            const parentVal = (el.parentElement?.getAttribute(attr) || '').trim()
            if (parentVal && parentVal.length <= 80 && !parts.includes(parentVal)) parts.push(parentVal)
          }
          const desc = Array.from(el.querySelectorAll('[aria-label], [title]')).slice(0, 6)
          for (const d of desc) {
            for (const attr of ['aria-label', 'title']) {
              const a = (d.getAttribute(attr) || '').trim()
              if (a && !parts.includes(a)) parts.push(a)
            }
          }
          return parts.join(' ').replace(/\s+/g, ' ').trim()
        }

        const nonCommentStatsAriaRe =
          /(?:chia\s*sẻ|chia\s*se|shares?|lượt\s*xem|luot\s*xem|views?|thích|thich|likes?|cảm\s*xúc|cam\s*xuc|reactions?)/i
        const actionCommentBtnRe = /^(?:bình\s*luận|binh\s*luan|comment)$/i

        let commentCount = 0
        let hasCommentTrigger = false
        let hasCommentSortFilter = false
        let actionBarTop: number | null = null
        const rightStatsCandidates: Array<{ left: number; count: number; explicitComment: boolean }> = []
        const debugHints: string[] = []
        const cardRect = postCard.getBoundingClientRect()

        const interactiveControls = Array.from(
          postCard.querySelectorAll('div[role="button"], span[role="button"], a[role="link"], button'),
        ) as HTMLElement[]
        for (const ctrl of interactiveControls) {
          if (cometMsg && cometMsg.contains(ctrl)) continue
          if (isInsideCommentNode(ctrl, postCard)) continue
          const txt = (ctrl.innerText || ctrl.textContent || '').replace(/\s+/g, ' ').trim()
          const aria = collectNestedAria(ctrl)
          const r = ctrl.getBoundingClientRect()
          if (
            debugHints.length < 6 &&
            r.width >= 10 &&
            r.height >= 12 &&
            r.height <= 64 &&
            !ctrl.closest('form') &&
            (txt || aria)
          ) {
            const label = `${txt ? `"${txt.slice(0, 22)}"` : ''}${aria ? `[${aria.slice(0, 24)}]` : ''}`
            if (label && !debugHints.includes(label)) debugHints.push(label)
          }
          if (actionBarTop === null && actionCommentBtnRe.test(txt) && r.height >= 20 && r.height <= 60) {
            actionBarTop = r.top
          }
          if (/^(?:phù hợp nhất|most relevant)$/i.test(txt)) {
            hasCommentSortFilter = true
          }
          let detectedCount = Math.max(parseDomCommentCount(txt), parseDomCommentCount(aria))
          // Hỗ trợ layout Facebook Comet 2025-2026: số trần nằm trong hoặc ngay cạnh icon bình luận có aria-label "bình luận"/"comment"
          if (detectedCount === 0 && /(?:bình\s*luận|binh\s*luan|comments?)/i.test(aria) && !nonCommentStatsAriaRe.test(aria)) {
            detectedCount = readSiblingOrCompactCount(ctrl)
          }
          if (detectedCount > commentCount) {
            commentCount = detectedCount
          }
          if (detectedCount > 0 || inlineExpandRe.test(txt) || inlineExpandRe.test(aria)) {
            if (r.width >= 8 && r.height >= 8 && r.height <= 72) {
              hasCommentTrigger = true
            }
          }
        }

        // Tầng 3: Hỗ trợ giao diện Facebook Desktop 2025-2026 hiển thị số trần + icon bóng chat ("5 💬")
        // ngay trên thanh thống kê phía trên thanh Thích / Bình luận / Chia sẻ mà không có chữ "bình luận"
        if (commentCount === 0 && !hasCommentTrigger && actionBarTop !== null && cardRect.width > 0) {
          const rightBoundary = cardRect.left + cardRect.width * 0.42
          for (const ctrl of interactiveControls) {
            if (cometMsg && cometMsg.contains(ctrl)) continue
            if (isInsideCommentNode(ctrl, postCard)) continue
            const r = ctrl.getBoundingClientRect()
            if (r.width < 8 || r.height < 8 || r.height > 48) continue
            if (r.bottom > actionBarTop + 12 || r.top < actionBarTop - 72) continue
            if (r.left < rightBoundary) continue
            const txt = (ctrl.innerText || ctrl.textContent || '').replace(/\s+/g, ' ').trim()
            const aria = collectNestedAria(ctrl)
            if (nonCommentStatsAriaRe.test(txt) || nonCommentStatsAriaRe.test(aria)) continue
            const countVal = readSiblingOrCompactCount(ctrl)
            if (countVal <= 0) continue
            const hasIcon = hasIconVisual(ctrl)
            const explicitComment = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(aria)
            if (!hasIcon && !explicitComment) continue
            rightStatsCandidates.push({ left: r.left, count: countVal, explicitComment })
          }
          if (rightStatsCandidates.length > 0) {
            rightStatsCandidates.sort((a, b) => {
              if (a.explicitComment !== b.explicitComment) return a.explicitComment ? -1 : 1
              return a.left - b.left
            })
            commentCount = rightStatsCandidates[0].count
            hasCommentTrigger = true
          }
        }

        // Tầng 4: Giao diện Facebook 2026 gộp thành 1 hàng nút icon bên trái: [👍 2] [💬 3] [↗️] (... [👍])
        if (commentCount === 0) {
          const iconRowItems: Array<{ el: HTMLElement; text: string; aria: string; left: number; top: number; height: number; siblingCount: number }> = []
          for (const ctrl of interactiveControls) {
            if (cometMsg && cometMsg.contains(ctrl)) continue
            if (isInsideCommentNode(ctrl, postCard)) continue
            const r = ctrl.getBoundingClientRect()
            if (r.width < 12 || r.height < 16 || r.height > 56) continue
            if (!hasIconVisual(ctrl)) continue
            iconRowItems.push({
              el: ctrl,
              text: (ctrl.innerText || ctrl.textContent || '').replace(/\s+/g, ' ').trim(),
              aria: collectNestedAria(ctrl),
              left: r.left,
              top: r.top,
              height: r.height,
              siblingCount: readSiblingOrCompactCount(ctrl),
            })
          }
          const rows: Array<typeof iconRowItems> = []
          for (const item of iconRowItems) {
            const foundRow = rows.find((row) => Math.abs(row[0].top - item.top) <= 14)
            if (foundRow) foundRow.push(item)
            else rows.push([item])
          }
          for (const rawRow of rows) {
            const sortedRaw = [...rawRow].sort((a, b) => a.left - b.left)
            const deduped: typeof sortedRaw = []
            for (const item of sortedRaw) {
              const prev = deduped[deduped.length - 1]
              if (prev && Math.abs(item.left - prev.left) <= 18) {
                const prevHasNum = prev.siblingCount > 0
                const curHasNum = item.siblingCount > 0
                const prevHasCmtAria = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(prev.aria)
                const curHasCmtAria = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(item.aria)
                if ((!prevHasNum && curHasNum) || (prevHasNum === curHasNum && !prevHasCmtAria && curHasCmtAria)) {
                  deduped[deduped.length - 1] = item
                }
                continue
              }
              deduped.push(item)
            }
            if (deduped.length < 3 || deduped.length > 6) continue
            const gap01 = deduped[1].left - deduped[0].left
            const gap12 = deduped[2].left - deduped[1].left
            if (gap01 <= 0 || gap12 <= 0 || gap01 > 220 || gap12 > 220) continue
            const mid = deduped[1]
            if (nonCommentStatsAriaRe.test(mid.text) || nonCommentStatsAriaRe.test(mid.aria)) continue
            const countVal = Math.max(parseDomCommentCount(mid.text), parseDomCommentCount(mid.aria), mid.siblingCount)
            if (countVal > 0) {
              commentCount = countVal
              hasCommentTrigger = true
              break
            }
          }
        }

        if (commentCount === 0 || !hasCommentTrigger) {
          // Fallback: một số layout đặt "Xem thêm bình luận" hoặc "5 bình luận" trong <span>/<div> không có role="button"
          // (lưu ý: nút "Xem thêm bình luận" thường nằm trong <ul> / container bình luận nên KHÔNG loại trừ closest('ul'))
          const statSpans = Array.from(postCard.querySelectorAll('span, div[tabindex="0"]')) as HTMLElement[]
          for (const sp of statSpans) {
            if (cometMsg && cometMsg.contains(sp)) continue
            if (isInsideCommentNode(sp, postCard)) continue
            const txt = (sp.innerText || sp.textContent || '').replace(/\s+/g, ' ').trim()
            if (!txt || txt.length > 80) continue
            const detected = parseDomCommentCount(txt)
            if (detected > commentCount) {
              commentCount = detected
            }
            if (!hasCommentTrigger && (detected > 0 || inlineExpandRe.test(txt))) {
              const r = sp.getBoundingClientRect()
              if (r.width >= 20 && r.height >= 10 && r.height <= 48) {
                hasCommentTrigger = true
              }
            }
          }
        }

        // 9. Bóc tách các bình luận trực tiếp bên dưới bài viết này (nếu đã hiển thị sẵn trên màn hình)
        const comments: RawComment[] = []
        const cNodes = Array.from(postCard.querySelectorAll('ul > li, div[role="article"], div[aria-label*="bình luận" i], div[aria-label*="comment" i]')) as HTMLElement[]
        for (const cNode of cNodes) {
          if (cNode === postCard) continue
          if (cNode.closest('form')) continue
          if (cNode.querySelector('div[data-ad-preview="message"], div[data-ad-comet-preview="message"], div[data-ad-rendering-role="story_message"]')) continue
          const cText = (cNode.innerText || '').trim()
          if (cText.length < 1 || cText.length > 500) continue
          if (/^(?:thích|bình luận|chia sẻ|phù hợp nhất|xem thêm|xem tất cả|viết bình luận)/i.test(cText)) continue

          const cLinks = Array.from(cNode.querySelectorAll('a[href]')) as HTMLAnchorElement[]
          const aLink = cLinks.find((a) => {
            const href = a.href || ''
            const t = (a.innerText || '').trim()
            if (!t || !href.includes('facebook.com')) return false
            if (/\/(?:posts|permalink|photo|videos|reel|hashtag|watch|events|share)\b/i.test(href)) return false
            if (/^\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|m|h|d|w|y)$/i.test(t)) return false
            return true
          }) || null
          const sAuthor = cNode.querySelector('strong, span[dir="auto"]') as HTMLElement | null
          const cAuthor = aLink?.innerText?.replace(/\s+/g, ' ').trim() || sAuthor?.innerText?.replace(/\s+/g, ' ').trim() || 'Thành viên'
          let cAuthorUrl: string | undefined
          if (aLink?.href) {
            const profileIdMatch = aLink.href.match(/profile\.php\?[^#]*\bid=(\d+)/i)
            cAuthorUrl = profileIdMatch
              ? `https://www.facebook.com/profile.php?id=${profileIdMatch[1]}`
              : aLink.href.split('?')[0]
          }

          if (cAuthor && authorName && cAuthor.toLowerCase() === authorName.toLowerCase()) continue

          // Lấy nội dung chữ thực tế của bình luận, loại bỏ tên tác giả và nút Thích/Phản hồi
          let commentText = ''
          const dirCandidates = Array.from(cNode.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]
          for (const el of dirCandidates) {
            const t = (el.innerText || el.textContent || '').trim()
            if (!t || t === cAuthor) continue
            if (/^(?:thích|phản hồi|trả lời|chia sẻ|like|reply|share|\d+\s*(?:giờ|ngày|phút|h|d|m|w|tuần))/i.test(t)) continue
            commentText = t
            break
          }
          if (!commentText) {
            commentText = cText.replace(cAuthor, '').replace(/\n\s*(?:Thích|Phản hồi|Trả lời|Chia sẻ|Like|Reply|Share|\d+\s*(?:giờ|ngày|phút|h|d|m|w|tuần)).*$/is, '').trim()
          }
          if (!commentText) commentText = cText

          if (
            !comments.some(
              (c) => c.authorName.toLowerCase() === cAuthor.toLowerCase() && c.content.toLowerCase() === commentText.toLowerCase(),
            )
          ) {
            comments.push({
              authorName: cAuthor,
              authorUrl: cAuthorUrl,
              content: commentText,
              postUrl,
            })
          }
        }

        results.push({
          authorName,
          authorUrl,
          content: cleanContent,
          postUrl,
          postTimeText: postTimeText || undefined,
          comments: comments.length > 0 ? comments : undefined,
          cardDomId,
          commentCount: commentCount > 0 ? commentCount : undefined,
          hasCommentTrigger: hasCommentTrigger || undefined,
          hasCommentSortFilter: hasCommentSortFilter || undefined,
          debugControlHints: debugHints.length > 0 ? debugHints.join(' | ').slice(0, 140) : undefined,
        })
      })

      return results
    })
  }

  /**
   * Opens/expands comments on a specific HR post card (either inline or via Facebook's
   * post detail modal), switches "Most relevant" -> "All comments", extracts candidate
   * comments, and cleanly closes any modal opened during inspection.
   */
  private async inspectCommentsForHrPost(page: Page, post: RawPost): Promise<RawComment[]> {
    if (page.isClosed() || !post.cardDomId) return []
    const cardSelector = `[data-agy-card-id="${post.cardDomId}"]`
    const urlBefore = page.url()
    let openedModal = false

    const findBestCommentTriggerInCard = async (
      preferActionBarFallback = false,
    ): Promise<{ x: number; y: number; isInline: boolean } | null> => {
      const prep = await page.evaluate(
        ({ selector, allowActionFallback }): { needsScroll: boolean; x?: number; y?: number; isInline: boolean } | null => {
          const card = document.querySelector(selector) as HTMLElement | null
          if (!card) return null
          const cometMsg = card.querySelector(
            'div[data-ad-preview="message"], div[data-ad-comet-preview="message"], div[data-ad-rendering-role="story_message"]',
          ) as HTMLElement | null

          const statsCountRe =
            /^(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\s*(?:bình\s*luận|binh\s*luan|comments?)(?:\s*[·•,]?\s*\d+(?:[.,]\d+)?\s*(?:k|m|nghìn|triệu)?\s*(?:lượt\s*)?(?:chia\s*sẻ|shares?))?$/i
          const statsCountPrefixRe =
            /^(?:bình\s*luận|binh\s*luan|comments?)\s*(?:[:(·•-]\s*)?(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\)?$/i
          const viewCountRe =
            /^(?:xem(?:\s+(?:thêm|them|tất\s*cả|tat\s*ca|các|cac))?|view(?:\s+(?:all|more))?)\s+(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?\s*(?:(?:more|previous|other|thêm|them|trước|truoc|khác|khac)\s+)?(?:bình\s*luận|binh\s*luan|comments?)(?:\s+(?:trước|truoc|khác|khac|nữa|nua))?(?:\s*(?:[·•(]?\s*\d+\s*(?:\/|trong\s*số|of)\s*\d+\)?|\(\d+\)))?$/i
          const inlineExpandRe =
            /^(?:xem\s+(?:(?:thêm|them|tất\s*cả|tat\s*ca|các|cac)\s+)?(?:\d+(?:[.,]\d+)?\s*(?:k|m|nghìn|nghin|triệu|trieu|tr)?\s*)?(?:(?:thêm|them|trước|truoc|khác|khac)\s+)?(?:bình\s*luận|binh\s*luan)(?:\s+(?:trước|truoc|khác|khac|nữa|nua))?|view\s+(?:(?:all|more|previous|other)\s+)?(?:\d+(?:[.,]\d+)?\s*[km]?\s+)?(?:(?:more|previous|other)\s+)?comments?)(?:\s*(?:[·•(]?\s*\d+\s*(?:\/|trong\s*số|of)\s*\d+\)?|\(\d+\)))?$/i
          const compactCountRe = /^(\d+(?:[.,]\d+)?)\s*(k|m|nghìn|nghin|triệu|trieu|tr)?$/i
          const nonCommentStatsAriaRe =
            /(?:chia\s*sẻ|chia\s*se|shares?|lượt\s*xem|luot\s*xem|views?|thích|thich|likes?|cảm\s*xúc|cam\s*xuc|reactions?)/i
          const actionCommentBtnRe = /^(?:bình\s*luận|binh\s*luan|comment)$/i

          const hasIconVisual = (el: HTMLElement): boolean =>
            el.getAttribute('data-visualcompletion') === 'css-img' ||
            Boolean(el.querySelector('i, svg, img, [data-visualcompletion="css-img"]'))

          const hasSiblingOrOwnCompactCount = (el: HTMLElement): boolean => {
            const ownTxt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
            if (compactCountRe.test(ownTxt) || statsCountRe.test(ownTxt) || statsCountPrefixRe.test(ownTxt)) return true
            const rect = el.getBoundingClientRect()
            for (const sib of [el.nextElementSibling, el.previousElementSibling] as Array<HTMLElement | null>) {
              if (!sib) continue
              const sr = sib.getBoundingClientRect()
              if (sr.width <= 0 || sr.height <= 0 || Math.abs(sr.top - rect.top) > 14) continue
              const horizGap = Math.max(sr.left - rect.right, rect.left - sr.right)
              if (horizGap > 28) continue
              const st = (sib.innerText || sib.textContent || '').replace(/\s+/g, ' ').trim()
              if (compactCountRe.test(st)) return true
            }
            const parent = el.parentElement
            if (parent && parent !== card) {
              const pr = parent.getBoundingClientRect()
              if (pr.width > 0 && pr.width <= 150 && pr.height > 0 && pr.height <= 56) {
                const pt = (parent.innerText || parent.textContent || '').replace(/\s+/g, ' ').trim()
                if (compactCountRe.test(pt) || statsCountRe.test(pt) || statsCountPrefixRe.test(pt)) return true
              }
            }
            return false
          }

          const collectNestedAria = (el: HTMLElement): string => {
            const parts: string[] = []
            for (const attr of ['aria-label', 'title']) {
              const ownVal = (el.getAttribute(attr) || '').trim()
              if (ownVal && !parts.includes(ownVal)) parts.push(ownVal)
              const parentVal = (el.parentElement?.getAttribute(attr) || '').trim()
              if (parentVal && parentVal.length <= 80 && !parts.includes(parentVal)) parts.push(parentVal)
            }
            const desc = Array.from(el.querySelectorAll('[aria-label], [title]')).slice(0, 6)
            for (const d of desc) {
              for (const attr of ['aria-label', 'title']) {
                const a = (d.getAttribute(attr) || '').trim()
                if (a && !parts.includes(a)) parts.push(a)
              }
            }
            return parts.join(' ').replace(/\s+/g, ' ').trim()
          }

          const isInsideCommentNode = (el: Element): boolean => {
            if (el.closest('form')) return true
            const art = el.closest('div[role="article"]')
            if (art && art !== card) {
              const aria = (art.getAttribute('aria-label') || '').toLowerCase()
              if (/bình\s*luận|binh\s*luan|comment|phản\s*hồi|phan\s*hoi|reply/i.test(aria) || Boolean(art.closest('ul, ol'))) {
                return true
              }
              if (card.getAttribute('role') === 'article') return true
            }
            return false
          }

          let inlineBtn: HTMLElement | null = null
          let statsBtn: HTMLElement | null = null
          let actionCommentBtn: HTMLElement | null = null
          let actionBarTop: number | null = null
          const cardRect = card.getBoundingClientRect()

          const controls = Array.from(
            card.querySelectorAll('div[role="button"], span[role="button"], a[role="link"], button'),
          ) as HTMLElement[]

          for (const el of controls) {
            if (cometMsg && cometMsg.contains(el)) continue
            if (isInsideCommentNode(el)) continue
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
            const aria = collectNestedAria(el)
            if (txt.length > 80 && aria.length > 80) continue

            const r = el.getBoundingClientRect()
            if (r.width < 8 || r.height < 8 || r.height > 72) continue

            if (!actionCommentBtn && actionCommentBtnRe.test(txt) && r.height >= 20 && r.height <= 60) {
              actionCommentBtn = el
              actionBarTop = r.top
            }

            const isCompactIconComment =
              /(?:bình\s*luận|binh\s*luan|comments?)/i.test(aria) &&
              !nonCommentStatsAriaRe.test(aria) &&
              hasSiblingOrOwnCompactCount(el)

            if (inlineExpandRe.test(txt) || inlineExpandRe.test(aria) || viewCountRe.test(txt) || viewCountRe.test(aria)) {
              if (!inlineBtn) inlineBtn = el
            } else if (
              statsCountRe.test(txt) ||
              statsCountRe.test(aria) ||
              statsCountPrefixRe.test(txt) ||
              statsCountPrefixRe.test(aria) ||
              isCompactIconComment
            ) {
              if (!statsBtn) statsBtn = el
            }
          }

          // Tầng 3: nút số trần + icon bóng chat ("5 💬") nằm bên phải thanh stats ngay trên thanh hành động
          if (!allowActionFallback && !inlineBtn && !statsBtn && actionBarTop !== null && cardRect.width > 0) {
            const rightBoundary = cardRect.left + cardRect.width * 0.42
            const rightCandidates: Array<{ el: HTMLElement; left: number }> = []
            for (const el of controls) {
              if (cometMsg && cometMsg.contains(el)) continue
              if (isInsideCommentNode(el)) continue
              const r = el.getBoundingClientRect()
              if (r.width < 8 || r.height < 8 || r.height > 48) continue
              if (r.bottom > actionBarTop + 12 || r.top < actionBarTop - 72) continue
              if (r.left < rightBoundary) continue
              const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
              const aria = collectNestedAria(el)
              if (nonCommentStatsAriaRe.test(txt) || nonCommentStatsAriaRe.test(aria)) continue
              if (!hasSiblingOrOwnCompactCount(el)) continue
              if (!hasIconVisual(el)) continue
              rightCandidates.push({ el, left: r.left })
            }
            if (rightCandidates.length > 0) {
              rightCandidates.sort((a, b) => a.left - b.left)
              statsBtn = rightCandidates[0].el
            }
          }

          // Tầng 4: Giao diện Facebook 2026 gộp 1 hàng nút icon [👍 2] [💬 3] [↗️] (... [👍]) bên trái
          if (!inlineBtn && !statsBtn) {
            const iconRowItems: Array<{ el: HTMLElement; text: string; aria: string; left: number; top: number; hasCount: boolean }> = []
            for (const el of controls) {
              if (cometMsg && cometMsg.contains(el)) continue
              if (isInsideCommentNode(el)) continue
              const r = el.getBoundingClientRect()
              if (r.width < 12 || r.height < 16 || r.height > 56) continue
              if (!hasIconVisual(el)) continue
              iconRowItems.push({
                el,
                text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
                aria: collectNestedAria(el),
                left: r.left,
                top: r.top,
                hasCount: hasSiblingOrOwnCompactCount(el),
              })
            }
            const rows: Array<typeof iconRowItems> = []
            for (const item of iconRowItems) {
              const foundRow = rows.find((row) => Math.abs(row[0].top - item.top) <= 14)
              if (foundRow) foundRow.push(item)
              else rows.push([item])
            }
            for (const rawRow of rows) {
              const sortedRaw = [...rawRow].sort((a, b) => a.left - b.left)
              const deduped: typeof sortedRaw = []
              for (const item of sortedRaw) {
                const prev = deduped[deduped.length - 1]
                if (prev && Math.abs(item.left - prev.left) <= 18) {
                  const prevHasCmtAria = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(prev.aria)
                  const curHasCmtAria = /(?:bình\s*luận|binh\s*luan|comments?)/i.test(item.aria)
                  if ((!prev.hasCount && item.hasCount) || (prev.hasCount === item.hasCount && !prevHasCmtAria && curHasCmtAria)) {
                    deduped[deduped.length - 1] = item
                  }
                  continue
                }
                deduped.push(item)
              }
              if (deduped.length < 3 || deduped.length > 6) continue
              const gap01 = deduped[1].left - deduped[0].left
              const gap12 = deduped[2].left - deduped[1].left
              if (gap01 <= 0 || gap12 <= 0 || gap01 > 220 || gap12 > 220) continue
              const mid = deduped[1]
              if (nonCommentStatsAriaRe.test(mid.text) || nonCommentStatsAriaRe.test(mid.aria)) continue
              if (!actionCommentBtn) actionCommentBtn = mid.el
              if (!allowActionFallback && mid.hasCount) {
                statsBtn = mid.el
                break
              }
            }
          }

          if (!allowActionFallback && !inlineBtn && !statsBtn) {
            const statSpans = Array.from(card.querySelectorAll('span, div[tabindex="0"]')) as HTMLElement[]
            for (const sp of statSpans) {
              if (cometMsg && cometMsg.contains(sp)) continue
              if (isInsideCommentNode(sp)) continue
              const txt = (sp.innerText || sp.textContent || '').replace(/\s+/g, ' ').trim()
              if (!txt || txt.length > 80) continue
              const r = sp.getBoundingClientRect()
              if (r.width < 8 || r.height < 8 || r.height > 48) continue
              if (inlineExpandRe.test(txt) || viewCountRe.test(txt)) {
                inlineBtn = sp
                break
              }
              if (statsCountRe.test(txt) && !statsBtn) {
                statsBtn = sp
              }
            }
          }

          const target = allowActionFallback ? actionCommentBtn : inlineBtn || statsBtn || actionCommentBtn
          if (!target) return null

          const isInline = Boolean(!allowActionFallback && inlineBtn && target === inlineBtn)
          document.querySelectorAll('[data-agy-cmt-target]').forEach((el) => el.removeAttribute('data-agy-cmt-target'))
          target.setAttribute('data-agy-cmt-target', '1')

          const rect = target.getBoundingClientRect()
          if (rect.top < 80 || rect.bottom > window.innerHeight - 60) {
            const w = window as any
            w.__agy_bot_scrolling = true
            w.__agy_bot_scroll_until = Date.now() + 2400
            target.scrollIntoView({ behavior: 'smooth', block: 'center' })
            return { needsScroll: true, isInline }
          }

          if (rect.width < 8 || rect.height < 8) return null
          return {
            needsScroll: false,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            isInline,
          }
        },
        { selector: cardSelector, allowActionFallback: preferActionBarFallback },
      ).catch(() => null)

      if (!prep) return null
      if (!prep.needsScroll && prep.x !== undefined && prep.y !== undefined) {
        return { x: prep.x, y: prep.y, isInline: prep.isInline }
      }

      // Chờ cuộn mượt hoàn tất; nếu máy chậm chưa cuộn hết thì căn giữa thêm 1 nhịp ngắn để không hụt click
      await sleep(randomBetween(520, 780))
      const afterScroll = await page.evaluate((): { x: number; y: number } | null => {
        const w = window as any
        const target = document.querySelector('[data-agy-cmt-target="1"]') as HTMLElement | null
        if (!target) {
          w.__agy_bot_scrolling = false
          return null
        }
        let r = target.getBoundingClientRect()
        if (r.top < 20 || r.bottom > window.innerHeight - 10) {
          target.scrollIntoView({ block: 'center' })
          r = target.getBoundingClientRect()
        }
        target.removeAttribute('data-agy-cmt-target')
        w.__agy_bot_scrolling = false
        if (r.width < 8 || r.height < 8) return null
        if (r.top < 12 || r.bottom > window.innerHeight - 8) return null
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      }).catch(() => null)

      return afterScroll ? { ...afterScroll, isInline: prep.isInline } : null
    }

    const detectAndTagNewPostModal = async (): Promise<boolean> => {
      return page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('div[role="dialog"], div[aria-modal="true"]')) as HTMLElement[]
        for (let i = dialogs.length - 1; i >= 0; i--) {
          const d = dialogs[i]
          if (d.getAttribute('data-agy-preexisting-dialog') === '1') continue
          const r = d.getBoundingClientRect()
          if (r.width < 320 || r.height < 240) continue
          d.setAttribute('data-agy-active-post-modal', '1')
          return true
        }
        return false
      }).catch(() => false)
    }

    const clickMoreCommentsInsideScope = async (scopeSelector: string, maxClicks: number): Promise<void> => {
      for (let i = 0; i < maxClicks; i++) {
        if (!this.isRunning() || page.isClosed()) break
        await this.checkUserPause(page)
        const prep = await page.evaluate((sel: string): { needsScroll: boolean; x?: number; y?: number } | null => {
          const scope = document.querySelector(sel) as HTMLElement | null
          if (!scope) return null
          const inlineExpandRe =
            /^(?:xem\s+(?:(?:thêm|them|tất\s*cả|tat\s*ca|các|cac)\s+)?(?:\d+(?:[.,]\d+)?\s*(?:k|m|nghìn|nghin|triệu|trieu|tr)?\s*)?(?:(?:thêm|them|trước|truoc|khác|khac)\s+)?(?:bình\s*luận|binh\s*luan)(?:\s+(?:trước|truoc|khác|khac|nữa|nua))?|view\s+(?:(?:all|more|previous|other)\s+)?(?:\d+(?:[.,]\d+)?\s*[km]?\s+)?(?:(?:more|previous|other)\s+)?comments?)(?:\s*(?:[·•(]?\s*\d+\s*(?:\/|trong\s*số|of)\s*\d+\)?|\(\d+\)))?$/i
          const buttons = Array.from(
            scope.querySelectorAll('div[role="button"], span[role="button"], button, div[tabindex="0"], span'),
          ) as HTMLElement[]
          for (const btn of buttons) {
            if (btn.closest('form')) continue
            const txt = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim()
            if (!txt || txt.length > 80 || !inlineExpandRe.test(txt)) continue
            const r = btn.getBoundingClientRect()
            if (r.width < 12 || r.height < 10 || r.height > 56) continue
            document.querySelectorAll('[data-agy-cmt-more]').forEach((el) => el.removeAttribute('data-agy-cmt-more'))
            btn.setAttribute('data-agy-cmt-more', '1')
            if (r.top < 70 || r.bottom > window.innerHeight - 50) {
              const w = window as any
              w.__agy_bot_scrolling = true
              w.__agy_bot_scroll_until = Date.now() + 2000
              btn.scrollIntoView({ behavior: 'smooth', block: 'center' })
              return { needsScroll: true }
            }
            return { needsScroll: false, x: r.left + r.width / 2, y: r.top + r.height / 2 }
          }
          return null
        }, scopeSelector).catch(() => null)

        if (!prep) break
        let pt: { x: number; y: number } | null =
          !prep.needsScroll && prep.x !== undefined && prep.y !== undefined ? { x: prep.x, y: prep.y } : null
        if (!pt) {
          await sleep(randomBetween(450, 720))
          pt = await page.evaluate((): { x: number; y: number } | null => {
            const w = window as any
            w.__agy_bot_scrolling = false
            const btn = document.querySelector('[data-agy-cmt-more="1"]') as HTMLElement | null
            if (!btn) return null
            btn.removeAttribute('data-agy-cmt-more')
            const ur = btn.getBoundingClientRect()
            if (ur.width >= 10 && ur.height >= 8 && ur.top >= 20 && ur.bottom <= window.innerHeight - 10) {
              return { x: ur.left + ur.width / 2, y: ur.top + ur.height / 2 }
            }
            return null
          }).catch(() => null)
        }
        if (!pt) break
        await this.safeHumanClickPoint(page, pt.x, pt.y)
        await sleep(randomBetween(950, 1550))
      }
    }

    try {
      await this.checkUserPause(page)
      if (!this.isRunning() || page.isClosed()) return []

      // Đánh dấu mọi dialog đang mở sẵn để phân biệt chính xác Post Detail Modal vừa được bấm mở
      await page.evaluate(() => {
        document.querySelectorAll('[data-agy-active-post-modal]').forEach((el) => el.removeAttribute('data-agy-active-post-modal'))
        document.querySelectorAll('div[role="dialog"], div[aria-modal="true"]').forEach((el) => {
          el.setAttribute('data-agy-preexisting-dialog', '1')
        })
      }).catch(() => { })

      const isNonCommentDialog = async (): Promise<boolean> => {
        return page.evaluate(() => {
          const modal = document.querySelector('[data-agy-active-post-modal="1"]') as HTMLElement | null
          if (!modal) return false
          const headText = (modal.innerText || '').slice(0, 260).toLowerCase()
          return /(?:những người đã chia sẻ|people who shared|người đã bày tỏ cảm xúc|people who reacted|bày tỏ cảm xúc về)/i.test(
            headText,
          )
        }).catch(() => false)
      }

      const trigger = await findBestCommentTriggerInCard(false)
      if (trigger) {
        await sleep(randomBetween(180, 380))
        await this.safeHumanClickPoint(page, trigger.x, trigger.y)
        await sleep(randomBetween(1150, 1850))
        openedModal = await detectAndTagNewPostModal()
      } else {
        this.log(`⚠️ [Bình luận bài HR] "${post.authorName}": chưa tìm thấy nút mở bình luận trong thẻ bài.`)
      }

      // Nếu lỡ mở nhầm hộp thoại "Những người đã chia sẻ / Cảm xúc" -> đóng ngay & bấm nút "Bình luận" ở thanh hành động!
      if (openedModal && (await isNonCommentDialog())) {
        await this.closeActivePostModalNaturally(page)
        openedModal = false
        if ((post.commentCount ?? 0) > 0) {
          const actionFallback = await findBestCommentTriggerInCard(true)
          if (actionFallback) {
            await sleep(randomBetween(180, 350))
            await this.safeHumanClickPoint(page, actionFallback.x, actionFallback.y)
            await sleep(randomBetween(1150, 1850))
            openedModal = await detectAndTagNewPostModal()
          }
        }
      }

      // Trường hợp 1: Bấm nút xem bình luận mở ra Post Detail Modal của Facebook
      if (openedModal) {
        const modalSelector = '[data-agy-active-post-modal="1"]'
        await this.switchCommentsToAll(page, 1, modalSelector)
        await clickMoreCommentsInsideScope(modalSelector, 2)
        return await this.extractCommentsFromScope(page, modalSelector, post.postUrl, post.authorName)
      }

      // Trường hợp 2: Facebook chuyển URL sang trang chi tiết bài viết thay vì mở modal
      if (page.url() !== urlBefore && /\/(?:posts|permalink)\/|multi_permalinks=/i.test(page.url())) {
        await this.switchCommentsToAll(page, 1, 'div[role="main"]')
        await clickMoreCommentsInsideScope('div[role="main"]', 2)
        return await this.extractCommentsFromScope(page, 'div[role="main"]', post.postUrl, post.authorName)
      }

      // Trường hợp 3: Bình luận mở rộng inline ngay bên dưới postCard trên feed
      await this.switchCommentsToAll(page, 1, cardSelector)
      await clickMoreCommentsInsideScope(cardSelector, 1)

      // Nếu cú bấm "Xem thêm bình luận" lần 2 vừa mở Post Detail Modal -> đọc từ modal rồi đóng sạch
      if (await detectAndTagNewPostModal()) {
        openedModal = true
        const modalSelector = '[data-agy-active-post-modal="1"]'
        await this.switchCommentsToAll(page, 1, modalSelector)
        return await this.extractCommentsFromScope(page, modalSelector, post.postUrl, post.authorName)
      }

      let inlineComments = await this.extractCommentsFromScope(page, cardSelector, post.postUrl, post.authorName)

      // Fallback cuối cùng: nếu bài CHẮC CHẮN có bình luận (commentCount > 0) nhưng bấm stats chưa mở được -> bấm nút "Bình luận" ở thanh hành động!
      if (inlineComments.length === 0 && (post.commentCount ?? 0) > 0 && !page.isClosed()) {
        const actionFallback = await findBestCommentTriggerInCard(true)
        if (actionFallback) {
          await sleep(randomBetween(200, 380))
          await this.safeHumanClickPoint(page, actionFallback.x, actionFallback.y)
          await sleep(randomBetween(1150, 1850))
          openedModal = await detectAndTagNewPostModal()
          if (openedModal && !(await isNonCommentDialog())) {
            const modalSelector = '[data-agy-active-post-modal="1"]'
            await this.switchCommentsToAll(page, 1, modalSelector)
            await clickMoreCommentsInsideScope(modalSelector, 2)
            return await this.extractCommentsFromScope(page, modalSelector, post.postUrl, post.authorName)
          }
          inlineComments = await this.extractCommentsFromScope(page, cardSelector, post.postUrl, post.authorName)
        }
      }

      return inlineComments
    } catch {
      return []
    } finally {
      if (openedModal) {
        await this.closeActivePostModalNaturally(page)
      }
      await page.evaluate(() => {
        document.querySelectorAll('[data-agy-preexisting-dialog]').forEach((el) => el.removeAttribute('data-agy-preexisting-dialog'))
        document.querySelectorAll('[data-agy-active-post-modal]').forEach((el) => el.removeAttribute('data-agy-active-post-modal'))
      }).catch(() => { })

      // Nếu Facebook điều hướng toàn trang khỏi feed nhóm -> quay lại ngay để tiếp tục luồng quét nhóm
      if (!page.isClosed() && page.url() !== urlBefore && /\/(?:posts|permalink)\/|multi_permalinks=/i.test(page.url())) {
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => { })
        await sleep(randomBetween(900, 1450))
      }
    }
  }

  /**
   * Closes the post detail modal opened while inspecting HR post comments via real Close button
   * click (or Escape fallback) so feed scrolling resumes cleanly at the exact same position.
   */
  private async closeActivePostModalNaturally(page: Page): Promise<void> {
    if (page.isClosed()) return
    try {
      // Dừng ngắn như người thật liếc đọc qua bình luận trước khi bấm nút Đóng modal
      await sleep(randomBetween(750, 1450))
      const closePoint = await page.evaluate((): { x: number; y: number } | null => {
        const modal = document.querySelector('[data-agy-active-post-modal="1"]') as HTMLElement | null
        if (!modal) return null
        const closeBtn = modal.querySelector(
          'div[aria-label="Đóng"], div[aria-label="Close"], [role="button"][aria-label*="Đóng" i], [role="button"][aria-label*="Close" i], [role="button"][aria-label*="Thoát" i]',
        ) as HTMLElement | null
        if (!closeBtn) return null
        const r = closeBtn.getBoundingClientRect()
        if (r.width > 4 && r.height > 4 && r.top >= 0 && r.bottom <= window.innerHeight) {
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        }
        return null
      }).catch(() => null)

      if (closePoint) {
        await this.safeHumanClickPoint(page, closePoint.x, closePoint.y)
        await sleep(randomBetween(380, 680))
      } else {
        await page.keyboard.press('Escape').catch(() => { })
        await sleep(randomBetween(320, 580))
      }

      const stillOpen = await page.evaluate(() => {
        const modal = document.querySelector('[data-agy-active-post-modal="1"]') as HTMLElement | null
        if (!modal) return false
        const r = modal.getBoundingClientRect()
        return r.width > 240 && r.height > 180
      }).catch(() => false)

      if (stillOpen) {
        await page.keyboard.press('Escape').catch(() => { })
        await sleep(randomBetween(320, 550))
      }
    } catch { }
  }

  /**
   * Extracts comments strictly inside a specific container (post card or opened post detail modal),
   * excluding the post body itself and comments written by the original HR post author.
   */
  private async extractCommentsFromScope(
    page: Page,
    scopeSelector: string,
    fallbackPostUrl: string,
    postAuthorName?: string,
  ): Promise<RawComment[]> {
    if (page.isClosed()) return []
    return page.evaluate(
      ({ sel, postUrl, postAuthor }): RawComment[] => {
        const scope = document.querySelector(sel) as HTMLElement | null
        if (!scope) return []

        const results: RawComment[] = []
        const seen = new Set<string>()
        const postAuthorLower = (postAuthor || '').trim().toLowerCase()

        const nodes = Array.from(
          scope.querySelectorAll('div[role="article"], div[aria-label*="bình luận" i], div[aria-label*="comment" i], ul > li'),
        ) as HTMLElement[]

        for (const node of nodes) {
          if (node === scope) continue
          if (node.closest('form')) continue
          // Bỏ qua khối chứa nội dung bài viết chính (tránh nhầm thân bài HR là bình luận)
          if (node.querySelector('div[data-ad-preview="message"], div[data-ad-comet-preview="message"], div[data-ad-rendering-role="story_message"]')) {
            continue
          }

          const ariaLabel = node.getAttribute('aria-label') || ''
          const isCommentAria = /bình\s*luận|comment|phản\s*hồi|reply/i.test(ariaLabel)
          const isNestedArticle = node.getAttribute('role') === 'article' && Boolean(node.parentElement?.closest('div[role="article"]'))
          const isListItem = node.tagName === 'LI' && Boolean(node.closest('ul'))
          if (!isCommentAria && !isNestedArticle && !isListItem) continue

          const rawText = (node.innerText || '').trim()
          if (rawText.length < 1 || rawText.length > 500) continue
          if (/^(?:thích|bình luận|chia sẻ|phù hợp nhất|xem thêm|xem tất cả|viết bình luận|write a comment)/i.test(rawText)) {
            continue
          }

          const links = Array.from(node.querySelectorAll('a[href]')) as HTMLAnchorElement[]
          const authorLink =
            links.find((a) => {
              const href = a.href || ''
              const t = (a.innerText || '').trim()
              if (!t || !href.includes('facebook.com')) return false
              if (/\/(?:posts|permalink|photo|videos|reel|hashtag|watch|events|share)\b/i.test(href)) return false
              if (/^\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|m|h|d|w|y)$/i.test(t)) return false
              return true
            }) || null

          const strongAuthor = node.querySelector('strong, span[dir="auto"]') as HTMLElement | null
          const authorName =
            authorLink?.innerText?.replace(/\s+/g, ' ').trim() ||
            strongAuthor?.innerText?.replace(/\s+/g, ' ').trim() ||
            'Thành viên'

          // Bỏ qua bình luận trả lời của chính HR đăng bài gốc
          if (postAuthorLower && authorName.toLowerCase() === postAuthorLower) continue

          let authorUrl: string | undefined
          if (authorLink?.href) {
            const profileIdMatch = authorLink.href.match(/profile\.php\?[^#]*\bid=(\d+)/i)
            authorUrl = profileIdMatch
              ? `https://www.facebook.com/profile.php?id=${profileIdMatch[1]}`
              : authorLink.href.split('?')[0]
          }

          let commentText = ''
          const dirCandidates = Array.from(node.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]
          for (const el of dirCandidates) {
            const t = (el.innerText || el.textContent || '').trim()
            if (!t || t === authorName) continue
            if (/^(?:thích|phản hồi|trả lời|chia sẻ|like|reply|share|tác giả|author|\d+\s*(?:giờ|ngày|phút|h|d|m|w|tuần))/i.test(t)) {
              continue
            }
            commentText = t
            break
          }
          if (!commentText) {
            commentText = rawText
              .replace(authorName, '')
              .replace(/\n\s*(?:Thích|Phản hồi|Trả lời|Chia sẻ|Like|Reply|Share|\d+\s*(?:giờ|ngày|phút|h|d|m|w|tuần)).*$/is, '')
              .trim()
          }
          if (!commentText) commentText = rawText

          const dedupKey = `${authorName.toLowerCase()}||${commentText.toLowerCase()}`
          if (seen.has(dedupKey)) continue
          seen.add(dedupKey)

          results.push({
            authorName,
            authorUrl,
            content: commentText,
            postUrl,
          })
        }

        return results
      },
      { sel: scopeSelector, postUrl: fallbackPostUrl, postAuthor: postAuthorName || '' },
    ).catch(() => [])
  }

  /**
   * Đảm bảo tài khoản đang ở tư cách Cá Nhân (Personal Profile) để quét nhóm và nhắn Messenger
   */
  private async ensurePersonalProfile(page: Page): Promise<boolean> {
    try {
      if (page.isClosed()) return false;
      this.log('👤 Đang kiểm tra để đảm bảo ở tư cách Tài khoản cá nhân...');

      // Mở trang chủ Facebook tự nhiên (không nhảy thẳng vào /pages/creation/ gây bất thường)
      const currentUrl = page.url() || ''
      if (!currentUrl.includes('facebook.com')) {
        await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => { })
        await sleep(randomBetween(1800, 3000))
      }

      // Kiểm tra dấu hiệu ĐẶC THÙ đang nhập vai Fanpage (New Pages Experience), tránh nhận nhầm nick cá nhân bật Chế độ chuyên nghiệp
      const isPage = await page.evaluate(() => {
        const navAreas = Array.from(
          document.querySelectorAll('div[role="navigation"], div[role="banner"], aside'),
        ) as HTMLElement[]
        const navText = navAreas.map((el) => (el.innerText || el.textContent || '')).join(' \n ')
        return /(?:quản lý trang|manage page|chuyển ngay sang trang cá nhân|switch to personal profile|bạn đang tương tác với tư cách|đang tương tác dưới tên|you're interacting as|interacting as your page)/i.test(navText)
      }).catch(() => false)

      if (!isPage) {
        this.log('✅ Xác nhận: Đang ở sẵn Tài khoản cá nhân!');
        return true;
      }

      this.log('🔄 Phát hiện đang kẹt ở thân phận Fanpage! Tiến hành tráo đổi về Nick cá nhân...');
      if (!page.url().startsWith('https://www.facebook.com')) {
        await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' }).catch(() => { });
        await sleep(randomBetween(2200, 3400));
      }

      // Bấm vào Menu Avatar (góc trên cùng bên phải) bằng di chuột cong tự nhiên
      const avatarSelectors = [
        'svg[aria-label="Trang cá nhân của bạn"]',
        'svg[aria-label="Your profile"]',
        'div[aria-label="Tài khoản"][role="button"]',
        'div[aria-label="Account"][role="button"]',
        'div[data-visualcompletion="ignore-dynamic"] image',
        'image'
      ];

      let clicked = false;
      for (const sel of avatarSelectors) {
        const el = page.locator(sel).last();
        if (await el.isVisible().catch(() => false)) {
          const box = await el.boundingBox();
          if (box) {
            await this.safeHumanClickPoint(page, box.x + box.width / 2, box.y + box.height / 2);
            clicked = true;
            break;
          }
        }
      }

      if (!clicked) {
        this.log('⚠️ Không tìm thấy nút Menu Avatar để đổi nick');
        return false;
      }

      await sleep(randomBetween(1800, 2800));

      // Khi ở Page, mở Menu ra thì Nick cá nhân chính luôn nằm ở vị trí thứ 2 (dưới tên Page hiện tại)
      const spans = await page.locator('div[role="dialog"] span[dir="auto"], div[role="menu"] span[dir="auto"]').all();
      const valids: any[] = [];
      for (const span of spans) {
        if (await span.isVisible().catch(() => false)) {
          const text = await span.textContent().catch(() => '');
          if (text && text.trim().length > 0 && text.trim().length < 60) {
            const t = text.toLowerCase();
            const isMenu = t.includes('thông báo') || t.includes('cài đặt') || t.includes('đăng xuất') || t.includes('trợ giúp') || t.includes('xem tất cả') || t.includes('quảng cáo');
            const isNotif = /\d+\s*(unseen|notification|update|tin nhắn|thông báo)/i.test(t);
            if (!isMenu && !isNotif) {
              valids.push(span);
            }
          }
        }
      }

      // Lọc trùng
      const uniqueValids: any[] = [];
      const seen = new Set<string>();
      for (const v of valids) {
        const t = (await v.textContent().catch(() => ''))?.trim();
        if (t && !seen.has(t)) {
          seen.add(t);
          uniqueValids.push(v);
        }
      }

      if (uniqueValids.length > 1) {
        const target = uniqueValids[1];
        const targetName = await target.textContent().catch(() => 'Nick cá nhân');
        this.log(`👉 Bấm chọn chuyển sang Nick cá nhân: "${targetName}"...`);
        const box = await target.boundingBox();
        if (box) {
          await this.safeHumanClickPoint(page, box.x + box.width / 2, box.y + box.height / 2);
        } else {
          await this.safeHumanClick(target);
        }
        await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => { });
        await sleep(randomBetween(3800, 5200));
        this.log(`✅ Đã chuyển thành công về Tài khoản cá nhân: "${targetName}"!`);
        return true;
      } else {
        await page.keyboard.press('Escape');
        this.log('⚠️ Không tìm thấy profile Nick cá nhân trong Menu');
      }

      return false;
    } catch (err) {
      console.warn('[Scanner] Lỗi khi đổi về tài khoản cá nhân:', err);
      return false;
    }
  }

  /**
   * Chặn nạp các tài nguyên video, streaming, và file media nặng để khống chế RAM dưới 500MB
   * Vẫn giữ nguyên 100% tài liệu, HTML, scripts, và API fetch để đọc chữ chính xác tuyệt đối.
   */
  private async enableMemorySaver(page: Page): Promise<void> {
    try {
      if (page.isClosed()) return
      await page.route('**/*', (route) => {
        const resourceType = route.request().resourceType()
        const url = route.request().url()
        if (
          resourceType === 'media' ||
          /\.(mp4|webm|m3u8|mp3|ogg|wav)(\?.*)?$/i.test(url) ||
          url.includes('video.xx.fbcdn.net') ||
          url.includes('/video_redirect/') ||
          url.includes('/t39.2365-6/')
        ) {
          return route.abort().catch(() => { })
        }
        return route.continue().catch(() => { })
      })
    } catch {
      // Ignore if route already registered or page navigating
    }
  }

  private emitStatus(): void {
    this.pushEvent('scanner:status', { isRunning: this.isRunning(), scanning: this.cycleInProgress })
  }

  private log(message: string): void {
    console.log(`[Scanner] ${message}`)
    this.pushEvent('scanner:log', { time: new Date().toLocaleTimeString('vi-VN'), message })
  }
}
