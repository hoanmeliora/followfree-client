import Store from 'electron-store'
import fs from 'fs'
import path from 'path'
import { AccountFingerprint } from './browser-profile.service'
import initialJobsSeed from '../data/initial-jobs.json'
import initialFaqsSeed from '../data/initial-faqs.json'

interface Session {
  token: string
  user: {
    id: string
    username: string
    email: string
    role: string
    points: number
    balance: number
  }
}

const HOUR_MS = 60 * 60 * 1000
const RESTRICTION_COOLDOWNS_MS: readonly number[] = [24 * HOUR_MS, 72 * HOUR_MS, 168 * HOUR_MS]

/** Returns how long a restricted account must rest, escalating with consecutive restrictions. */
export function getRestrictionCooldownMs(restrictCount: number): number {
  const index = Math.min(Math.max(restrictCount, 1), RESTRICTION_COOLDOWNS_MS.length) - 1
  return RESTRICTION_COOLDOWNS_MS[index]
}

/** Normalizes a Facebook profile/group-member URL into a clean canonical profile link. */
export function normalizeFacebookProfileLink(authorUrl?: string): string | null {
  const raw = (authorUrl || '').trim()
  if (!raw || !raw.includes('facebook.com')) return null
  const groupUserMatch = raw.match(/\/groups\/[^/]+\/user\/(\d+)/i)
  if (groupUserMatch) return `https://www.facebook.com/profile.php?id=${groupUserMatch[1]}`
  const profileIdMatch = raw.match(/[?&]id=(\d+)/i)
  if (profileIdMatch) return `https://www.facebook.com/profile.php?id=${profileIdMatch[1]}`
  const cleaned = raw.split('?')[0].split('#')[0].replace(/\/+$/, '').toLowerCase()
  const pathMatch = cleaned.match(/facebook\.com\/([^/]+)$/i)
  if (pathMatch && !['groups', 'watch', 'profile.php', 'messages', 'share', 'reel'].includes(pathMatch[1])) {
    return `https://www.facebook.com/${pathMatch[1]}`
  }
  return cleaned
}

export interface AccountDailyStats {
  dayKey: string
  postsToday: number
  scansToday: number
  outreachToday?: number
  groupJoinsToday?: number
  lastGroupJoinAt?: number
  lastActiveAt?: number
}

export interface AccountHealthRecord {
  score: number
  consecutiveErrors: number
  lastErrorAt?: number
}

export interface AppSettings {
  runHeadless: boolean
  autoJoinKeywords?: string
  maxPostsPerAccountPerDay?: number
  maxPostsPerPage?: number
  minPostDelaySeconds?: number
  maxPostDelaySeconds?: number
  randomizeMediaHash?: boolean
  autoCleanCacheEnabled?: boolean
  lastCacheCleanAt?: number
}

export interface AccountPageState {
  mainAccountName: string | null
  pageIndex: number
  tasksDone: number
  maxTasks: number
  pageCount?: number
}

export interface SocialAccount {
  id: string
  platform: string
  username: string
  displayName?: string
  avatarUrl?: string
  cookieData: string
  tokenData?: string
  status: string
  isManual?: boolean
  userAgent?: string
  proxy?: string        // Proxy riêng cố định cho profile (http://user:pass@ip:port, socks5://..., ip:port:user:pass)
  fingerprint?: AccountFingerprint // Bộ dấu vân tay phần cứng cố định cho nick
  assignedIp?: string   // IPv6 cố định được gán 1 lần duy nhất khi lần đầu nhận từ server
  restrictedAt?: number // Lưu thời điểm bị cấm đăng để có thể thử lại sau cooldown
  restrictCount?: number // Số lần bị hạn chế liên tiếp, dùng để tăng dần thời gian chờ
  dmLimitedUntil?: number // Thời điểm hết hạn tạm nghỉ do đạt giới hạn tin nhắn chờ 24h trên Facebook
  friendRequestLimitedUntil?: number // Thời điểm hết hạn tạm ngưng gửi lời mời kết bạn (vẫn nhắn tin bình thường)
  messengerPin?: string // PIN khôi phục lịch sử Messenger, lưu riêng theo tài khoản
  telegramGroupId?: string // Group ID Telegram bật Topics riêng cho nick chính này
}

interface AppData {
  session: Session | null
  accounts: SocialAccount[]
  aiAccounts: SocialAccount[]
  workerStats: {
    tasksCompleted: number
    totalPointsEarned: number
    lastRunAt: string | null
  }
  emailConfig: {
    email: string
    password: string
  } | null
  appSettings: AppSettings
  scannerConfig: ScannerConfig
  leads: ScrapedLead[]
  autoPostConfig: AutoPostConfig
  aiConfig: AiConfig
}

export interface AutoPostConfig {
  mode: 'SHARE' | 'POST'
  groupIds: string
  interval: string
  repeatEnabled: boolean
  content1: string
  content2: string
  content3: string
  images: Array<{ path: string, preview: string }>
  targetUrl: string
  isAnonymous?: boolean
}

export interface PostStats {
  total: number
  today: number
}

export interface ScrapedLead {
  id: string;              // Unique post ID to avoid duplicates
  groupName?: string;
  authorName: string;
  authorUrl?: string;
  content: string;
  postUrl: string;
  postTimeText?: string;
  matchedKeywords: string[];
  timestamp: number;
  status: 'new' | 'read' | 'contacted';
  suggestedComment?: string;
}

export interface JobItem {
  id: string
  title: string
  location?: string
  salary?: string
  bonus?: string
  paydayPolicy?: string
  workingHours?: string
  meals?: string
  housing?: string
  shuttle?: string
  ageGender?: string
  requirements?: string
  interviewSchedule?: string
  description?: string
  contactInfo?: string
  status?: 'active' | 'paused'
}

export interface AiConfig {
  provider: 'gemini' | 'openai' | 'custom'
  apiKey: string
  backupApiKeys?: string[]
  modelName: string
  customBaseUrl?: string
  systemPrompt?: string
  maxTokens: number
  jobList?: string[]
  jobsText?: string
  jobs?: JobItem[]
  autoComment: boolean
  commentDelaySeconds: number
  commentAccountSelection: 'random' | 'first_active'
  replyAccountId?: string
  outreachAccountId?: string
  autoReplyMessages?: boolean
  autoOutreachLeads?: boolean
  maxOutreachPerDay?: number
  outreachDelayMinutes?: number
  replyCheckIntervalMinutes?: number
  pauseReplyMessage?: string
  outreachIntroOnly?: boolean
  outreachGreetingTemplate?: string
  outreachMaleGreetings?: string[]
  outreachFemaleGreetings?: string[]
  outreachCommentTemplates?: string[]
  outreachMode?: 'dm_and_friend' | 'friend_and_comment' | 'dm_friends_only'
  autoAddFriendBeforeMessage?: boolean
  activeHoursEnabled?: boolean
  activeStartHour?: number
  activeEndHour?: number
  browseAfterOutreachSeconds?: number
  maxConcurrentOutreach?: number
  telegramEnabled?: boolean
  telegramBotToken?: string
  telegramDefaultGroupId?: string
  telegramOwnerUserId?: number
  telegramOwnerUsername?: string
  telegramOwnerChatId?: string
  telegramAutoCheck?: boolean
  autoNurtureAccounts?: boolean
  driveBackupDir?: string
  lastBackupAt?: number
}

export interface AccountNurtureRecord {
  lastNurturedAt: number
  dayKey: string
  countToday: number
}

export type CandidatePipelineStatus = 'new' | 'consulting' | 'interview' | 'hired' | 'rejected'

export interface TelegramTopicBinding {
  threadKey: string
  chatId: string
  topicId: number
  accountId: string
  threadUrl: string
  candidateName: string
  updatedAt: number
  baseTitle?: string // Tên Topic gốc (chưa kèm emoji trạng thái)
  pipelineStatus?: CandidatePipelineStatus
  pipelineUpdatedAt?: number
}

export interface TelegramOwnerQuestionRef {
  key: string
  threadKey: string
  candidateName: string
  reason: string
  createdAt: number
}

export interface SystemAlert {
  key: string // Khóa chống lặp cảnh báo (cùng key trong thời gian cooldown chỉ báo 1 lần)
  text: string
  accountId?: string // Nếu có, cảnh báo sẽ đổ về Group Telegram của nick này
  cooldownMs?: number
}

export interface TelegramPendingLearn {
  id: string
  question: string
  answer: string
  candidateName: string
  createdAt: number
}

export interface AiFaqItem {
  id: string
  question: string
  answer: string
  createdAt: number
  source: 'manual' | 'learned'
}

export interface AiJobMediaItem {
  key: string
  label: string
  filePath: string
  caption?: string
  updatedAt: number
}

/**
 * Normalizes a company/media key entered by the owner via Telegram `/anh <company>`
 * into a safe filesystem-friendly identifier, mapping common recruitment aliases cleanly.
 */
export function normalizeJobMediaKey(raw?: string): string {
  const cleaned = (raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''

  if (/^(?:qisda|qisda\s+(?:chinh\s*thuc|ct))$/.test(cleaned)) return 'qisda'
  if (/^qisda\s+(?:thoi\s*vu|tv|35k)$/.test(cleaned)) return 'qisda_thoivu'
  if (/^(?:wnc|wistron|(?:wnc|wistron)\s+(?:chinh\s*thuc|ct|dl))$/.test(cleaned)) return 'wnc'
  if (/^(?:wnc|wistron)\s+(?:thoi\s*vu|tv)$/.test(cleaned)) return 'wnc_thoivu'
  if (/^(?:wnc|wistron)\s+(?:dl\s*of|dlof|of|quan\s*ly|van\s*phong)$/.test(cleaned)) return 'wnc_dlof'

  return cleaned
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
}

export interface AiLearnedInsight {
  id: string
  kind: 'win' | 'avoid' | 'style'
  rule: string
  sourceCandidate?: string
  createdAt: number
}

export interface AiPendingQuestion {
  id: string
  accountId: string
  threadKey: string
  threadUrl: string
  candidateName: string
  question: string
  reason: string
  createdAt: number
  status: 'pending' | 'answered' | 'dismissed'
}

export interface AiPausedThread {
  threadKey: string
  threadUrl: string
  candidateName: string
  reason: 'owner_takeover' | 'hard_question'
  pausedAt: number
}

export type CareStage = 'scheduled_interview' | 'considering' | 'working' | 'paused'
export type CareChannel = 'zalo' | 'messenger'

export interface CandidateCareItem {
  id: string
  name: string
  phone?: string
  facebookUrl?: string
  channel: CareChannel
  stage: CareStage
  targetDate?: string
  nextFollowUpAt: number
  followUpCount: number
  lastMessageSent?: string
  lastCareAt?: number
  lastError?: string
  notes?: string
  createdAt: number
}

export type AiVerdictOutcome = 'rejected' | 'pending' | 'sent_dm' | 'sent_comment' | 'failed'

export interface AiInboxMessage {
  sender: 'them' | 'me'
  text: string
  at?: number
}

export interface AiInboxItem {
  threadKey: string
  threadUrl: string
  accountId: string
  accountUsername: string
  candidateName: string
  lastMessage: string
  status: 'unread' | 'ai_replied' | 'owner_needed' | 'read'
  updatedAt: number
  messages?: AiInboxMessage[]
}

export interface AiVerdictRecord {
  id: string
  createdAt: number
  leadId: string
  authorName: string
  authorUrl?: string
  postUrl?: string
  contentSnippet: string
  isJobSeeker: boolean
  pronoun?: 'anh' | 'ch\u1ecb' | 'anh/ch\u1ecb'
  reason?: string
  message?: string
  accountUsername?: string
  outcome: AiVerdictOutcome
  note?: string
}

export interface AiBackupPayload {
  version: 1
  exportedAt: number
  mergeJobs?: boolean
  aiConfig: Partial<AiConfig>
  aiFaqItems?: AiFaqItem[]
  aiLearnedInsights?: AiLearnedInsight[]
  aiPausedThreads?: Record<string, AiPausedThread>
  aiCareCandidates?: CandidateCareItem[]
  contactedFacebookUsers?: string[]
  commentedFacebookPosts?: string[]
}

export interface DiscoveredPage {
  id: string
  name: string
  pageUrl: string
  matchedKeyword?: string
  lastPostUrl?: string
  leadsFoundCount: number
  hasActivePosts: boolean
  lastScannedAt: number
}

export interface ScannerConfig {
  industryMode?: 'RECRUITMENT' | 'SPA_BEAUTY';
  groupSourceMode?: 'keywords' | 'joined';
  groups: string[];
  groupsByKeyword?: string[];
  joinedGroups?: string[];
  keywords: string[];
  intentKeywords?: string[];
  commentKeywords?: string[];
  excludeKeywords?: string[];
  autoFilterSpam?: boolean;
  scanComments?: boolean;
  scanCompetitorPages?: boolean;
  competitorPageKeywords?: string[];
  maxPostAgeDays?: number; // Chỉ quét bài đăng trong vòng N ngày đổ lại (mặc định 3)
  maxPostLength?: number; // Bỏ qua bài viết dài hơn N ký tự (0 = không giới hạn, mặc định 400 để né bài tuyển dụng/JD dài)
  intervalMinutes: number;
  isRunning: boolean;
  notifyRecipient?: string; // Canonical Messenger thread URL that receives new-lead digests
}

interface StoredPostStats {
  total: number
  dayKey: string
  today: number
}

const schema = {
  session: { type: 'object', nullable: true },
  accounts: { type: 'array', default: [] },
  aiAccounts: { type: 'array', default: [] },
  workerStats: {
    type: 'object',
    default: {
      tasksCompleted: 0,
      totalPointsEarned: 0,
    },
  },
  emailConfig: { type: 'object', nullable: true },
  appSettings: {
    type: 'object',
    default: {
      runHeadless: false,
      maxPostsPerAccountPerDay: 8,
      minPostDelaySeconds: 45,
      maxPostDelaySeconds: 90,
      randomizeMediaHash: true,
    }
  },
  autoPostConfig: {
    type: 'object',
    default: {
      mode: 'POST',
      groupIds: '',
      interval: '180',
      repeatEnabled: true,
      content1: '',
      content2: '',
      content3: '',
      images: [],
      targetUrl: ''
    }
  },
}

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

  const gmMatch = trimmed.match(/[?&]set=gm\.([a-zA-Z0-9]+)/i)
  if (gmMatch) return gmMatch[1]

  const fbidMatch = trimmed.match(/[?&]fbid=([a-zA-Z0-9]+)/i)
  if (fbidMatch) return fbidMatch[1]

  const videoMatch = trimmed.match(/\/(?:videos|reel)\/([a-zA-Z0-9]+)/i) || trimmed.match(/[?&]v=([a-zA-Z0-9]+)/i)
  if (videoMatch) return videoMatch[1]

  return null
}

/** Builds a stable deduplication key for a Facebook post (works even when the author is anonymous). */
export function normalizeFacebookPostDedupKey(postUrl?: string): string | null {
  const raw = (postUrl || '').trim()
  if (!raw || !raw.includes('facebook.com')) return null
  const postId = extractFacebookPostId(raw)
  if (postId) return `post:${postId.toLowerCase()}`
  const cleaned = raw
    .replace(/^https?:\/\//i, '')
    .replace(/^(?:www|m|web|mbasic)\./i, '')
    .split('?')[0]
    .split('#')[0]
    .replace(/\/+$/, '')
    .toLowerCase()
  if (!cleaned || /^facebook\.com\/groups(?:\/[^/]+)?$/i.test(cleaned)) return null
  return `url:${cleaned}`
}

export const LEGACY_DEFAULT_OUTREACH_COMMENT_TEMPLATES: readonly string[] = [
  'Em chào {xung_ho} ạ, bên em đang có việc làm phù hợp, {xung_ho} check tin nhắn hoặc inbox cho em nhé!',
  'Dạ chào {xung_ho}, {xung_ho} đang cần tìm việc đi làm ngay thì nhắn tin riêng cho em trao đổi cụ thể ạ!',
  '{xung_ho} ơi bên mình đang tuyển đi làm luôn, {xung_ho} quan tâm nhắn tin cho mình nhé!',
  'Chào {xung_ho} ạ, nếu {xung_ho} chưa tìm được việc phù hợp thì inbox em gửi thông tin công việc chi tiết nhé ạ!',
  'Dạ {xung_ho} check tin nhắn chờ hoặc nhắn trực tiếp cho em để em tư vấn công việc cho mình nha!',
  'Em chào {xung_ho} ạ, bên em đang có nhiều cty KCN Đồng Văn tuyển đi làm ngay, {xung_ho} ib em hoặc nhắn zl 0888928522 em hỗ trợ tư vấn kỹ cho mình nha!',
  'Dạ chào {xung_ho}, nếu {xung_ho} đang cần tìm việc đi làm luôn thì ib em hoặc nhắn Zalo 0888928522 em gửi thông tin cty thưởng cao với lịch phỏng vấn nhé ạ!',
  'Chào {xung_ho} nha, bên em đang tuyển Qisda, WNC và nhiều cty KCN Đồng Văn miễn phí chỗ ở, xe đưa đón, {xung_ho} ib em hoặc nhắn Zalo 0888928522 em tư vấn cụ thể cho mình ạ!',
  'Dạ em chào {xung_ho} ạ, {xung_ho} muốn làm chính thức hay thời vụ thì ib em hoặc nhắn zl 0888928522 em hỗ trợ sắp lịch phỏng vấn đi làm ngay nhé!',
  'Em chào {xung_ho} nha, {xung_ho} đang tìm việc KCN chưa chọn được cty ưng ý thì ib em hoặc liên hệ Zalo 0888928522 em tư vấn hoàn toàn miễn phí nha ạ!',
  'Dạ chào {xung_ho}, nếu {xung_ho} đang cần tìm việc đi làm luôn thì ib em hoặc nhắn 0888928522 em gửi thông tin cty thưởng cao với lịch phỏng vấn nhé ạ!',
  'Chào {xung_ho} nha, bên em đang tuyển Qisda, WNC và nhiều cty KCN Đồng Văn miễn phí chỗ ở, xe đưa đón, {xung_ho} ib em hoặc nhắn zl 0888928522 em tư vấn cụ thể cho mình ạ!',
  'Dạ em chào {xung_ho} ạ, {xung_ho} muốn làm chính thức hay thời vụ thì ib em hoặc nhắn 0888928522 em hỗ trợ sắp lịch phỏng vấn đi làm ngay nhé!',
  'Em chào {xung_ho} nha, {xung_ho} đang tìm việc KCN chưa chọn được cty ưng ý thì ib em hoặc nhắn zl 0888928522 em tư vấn hoàn toàn miễn phí nha ạ!',
]

export const DEFAULT_OUTREACH_COMMENT_TEMPLATES: readonly string[] = [
  'Em chào {xung_ho}, {xung_ho} ib em hoặc nhắn zl 0888928522 em hỗ trợ nha',
  '{xung_ho} ơi ib em hoặc nhắn 0888928522 em tư vấn việc Đồng Văn cho nhé',
  'Chào {xung_ho}, bên em có việc đi làm ngay, ib em hoặc zl 0888928522 nha',
  '{xung_ho} cần tìm việc ib em hoặc nhắn 0888928522 em gửi việc cho ạ',
  'Dạ {xung_ho} ib em hoặc nhắn zl 0888928522 em tư vấn cho mình nhé',
]

export function normalizePostContentForDedup(content?: string): string {
  if (!content) return ''
  return content
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]/g, '')
}

function getCoreContent(content: string): string {
  if (!content) return ''
  const parts = content.split(/💬\s*ỨNG VIÊN BÌNH LUẬN XIN VIỆC|\[Ứng viên bình luận[^\]]*\]/i)
  return parts[0] || content
}

function normalizeAuthorName(name?: string): string {
  if (!name) return ''
  return name
    .replace(/^📌\s*/, '')
    .replace(/^💬\s*/, '')
    .replace(/\s*\(\d+\s*cmt xin việc\)/i, '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]/g, '')
    .trim()
}

function extractGroupIdentifier(url?: string, groupName?: string): string {
  if (url) {
    const m = url.match(/groups\/([^/?#]+)/i)
    if (m) return m[1].toLowerCase()
  }
  if (groupName && groupName !== 'Nhóm') {
    return groupName.trim().toLowerCase()
  }
  return ''
}

function isCommentLeadRecord(lead: ScrapedLead): boolean {
  return (
    lead.id.startsWith('fb_cmt_') ||
    lead.id.startsWith('fb_page_cmt_') ||
    /\[Ứng viên bình luận/i.test(lead.content || '')
  )
}

function isSameAuthorIdentity(a: ScrapedLead, b: ScrapedLead): boolean {
  const linkA = normalizeFacebookProfileLink(a.authorUrl)
  const linkB = normalizeFacebookProfileLink(b.authorUrl)
  if (linkA && linkB) return linkA === linkB
  const authA = normalizeAuthorName(a.authorName)
  const authB = normalizeAuthorName(b.authorName)
  return Boolean(authA && authB && authA === authB)
}

export function isSameLead(a: ScrapedLead, b: ScrapedLead): boolean {
  if (!a || !b) return false
  if (a.id && b.id && a.id === b.id) return true

  // Kiểm tra nhóm: Nếu 2 bài thuộc 2 NHÓM KHÁC NHAU RÕ RÀNG -> Cho phép lưu cả hai (nhiều nhóm khác nhau thì được)
  const groupA = extractGroupIdentifier(a.postUrl, a.groupName)
  const groupB = extractGroupIdentifier(b.postUrl, b.groupName)
  if (groupA && groupB && groupA !== groupB) {
    return false
  }

  const isCmtA = isCommentLeadRecord(a)
  const isCmtB = isCommentLeadRecord(b)

  const postIdA =
    extractFacebookPostId(a.postUrl) ||
    (a.id.startsWith('fb_') && !isCmtA ? a.id.replace('fb_', '') : null)
  const postIdB =
    extractFacebookPostId(b.postUrl) ||
    (b.id.startsWith('fb_') && !isCmtB ? b.id.replace('fb_', '') : null)
  const cleanUrlA = (a.postUrl || '').replace(/^https?:\/\//i, '').replace(/^(?:www|m|web)\./i, '').split('?')[0].split('#')[0].replace(/\/+$/, '')
  const cleanUrlB = (b.postUrl || '').replace(/^https?:\/\//i, '').replace(/^(?:www|m|web)\./i, '').split('?')[0].split('#')[0].replace(/\/+$/, '')
  const samePost = Boolean(
    (postIdA && postIdB && postIdA.toLowerCase() === postIdB.toLowerCase()) ||
    (cleanUrlA && cleanUrlB && cleanUrlA === cleanUrlB && !cleanUrlA.endsWith('/groups')),
  )

  // 1. CẢ HAI ĐỀU LÀ BÌNH LUẬN ỨNG VIÊN (fb_cmt_ / fb_page_cmt_):
  // Nhiều ứng viên khác nhau có thể cùng bình luận dưới 1 bài HR / bài nhà mình!
  // Chỉ coi là trùng khi CÙNG NGƯỜI bình luận trên cùng bài viết (hoặc cùng người + cùng nội dung trong nhóm).
  if (isCmtA && isCmtB) {
    if (samePost) {
      return isSameAuthorIdentity(a, b)
    }
    if (!isSameAuthorIdentity(a, b)) return false
    const coreA = normalizePostContentForDedup(a.content)
    const coreB = normalizePostContentForDedup(b.content)
    return Boolean(coreA.length >= 15 && coreA === coreB)
  }

  // 2. MỘT BÊN LÀ BÀI GỐC & MỘT BÊN LÀ BÌNH LUẬN:
  // Không để comment lead của ứng viên làm trùng với bài HR gốc; chỉ coi là trùng nếu cùng bài VÀ cùng tác giả.
  if (isCmtA !== isCmtB) {
    return samePost && isSameAuthorIdentity(a, b)
  }

  // 3. CẢ HAI ĐỀU LÀ BÀI VIẾT GỐC TRONG CÙNG MỘT NHÓM: TUYỆT ĐỐI KHÔNG TRÙNG 1 BÀI VIẾT
  if (samePost) {
    return true
  }

  // 4. So sánh nội dung cốt lõi & tác giả trong cùng một nhóm
  const coreA = normalizePostContentForDedup(getCoreContent(a.content))
  const coreB = normalizePostContentForDedup(getCoreContent(b.content))

  if (coreA.length >= 25 && coreB.length >= 25) {
    if (coreA === coreB) return true
    const minLen = Math.min(coreA.length, coreB.length)
    if (minLen >= 40) {
      const sliceLen = Math.min(minLen, 70)
      if (coreA.slice(0, sliceLen) === coreB.slice(0, sliceLen)) return true
    }
  }

  const normAuthorA = normalizeAuthorName(a.authorName)
  const normAuthorB = normalizeAuthorName(b.authorName)
  const isAnonA = !normAuthorA || /nguoithamgiaandanh|thanhviennhom|anonymous|thanhvienandanh/.test(normAuthorA)
  const isAnonB = !normAuthorB || /nguoithamgiaandanh|thanhviennhom|anonymous|thanhvienandanh/.test(normAuthorB)

  if (!isAnonA && !isAnonB && normAuthorA === normAuthorB) {
    if (coreA.length >= 20 && coreB.length >= 20 && coreA.slice(0, 25) === coreB.slice(0, 25)) {
      return true
    }
  }

  return false
}

export class StoreService {
  private store: Store<AppData>
  public activeIpv4Accounts = new Set<string>()
  private accountsListeners: Array<() => void> = []
  private blacklistListeners: Array<(url: string) => void> = []
  private postStatsListeners: Array<() => void> = []

  constructor() {
    this.store = new Store<AppData>({
      name: 'followfree-data',
      encryptionKey: 'followfree-local-encryption-key', // Mã hóa file lưu trữ
      schema: schema as any,
    })
    this.ensureInitialJobsSeeded()
    this.ensureInitialFaqsSeeded()
    this.ensureDefaultOutreachCommentTemplatesSeeded()
  }

  /**
   * Seeds initial editable jobs from external JSON on first launch, and performs
   * safe versioned updates for built-in seed entries (`job_dongvan_*`) when the
   * policy catalog updates — while strictly preserving any custom jobs added by
   * the owner and any `paused` status set by the owner.
   */
  private ensureInitialJobsSeeded(): void {
    const CURRENT_SEED_VERSION = '2026-12-18-qisda-wnc-v5'
    try {
      const appliedVersion = (this.store as any).get('initialJobsSeedVersion')
      if (appliedVersion === CURRENT_SEED_VERSION) return
      if (!Array.isArray(initialJobsSeed) || initialJobsSeed.length === 0) return

      const current = this.getAiConfig()
      const alreadySeededOnce = (this.store as any).get('initialJobsSeeded') === true
      const existingJobs: JobItem[] = Array.isArray(current.jobs) ? current.jobs : []
      const hasExistingJobs =
        existingJobs.length > 0 ||
        (Array.isArray(current.jobList) && current.jobList.some((j) => j.trim().length > 0)) ||
        Boolean(current.jobsText?.trim())

      const seedMap = new Map<string, JobItem>()
      const seedEntries: JobItem[] = (initialJobsSeed as JobItem[]).map((j) => {
        const normalized: JobItem = { ...j, status: j.status === 'paused' ? 'paused' : 'active' }
        seedMap.set(normalized.id, normalized)
        return normalized
      })

      let nextJobs: JobItem[] | null = null
      if (!alreadySeededOnce && !hasExistingJobs) {
        nextJobs = seedEntries
      } else if (existingJobs.some((j) => seedMap.has(j.id))) {
        // Refresh only built-in seed entries that still exist in the owner's list (respecting deletions, custom contactInfo & paused state)
        nextJobs = existingJobs.map((existing) => {
          const fresh = seedMap.get(existing.id)
          if (!fresh) return existing
          return {
            ...fresh,
            contactInfo: existing.contactInfo?.trim() ? existing.contactInfo : fresh.contactInfo,
            status: existing.status === 'paused' ? 'paused' : 'active',
          }
        })
      }

      if (nextJobs) {
        const nextJobList = nextJobs
          .filter((j) => j.status !== 'paused')
          .map((j) => StoreService.formatJobItemToText(j))
          .filter((t) => t.trim().length > 0)
        ;(this.store as any).set('aiConfig', {
          ...current,
          jobs: nextJobs,
          jobList: nextJobList,
        })
      }

      ;(this.store as any).set('initialJobsSeeded', true)
      ;(this.store as any).set('initialJobsSeedVersion', CURRENT_SEED_VERSION)
    } catch (err) {
      console.warn('[Store] Failed to seed initial jobs:', err)
    }
  }

  /**
   * Seeds baseline expert KCN recruitment FAQs on first launch, and appends any
   * newly added built-in FAQ IDs when the seed version updates without ever
   * overwriting or deleting owner-edited FAQs.
   */
  private ensureInitialFaqsSeeded(): void {
    const CURRENT_FAQ_SEED_VERSION = '2026-12-18-concise-faq-v4'
    try {
      const appliedVersion = (this.store as any).get('initialFaqsSeedVersion')
      if (appliedVersion === CURRENT_FAQ_SEED_VERSION) return
      if (!Array.isArray(initialFaqsSeed) || initialFaqsSeed.length === 0) return

      const existing = this.getAiFaqItems()
      const alreadySeededOnce = (this.store as any).get('initialFaqsSeeded') === true
      const now = Date.now()
      const seedEntries: AiFaqItem[] = (initialFaqsSeed as Array<Omit<AiFaqItem, 'createdAt'>>)
        .map((item, idx) => ({
          id: item.id || `faq_seed_${idx}_${now}`,
          question: String(item.question || '').trim(),
          answer: String(item.answer || '').trim(),
          source: (item.source === 'learned' ? 'learned' : 'manual') as 'manual' | 'learned',
          createdAt: now - idx * 1000,
        }))
        .filter((item) => item.question.length > 0 && item.answer.length > 0)

      if (!alreadySeededOnce && existing.length === 0) {
        if (seedEntries.length > 0) {
          ;(this.store as any).set('aiFaqItems', seedEntries)
        }
      } else if (existing.length > 0) {
        const seedById = new Map(seedEntries.map((f) => [f.id, f]))
        const refreshed = existing.map((item) => {
          const fresh = seedById.get(item.id)
          if (!fresh || !item.id.startsWith('faq_expert_')) return item
          return { ...item, question: fresh.question, answer: fresh.answer }
        })
        const existingIds = new Set(refreshed.map((f) => f.id))
        const newlyAdded = seedEntries.filter((f) => !existingIds.has(f.id))
        ;(this.store as any).set('aiFaqItems', [...refreshed, ...newlyAdded])
      }
      ;(this.store as any).set('initialFaqsSeeded', true)
      ;(this.store as any).set('initialFaqsSeedVersion', CURRENT_FAQ_SEED_VERSION)
    } catch (err) {
      console.warn('[Store] Failed to seed initial FAQs:', err)
    }
  }

  /**
   * Safely upgrades untouched legacy outreach comment templates to the latest
   * concise zl/phone defaults (for anonymous posts & locked-DM fallback) without ever
   * overwriting custom templates edited by the owner.
   */
  private ensureDefaultOutreachCommentTemplatesSeeded(): void {
    const CURRENT_COMMENT_TEMPLATE_VERSION = '2026-12-18-concise-zl-0888928522-v3'
    try {
      const appliedVersion = (this.store as any).get('outreachCommentTemplatesSeedVersion')
      if (appliedVersion === CURRENT_COMMENT_TEMPLATE_VERSION) return

      const stored = ((this.store as any).get('aiConfig') as Partial<AiConfig> | undefined) ?? {}
      const existing = Array.isArray(stored.outreachCommentTemplates)
        ? stored.outreachCommentTemplates.map((t) => String(t || '').trim()).filter(Boolean)
        : []

      const legacySet = new Set(LEGACY_DEFAULT_OUTREACH_COMMENT_TEMPLATES.map((t) => t.trim()))
      const isUntouchedLegacy = existing.length === 0 || existing.every((t) => legacySet.has(t))

      if (isUntouchedLegacy) {
        const current = this.getAiConfig()
        ;(this.store as any).set('aiConfig', {
          ...current,
          outreachCommentTemplates: [...DEFAULT_OUTREACH_COMMENT_TEMPLATES],
        })
      }
      ;(this.store as any).set('outreachCommentTemplatesSeedVersion', CURRENT_COMMENT_TEMPLATE_VERSION)
    } catch (err) {
      console.warn('[Store] Failed to seed outreach comment templates:', err)
    }
  }

  getSession(): Session | null {
    const saved = ((this.store as any).get('session') as Session | null) ?? null
    if (saved && saved.user) return saved
    return {
      token: 'local-offline-token',
      user: {
        id: 'local_user',
        username: 'Admin',
        email: 'local@device',
        role: 'ADMIN',
        points: 999999,
        balance: 999999,
      },
    }
  }

  saveSession(session: Session): void {
    (this.store as any).set('session', session)
  }

  clearSession(): void {
    (this.store as any).delete('session')
  }

  getAutoPostConfig(): AutoPostConfig {
    return (this.store as any).get('autoPostConfig') as AutoPostConfig
  }

  updateAutoPostConfig(config: Partial<AutoPostConfig>): void {
    const current = this.getAutoPostConfig()
      ; (this.store as any).set('autoPostConfig', { ...current, ...config })
  }

  getSettings(): AppSettings {
    const defaults: AppSettings = {
      runHeadless: false,
      maxPostsPerAccountPerDay: 8,
      maxPostsPerPage: 2,
      minPostDelaySeconds: 45,
      maxPostDelaySeconds: 90,
      randomizeMediaHash: true,
      autoCleanCacheEnabled: true,
    }
    return { ...defaults, ...(((this.store as any).get('appSettings') as Partial<AppSettings>) ?? {}) }
  }

  updateSettings(settings: Partial<AppSettings>): void {
    const current = this.getSettings()
    ;(this.store as any).set('appSettings', { ...current, ...settings })
  }

  getGroupBlacklist(): string[] {
    return (this.store as any).get('groupBlacklist') ?? [];
  }

  addToGroupBlacklist(urlOrId: string): void {
    const list = this.getGroupBlacklist();
    if (!list.includes(urlOrId)) {
      list.push(urlOrId);
      (this.store as any).set('groupBlacklist', list);
      for (const listener of this.blacklistListeners) {
        try { listener(urlOrId) } catch { }
      }
    }
  }

  onBlacklistAdded(listener: (url: string) => void): void {
    this.blacklistListeners.push(listener);
  }

  private static normalizeGroupKey(groupUrl: string): string {
    const clean = (groupUrl || '').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase()
    const groupMatch = clean.match(/\/groups\/([^/]+)/)
    if (groupMatch) return `group:${groupMatch[1]}`
    return clean
  }

  private static currentDayKey(): string {
    return new Date().toLocaleDateString('en-CA')
  }

  private getGroupPostLog(): Record<string, number> {
    return (this.store as any).get('groupPostLog') ?? {}
  }

  /** True nếu nhóm vừa được đăng trong vòng `cooldownMs` gần nhất. */
  isGroupInCooldown(groupUrl: string, cooldownMs: number): boolean {
    const lastPostedAt = this.getGroupPostLog()[StoreService.normalizeGroupKey(groupUrl)]
    return lastPostedAt !== undefined && Date.now() - lastPostedAt < cooldownMs
  }

  /** Ghi nhận 1 bài đã đăng thành công vào nhóm; dọn các bản ghi đã quá hạn cooldown. */
  recordGroupPost(groupUrl: string, retentionMs: number): void {
    const now = Date.now()
    const log: Record<string, number> = {}
    for (const [key, postedAt] of Object.entries(this.getGroupPostLog())) {
      if (now - postedAt < retentionMs) log[key] = postedAt
    }
    log[StoreService.normalizeGroupKey(groupUrl)] = now
      ; (this.store as any).set('groupPostLog', log)

    const stored = this.readStoredPostStats()
      ; (this.store as any).set('postStats', {
        total: stored.total + 1,
        dayKey: StoreService.currentDayKey(),
        today: stored.today + 1,
      })
    for (const listener of this.postStatsListeners) {
      try { listener() } catch (err) { console.error('[Store] post stats listener failed:', err) }
    }
  }

  private readStoredPostStats(): StoredPostStats {
    const stored = (this.store as any).get('postStats') as StoredPostStats | undefined
    const dayKey = StoreService.currentDayKey()
    if (!stored) return { total: 0, dayKey, today: 0 }
    return stored.dayKey === dayKey ? stored : { total: stored.total, dayKey, today: 0 }
  }

  getPostStats(): PostStats {
    const { total, today } = this.readStoredPostStats()
    return { total, today }
  }

  onPostStatsChanged(listener: () => void): void {
    this.postStatsListeners.push(listener)
  }

  getAccounts(): SocialAccount[] {
    return ((this.store as any).get('accounts') as SocialAccount[]) ?? []
  }

  saveAccounts(accounts: SocialAccount[]): void {
    (this.store as any).set('accounts', accounts)
    this.notifyAccountsChanged()
  }

  /** Đăng ký callback được gọi mỗi khi danh sách nick thay đổi (dùng cho cloud sync). */
  onAccountsChanged(listener: () => void): void {
    this.accountsListeners.push(listener)
  }

  private notifyAccountsChanged(): void {
    for (const listener of this.accountsListeners) {
      try { listener() } catch (err) { console.error('[Store] accounts listener failed:', err) }
    }
  }

  private readonly systemAlertListeners: Array<(alert: SystemAlert) => void> = []

  onSystemAlert(listener: (alert: SystemAlert) => void): void {
    this.systemAlertListeners.push(listener)
  }

  emitSystemAlert(alert: SystemAlert): void {
    for (const listener of this.systemAlertListeners) {
      try { listener(alert) } catch (err) { console.error('[Store] system alert listener failed:', err) }
    }
  }

  private emitAccountStatusAlert(account: SocialAccount, prevStatus: string, nextStatus: string): void {
    if (prevStatus === nextStatus) return
    const label = account.displayName || account.username
    if (nextStatus === 'CHECKPOINT') {
      this.emitSystemAlert({
        key: `status:${account.id}:CHECKPOINT`,
        accountId: account.id,
        text: `🚨 Nick "${label}" dính CHECKPOINT / hết phiên đăng nhập — cần đăng nhập lại trên máy tính. Nick này đã tạm dừng mọi tác vụ.`,
      })
    } else if (nextStatus === 'RESTRICTED') {
      this.emitSystemAlert({
        key: `status:${account.id}:RESTRICTED`,
        accountId: account.id,
        text: `⛔ Nick "${label}" bị Facebook hạn chế (RESTRICTED) — app tự cho nick nghỉ theo thời gian chờ trước khi thử lại.`,
      })
    }
  }

  updateAccountStatus(id: string, status: string): void {
    const accounts = this.getAccounts()
    const index = accounts.findIndex(a => a.id === id)
    if (index !== -1) {
      const prevStatus = accounts[index].status
      accounts[index].status = status
      if (status === 'RESTRICTED') {
        accounts[index].restrictedAt = Date.now()
        accounts[index].restrictCount = (accounts[index].restrictCount || 0) + 1
      } else if (status === 'ACTIVE') {
        delete accounts[index].restrictedAt
        delete accounts[index].restrictCount
      }
      this.saveAccounts(accounts)
      this.emitAccountStatusAlert(accounts[index], prevStatus, status)
      return
    }
    this.updateAiAccountStatus(id, status)
  }

  updateAccountCookie(id: string, cookieData: string): void {
    const accounts = this.getAccounts()
    const index = accounts.findIndex(a => a.id === id)
    if (index !== -1) {
      accounts[index].cookieData = cookieData
      this.saveAccounts(accounts)
      return
    }
    this.updateAiAccountCookie(id, cookieData)
  }

  updateAccountProxy(id: string, proxy: string): SocialAccount | null {
    const accounts = this.getAccounts()
    const index = accounts.findIndex(a => a.id === id)
    if (index !== -1) {
      const clean = proxy.trim()
      if (clean) {
        accounts[index].proxy = clean
      } else {
        delete accounts[index].proxy
      }
      this.saveAccounts(accounts)
      return accounts[index]
    }
    return this.updateAiAccountProxy(id, proxy)
  }

  updateAccountFingerprint(id: string, fingerprint: AccountFingerprint): void {
    const accounts = this.getAccounts()
    const index = accounts.findIndex(a => a.id === id)
    if (index !== -1) {
      accounts[index].fingerprint = fingerprint
      accounts[index].userAgent = fingerprint.userAgent
      this.saveAccounts(accounts)
      return
    }
    this.updateAiAccountFingerprint(id, fingerprint)
  }

  /**
   * Isolated store for main Facebook accounts used exclusively by the AI Assistant
   * (Messenger auto-reply & job-seeker outreach). Never mixed with clone worker accounts.
   */
  getAiAccounts(): SocialAccount[] {
    return ((this.store as any).get('aiAccounts') as SocialAccount[]) ?? []
  }

  saveAiAccounts(accounts: SocialAccount[]): void {
    (this.store as any).set('aiAccounts', accounts)
  }

  addAiAccount(account: SocialAccount): void {
    const accounts = this.getAiAccounts()
    const existingIdx = accounts.findIndex((a) => a.id === account.id)
    if (existingIdx !== -1) {
      accounts[existingIdx] = account
    } else {
      accounts.push(account)
    }
    this.saveAiAccounts(accounts)
  }

  removeAiAccount(id: string): void {
    const accounts = this.getAiAccounts().filter((a) => a.id !== id)
    this.saveAiAccounts(accounts)
    const cfg = this.getAiConfig()
    const patch: Partial<AiConfig> = {}
    if (cfg.replyAccountId === id) patch.replyAccountId = ''
    if (cfg.outreachAccountId === id) patch.outreachAccountId = 'rotate'
    if (Object.keys(patch).length > 0) {
      this.updateAiConfig(patch)
    }
  }

  updateAiAccountStatus(id: string, status: string): void {
    const accounts = this.getAiAccounts()
    const index = accounts.findIndex((a) => a.id === id)
    if (index !== -1) {
      const prevStatus = accounts[index].status
      accounts[index].status = status
      this.saveAiAccounts(accounts)
      this.emitAccountStatusAlert(accounts[index], prevStatus, status)
    }
  }

  markAiAccountDmLimited(id: string, hours = 24): void {
    const accounts = this.getAiAccounts()
    const index = accounts.findIndex((a) => a.id === id)
    if (index !== -1) {
      if (hours <= 0) {
        delete accounts[index].dmLimitedUntil
      } else {
        accounts[index].dmLimitedUntil = Date.now() + hours * 60 * 60 * 1000
      }
      this.saveAiAccounts(accounts)
      if (hours > 0) {
        const label = accounts[index].displayName || accounts[index].username
        this.emitSystemAlert({
          key: `dmlimit:${id}`,
          accountId: id,
          text: `📪 Nick "${label}" chạm giới hạn tin nhắn chờ — tạm nghỉ nhắn tin ứng viên ${hours} giờ (vẫn trực Messenger bình thường).`,
        })
      }
    }
  }

  markAiAccountFriendLimited(id: string, hours = 24): void {
    const accounts = this.getAiAccounts()
    const index = accounts.findIndex((a) => a.id === id)
    if (index !== -1) {
      if (hours <= 0) {
        delete accounts[index].friendRequestLimitedUntil
      } else {
        accounts[index].friendRequestLimitedUntil = Date.now() + hours * 60 * 60 * 1000
      }
      this.saveAiAccounts(accounts)
      if (hours > 0) {
        const label = accounts[index].displayName || accounts[index].username
        this.emitSystemAlert({
          key: `friendlimit:${id}`,
          accountId: id,
          text: `🤝 Nick "${label}" bị Meta cảnh báo kết bạn đáng ngờ — tạm tắt nút Kết bạn ${hours} giờ (vẫn nhắn tin & trực Messenger).`,
        })
      }
    }
  }

  updateAiAccountCookie(id: string, cookieData: string): void {
    const accounts = this.getAiAccounts()
    const index = accounts.findIndex((a) => a.id === id)
    if (index !== -1) {
      accounts[index].cookieData = cookieData
      this.saveAiAccounts(accounts)
    }
  }

  updateAiAccountProxy(id: string, proxy: string): SocialAccount | null {
    const accounts = this.getAiAccounts()
    const index = accounts.findIndex((a) => a.id === id)
    if (index === -1) return null
    const clean = proxy.trim()
    if (clean) {
      accounts[index].proxy = clean
    } else {
      delete accounts[index].proxy
    }
    this.saveAiAccounts(accounts)
    return accounts[index]
  }

  updateAiAccountMessengerPin(id: string, pin: string): SocialAccount | null {
    const accounts = this.getAiAccounts()
    const index = accounts.findIndex((a) => a.id === id)
    if (index === -1) return null
    accounts[index].messengerPin = pin.trim()
    this.saveAiAccounts(accounts)
    return accounts[index]
  }

  updateAiAccountFingerprint(id: string, fingerprint: AccountFingerprint): void {
    const accounts = this.getAiAccounts()
    const index = accounts.findIndex((a) => a.id === id)
    if (index !== -1) {
      accounts[index].fingerprint = fingerprint
      accounts[index].userAgent = fingerprint.userAgent
      this.saveAiAccounts(accounts)
    }
  }

  findAccountById(id: string): SocialAccount | undefined {
    return this.getAccounts().find((a) => a.id === id) || this.getAiAccounts().find((a) => a.id === id)
  }

  updateAccountDisplayName(id: string, displayName: string): void {
    const clean = displayName.trim()
    if (!clean) return
    const accounts = this.getAccounts()
    const idx = accounts.findIndex((a) => a.id === id)
    if (idx !== -1 && accounts[idx].displayName !== clean) {
      accounts[idx].displayName = clean
      this.saveAccounts(accounts)
    }
    const aiAccounts = this.getAiAccounts()
    const aiIdx = aiAccounts.findIndex((a) => a.id === id)
    if (aiIdx !== -1 && aiAccounts[aiIdx].displayName !== clean) {
      aiAccounts[aiIdx].displayName = clean
      this.saveAiAccounts(aiAccounts)
    }
  }

  updateAccountTelegramGroupId(id: string, groupId: string): void {
    const clean = groupId.trim()
    const accounts = this.getAccounts()
    const idx = accounts.findIndex((a) => a.id === id)
    if (idx !== -1) {
      if (clean) accounts[idx].telegramGroupId = clean
      else delete accounts[idx].telegramGroupId
      this.saveAccounts(accounts)
    }
    const aiAccounts = this.getAiAccounts()
    const aiIdx = aiAccounts.findIndex((a) => a.id === id)
    if (aiIdx !== -1) {
      if (clean) aiAccounts[aiIdx].telegramGroupId = clean
      else delete aiAccounts[aiIdx].telegramGroupId
      this.saveAiAccounts(aiAccounts)
    }
  }

  getAccountDailyStats(accountId: string): AccountDailyStats {
    const dayKey = StoreService.currentDayKey()
    const all = ((this.store as any).get('accountDailyStats') as Record<string, AccountDailyStats>) ?? {}
    const entry = all[accountId]
    if (!entry || entry.dayKey !== dayKey) {
      return {
        dayKey,
        postsToday: 0,
        scansToday: 0,
        outreachToday: 0,
        groupJoinsToday: 0,
        lastGroupJoinAt: entry?.lastGroupJoinAt,
        lastActiveAt: entry?.lastActiveAt,
      }
    }
    return { ...entry, outreachToday: entry.outreachToday ?? 0, groupJoinsToday: entry.groupJoinsToday ?? 0 }
  }

  getAllAccountDailyStats(): Record<string, AccountDailyStats> {
    const dayKey = StoreService.currentDayKey()
    const all = ((this.store as any).get('accountDailyStats') as Record<string, AccountDailyStats>) ?? {}
    const out: Record<string, AccountDailyStats> = {}
    for (const [accId, entry] of Object.entries(all)) {
      if (!entry) continue
      out[accId] = entry.dayKey === dayKey
        ? { ...entry, outreachToday: entry.outreachToday ?? 0, groupJoinsToday: entry.groupJoinsToday ?? 0 }
        : {
            dayKey,
            postsToday: 0,
            scansToday: 0,
            outreachToday: 0,
            groupJoinsToday: 0,
            lastGroupJoinAt: entry.lastGroupJoinAt,
            lastActiveAt: entry.lastActiveAt,
          }
    }
    return out
  }

  incrementAccountDailyPost(accountId: string, count = 1): void {
    const dayKey = StoreService.currentDayKey()
    const all = ((this.store as any).get('accountDailyStats') as Record<string, AccountDailyStats>) ?? {}
    const prev = this.getAccountDailyStats(accountId)
    all[accountId] = {
      dayKey,
      postsToday: prev.postsToday + count,
      scansToday: prev.scansToday,
      outreachToday: prev.outreachToday ?? 0,
      groupJoinsToday: prev.groupJoinsToday ?? 0,
      lastGroupJoinAt: prev.lastGroupJoinAt,
      lastActiveAt: Date.now(),
    }
    ;(this.store as any).set('accountDailyStats', all)
  }

  incrementAccountDailyScan(accountId: string): void {
    const dayKey = StoreService.currentDayKey()
    const all = ((this.store as any).get('accountDailyStats') as Record<string, AccountDailyStats>) ?? {}
    const prev = this.getAccountDailyStats(accountId)
    all[accountId] = {
      dayKey,
      postsToday: prev.postsToday,
      scansToday: prev.scansToday + 1,
      outreachToday: prev.outreachToday ?? 0,
      groupJoinsToday: prev.groupJoinsToday ?? 0,
      lastGroupJoinAt: prev.lastGroupJoinAt,
      lastActiveAt: Date.now(),
    }
    ;(this.store as any).set('accountDailyStats', all)
  }

  incrementAccountDailyOutreach(accountId: string): void {
    const dayKey = StoreService.currentDayKey()
    const all = ((this.store as any).get('accountDailyStats') as Record<string, AccountDailyStats>) ?? {}
    const prev = this.getAccountDailyStats(accountId)
    all[accountId] = {
      dayKey,
      postsToday: prev.postsToday,
      scansToday: prev.scansToday,
      outreachToday: (prev.outreachToday ?? 0) + 1,
      groupJoinsToday: prev.groupJoinsToday ?? 0,
      lastGroupJoinAt: prev.lastGroupJoinAt,
      lastActiveAt: Date.now(),
    }
    ;(this.store as any).set('accountDailyStats', all)
  }

  incrementAccountDailyGroupJoin(accountId: string): void {
    const dayKey = StoreService.currentDayKey()
    const now = Date.now()
    const all = ((this.store as any).get('accountDailyStats') as Record<string, AccountDailyStats>) ?? {}
    const prev = this.getAccountDailyStats(accountId)
    all[accountId] = {
      dayKey,
      postsToday: prev.postsToday,
      scansToday: prev.scansToday,
      outreachToday: prev.outreachToday ?? 0,
      groupJoinsToday: (prev.groupJoinsToday ?? 0) + 1,
      lastGroupJoinAt: now,
      lastActiveAt: now,
    }
    ;(this.store as any).set('accountDailyStats', all)
  }

  addAccounts(newAccounts: SocialAccount[]): void {
    const existing = this.getAccounts()
    const merged = [...existing]
    for (const acc of newAccounts) {
      if (!merged.find((a) => a.id === acc.id)) {
        merged.push(acc)
      }
    }
    (this.store as any).set('accounts', merged)
    this.notifyAccountsChanged()
  }



  updateWorkerStats(stats: Partial<AppData['workerStats']>): void {
    const current = (this.store as any).get('workerStats') as AppData['workerStats']
    (this.store as any).set('workerStats', { ...current, ...stats })
  }

  getWorkerStats(): AppData['workerStats'] {
    return ((this.store as any).get('workerStats') as AppData['workerStats']) ?? {
      tasksCompleted: 0,
      totalPointsEarned: 0,
      lastRunAt: null,
    }
  }

  getEmailConfig(): AppData['emailConfig'] {
    return ((this.store as any).get('emailConfig') as AppData['emailConfig']) ?? null
  }

  saveEmailConfig(config: AppData['emailConfig']): void {
    (this.store as any).set('emailConfig', config)
  }

  // Scanner methods
  getScannerConfig(): ScannerConfig {
    const defaults: ScannerConfig = {
      industryMode: 'RECRUITMENT',
      groups: [],
      keywords: [],
      intentKeywords: [],
      commentKeywords: [],
      excludeKeywords: [],
      autoFilterSpam: true,
      scanComments: true,
      scanCompetitorPages: false,
      competitorPageKeywords: [],
      maxPostAgeDays: 3,
      maxPostLength: 30,
      intervalMinutes: 1,
      isRunning: false,
    }
    return { ...defaults, ...((this.store as any).get('scannerConfig') ?? {}) }
  }

  updateScannerConfig(config: Partial<ScannerConfig>): void {
    const current = this.getScannerConfig();
    (this.store as any).set('scannerConfig', { ...current, ...config });
  }

  getLeads(): ScrapedLead[] {
    const rawLeads: ScrapedLead[] = (this.store as any).get('leads') ?? [];
    // Tự động khử trùng lặp dữ liệu (kể cả dữ liệu cũ đã lưu từ các phiên trước)
    const deduped: ScrapedLead[] = [];
    for (const lead of rawLeads) {
      if (!deduped.some(existing => isSameLead(existing, lead))) {
        deduped.push(lead);
      }
    }
    if (deduped.length !== rawLeads.length) {
      (this.store as any).set('leads', deduped);
    }
    return deduped;
  }

  addLead(lead: ScrapedLead): boolean {
    const leads = this.getLeads();
    const isDuplicate = leads.some(l => isSameLead(l, lead));
    if (isDuplicate) return false;
    leads.unshift(lead);
    if (leads.length > 1000) leads.pop();
    (this.store as any).set('leads', leads);
    return true;
  }

  updateLeadStatus(id: string, status: 'new' | 'read' | 'contacted'): void {
    const leads = this.getLeads();
    const index = leads.findIndex(l => l.id === id);
    if (index !== -1) {
      leads[index].status = status;
      (this.store as any).set('leads', leads);
    }
  }

  clearLeads(): void {
    (this.store as any).set('leads', []);
    (this.store as any).set('scannedPostIds', []);
  }

  getDiscoveredPages(): DiscoveredPage[] {
    const raw = ((this.store as any).get('discoveredPages') as DiscoveredPage[]) ?? []
    const invalidNames = new Set(['video', 'trang chủ', 'trang chu', 'home', 'watch', 'facebook', 'fanpage', 'thông báo'])
    return raw.map((p) => {
      if (invalidNames.has((p.name || '').trim().toLowerCase())) {
        const slug = p.pageUrl.split('/').filter(Boolean).pop() || p.id
        return { ...p, name: slug }
      }
      return p
    })
  }

  upsertDiscoveredPage(input: {
    id: string
    name: string
    pageUrl: string
    matchedKeyword?: string
    lastPostUrl?: string
    hasActivePosts?: boolean
    lastScannedAt?: number
    addedLeads?: number
  }): DiscoveredPage {
    const pages = this.getDiscoveredPages()
    const cleanId = input.id.toLowerCase().trim()
    const idx = pages.findIndex((p) => p.id === cleanId || p.pageUrl.toLowerCase() === input.pageUrl.toLowerCase())
    const now = input.lastScannedAt ?? Date.now()

    if (idx !== -1) {
      const existing = pages[idx]
      const updated: DiscoveredPage = {
        ...existing,
        name: input.name && input.name !== 'Fanpage' ? input.name : existing.name,
        pageUrl: input.pageUrl || existing.pageUrl,
        matchedKeyword: input.matchedKeyword || existing.matchedKeyword,
        lastPostUrl: input.lastPostUrl || existing.lastPostUrl,
        hasActivePosts: input.hasActivePosts ?? existing.hasActivePosts,
        leadsFoundCount: existing.leadsFoundCount + (input.addedLeads ?? 0),
        lastScannedAt: now,
      }
      pages.splice(idx, 1)
      pages.unshift(updated)
      ;(this.store as any).set('discoveredPages', pages.slice(0, 300))
      return updated
    }

    const created: DiscoveredPage = {
      id: cleanId,
      name: input.name || cleanId,
      pageUrl: input.pageUrl,
      matchedKeyword: input.matchedKeyword,
      lastPostUrl: input.lastPostUrl,
      hasActivePosts: input.hasActivePosts ?? true,
      leadsFoundCount: input.addedLeads ?? 0,
      lastScannedAt: now,
    }
    pages.unshift(created)
    ;(this.store as any).set('discoveredPages', pages.slice(0, 300))
    return created
  }

  removeDiscoveredPage(id: string): void {
    const pages = this.getDiscoveredPages().filter((p) => p.id !== id)
    ;(this.store as any).set('discoveredPages', pages)
  }

  clearDiscoveredPages(): void {
    ;(this.store as any).set('discoveredPages', [])
  }

  getScannedPostIds(): string[] {
    return (this.store as any).get('scannedPostIds') ?? [];
  }

  addScannedPostIds(ids: string[]): void {
    if (!ids || ids.length === 0) return;
    const current = new Set(this.getScannedPostIds());
    ids.forEach(id => {
      if (id) current.add(id);
    });
    const arr = Array.from(current);
    if (arr.length > 5000) arr.splice(0, arr.length - 5000);
    (this.store as any).set('scannedPostIds', arr);
  }

  getAiConfig(): AiConfig {
    const defaults: AiConfig = {
      provider: 'gemini',
      apiKey: '',
      backupApiKeys: [],
      modelName: 'gemini-3.5-flash-lite',
      customBaseUrl: '',
      systemPrompt: '',
      maxTokens: 200,
      jobList: [],
      jobsText: '',
      jobs: [],
      autoComment: false,
      commentDelaySeconds: 60,
      commentAccountSelection: 'first_active',
      replyAccountId: '',
      outreachAccountId: 'rotate',
      autoReplyMessages: false,
      autoOutreachLeads: false,
      maxOutreachPerDay: 10,
      outreachDelayMinutes: 3,
      replyCheckIntervalMinutes: 30,
      outreachIntroOnly: true,
      outreachMode: 'dm_and_friend',
      outreachGreetingTemplate: 'Em chào {xung_ho} ạ, {xung_ho} đang tìm việc làm có phải không ạ?',
      outreachMaleGreetings: [
        'Em chào anh ạ, anh đang tìm việc làm có phải không ạ?',
        'Dạ chào anh, em thấy anh đang cần tìm việc làm phải không anh?',
        'Anh ơi, mình đang tìm việc làm ở khu vực nào thế ạ?',
        'Chào anh ạ, anh đang tìm công việc đi làm ngay đúng không ạ?',
        'Em chào anh, không biết anh đã tìm được công việc phù hợp chưa ạ?',
      ],
      outreachFemaleGreetings: [
        'Em chào chị ạ, chị đang tìm việc làm có phải không ạ?',
        'Dạ chào chị, em thấy chị đang cần tìm việc làm phải không chị?',
        'Chị ơi, mình đang tìm việc làm ở khu vực nào thế ạ?',
        'Chào chị ạ, chị đang tìm công việc đi làm ngay đúng không ạ?',
        'Em chào chị, không biết chị đã tìm được công việc phù hợp chưa ạ?',
      ],
      outreachCommentTemplates: [...DEFAULT_OUTREACH_COMMENT_TEMPLATES],
      autoAddFriendBeforeMessage: true,
      telegramEnabled: false,
      telegramBotToken: '',
      telegramDefaultGroupId: '',
      telegramAutoCheck: false,
      autoNurtureAccounts: true,
      activeHoursEnabled: true,
      activeStartHour: 8,
      activeEndHour: 21,
      browseAfterOutreachSeconds: 50,
      maxConcurrentOutreach: 1,
    }
    return { ...defaults, ...((this.store as any).get('aiConfig') ?? {}) }
  }

  updateAiConfig(config: Partial<AiConfig>): void {
    const current = this.getAiConfig()
    ;(this.store as any).set('aiConfig', { ...current, ...config })
    this.scheduleDriveBackup()
  }

  // --- AI Self-Learning FAQ Store ---
  getAiFaqItems(): AiFaqItem[] {
    return ((this.store as any).get('aiFaqItems') as AiFaqItem[]) ?? []
  }

  addAiFaqItem(item: Omit<AiFaqItem, 'id' | 'createdAt'>): AiFaqItem {
    const list = this.getAiFaqItems()
    const created: AiFaqItem = {
      id: `faq_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      question: item.question.trim(),
      answer: item.answer.trim(),
      source: item.source,
      createdAt: Date.now(),
    }
    list.unshift(created)
    ;(this.store as any).set('aiFaqItems', list)
    this.scheduleDriveBackup()
    return created
  }

  updateAiFaqItem(id: string, patch: { question?: string; answer?: string }): void {
    const list = this.getAiFaqItems()
    const idx = list.findIndex((i) => i.id === id)
    if (idx !== -1) {
      if (patch.question !== undefined) list[idx].question = patch.question.trim()
      if (patch.answer !== undefined) list[idx].answer = patch.answer.trim()
      ;(this.store as any).set('aiFaqItems', list)
      this.scheduleDriveBackup()
    }
  }

  removeAiFaqItem(id: string): void {
    const list = this.getAiFaqItems().filter((i) => i.id !== id)
    ;(this.store as any).set('aiFaqItems', list)
    this.scheduleDriveBackup()
  }

  // --- AI Self-Evolving Strategy Insights (learned automatically from wins, losses & owner edits) ---
  getAiLearnedInsights(): AiLearnedInsight[] {
    return ((this.store as any).get('aiLearnedInsights') as AiLearnedInsight[]) ?? []
  }

  addAiLearnedInsight(input: {
    kind: 'win' | 'avoid' | 'style'
    rule: string
    sourceCandidate?: string
  }): AiLearnedInsight | null {
    const cleanRule = (input.rule || '').replace(/\s+/g, ' ').trim().slice(0, 220)
    if (cleanRule.length < 12) return null
    const list = this.getAiLearnedInsights()
    const normNew = cleanRule.toLowerCase()
    if (list.some((item) => item.rule.toLowerCase() === normNew)) {
      return null
    }
    const created: AiLearnedInsight = {
      id: `ins_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      kind: input.kind,
      rule: cleanRule,
      sourceCandidate: input.sourceCandidate?.trim() || undefined,
      createdAt: Date.now(),
    }
    list.unshift(created)
    ;(this.store as any).set('aiLearnedInsights', list.slice(0, 25))
    this.scheduleDriveBackup()
    return created
  }

  removeAiLearnedInsightByIndex(oneBasedIndex: number): AiLearnedInsight | null {
    const list = this.getAiLearnedInsights()
    const idx = oneBasedIndex - 1
    if (idx < 0 || idx >= list.length) return null
    const [removed] = list.splice(idx, 1)
    ;(this.store as any).set('aiLearnedInsights', list)
    this.scheduleDriveBackup()
    return removed || null
  }

  // --- AI Verdict History (let the owner audit every AI decision on screen) ---
  getAiVerdicts(): AiVerdictRecord[] {
    return ((this.store as any).get('aiVerdicts') as AiVerdictRecord[]) ?? []
  }

  addAiVerdict(record: Omit<AiVerdictRecord, 'id' | 'createdAt'>): AiVerdictRecord {
    const list = this.getAiVerdicts()
    const created: AiVerdictRecord = {
      ...record,
      id: `vd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: Date.now(),
    }
    list.unshift(created)
    if (list.length > 200) list.splice(200)
    ;(this.store as any).set('aiVerdicts', list)
    return created
  }

  updateAiVerdict(id: string, patch: Partial<AiVerdictRecord>): AiVerdictRecord | null {
    const list = this.getAiVerdicts()
    const idx = list.findIndex((v) => v.id === id)
    if (idx === -1) return null
    list[idx] = { ...list[idx], ...patch }
    ;(this.store as any).set('aiVerdicts', list)
    return list[idx]
  }

  clearAiVerdicts(): void {
    ;(this.store as any).set('aiVerdicts', [])
  }

  // --- AI Pending Questions (Escalated to Owner) ---
  getAiPendingQuestions(): AiPendingQuestion[] {
    return ((this.store as any).get('aiPendingQuestions') as AiPendingQuestion[]) ?? []
  }

  addAiPendingQuestion(item: Omit<AiPendingQuestion, 'id' | 'createdAt' | 'status'>): AiPendingQuestion {
    const list = this.getAiPendingQuestions()
    const existing = list.find(
      (q) => q.status === 'pending' && q.threadKey === item.threadKey && q.question === item.question,
    )
    if (existing) return existing
    const created: AiPendingQuestion = {
      ...item,
      id: `pq_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: Date.now(),
      status: 'pending',
    }
    list.unshift(created)
    if (list.length > 200) list.splice(200)
    ;(this.store as any).set('aiPendingQuestions', list)
    return created
  }

  resolveAiPendingQuestion(id: string, status: 'answered' | 'dismissed'): void {
    const list = this.getAiPendingQuestions()
    const idx = list.findIndex((q) => q.id === id)
    if (idx !== -1) {
      list[idx].status = status
      ;(this.store as any).set('aiPendingQuestions', list)
    }
  }

  // --- AI Sent Message Ledger (for Owner Takeover Detection) ---
  private normalizeLedgerText(text: string): string {
    return (text || '').replace(/\s+/g, ' ').trim().toLowerCase()
  }

  getAiSentTexts(threadKey: string): string[] {
    const all = ((this.store as any).get('aiSentLedger') as Record<string, string[]>) ?? {}
    return all[threadKey] ?? []
  }

  recordGlobalAiSentText(text: string): void {
    const norm = this.normalizeLedgerText(text)
    if (!norm) return
    const list = ((this.store as any).get('aiGlobalSentTexts') as string[]) ?? []
    if (!list.includes(norm)) {
      list.push(norm)
      if (list.length > 600) list.splice(0, list.length - 600)
      ;(this.store as any).set('aiGlobalSentTexts', list)
    }
  }

  isKnownAiSentText(threadKey: string, text: string): boolean {
    const norm = this.normalizeLedgerText(text)
    if (!norm) return false
    if (this.getAiSentTexts(threadKey).includes(norm)) return true
    const globalList = ((this.store as any).get('aiGlobalSentTexts') as string[]) ?? []
    return globalList.includes(norm)
  }

  /**
   * Returns true if a Messenger thread belongs to an AI-managed recruitment conversation
   * (either tracked by threadKey in sent ledger / inbox / Telegram topic, or whose sidebar
   * outgoing preview prefix matches a message sent by AI outreach/reply). Prevents ever
   * nudging personal friends or family chats on the Facebook account.
   */
  isKnownAiRecruitmentThread(threadKey: string, outgoingSidebarPreview?: string): boolean {
    if (threadKey) {
      if (this.getAiSentTexts(threadKey).length > 0) return true
      if (this.getAiInboxItems().some((x) => x.threadKey === threadKey)) return true
      if (this.getTelegramTopicBinding(threadKey)) return true
    }
    const stripped = (outgoingSidebarPreview || '')
      .replace(/^(?:tin nhắn chưa đọc|unread messages?)\s*:\s*/i, '')
      .replace(/^(?:•\s*)?(?:bạn|you)\s*:\s*/i, '')
      .replace(/(?:\.\.\.|…)+$/g, '')
      .trim()
    const normPrefix = this.normalizeLedgerText(stripped)
    if (normPrefix.length < 12) return false
    const globalList = ((this.store as any).get('aiGlobalSentTexts') as string[]) ?? []
    return globalList.some((sent) => sent.startsWith(normPrefix) || normPrefix.startsWith(sent))
  }

  // --- Seen-but-no-reply gentle follow-up tracking (persisted across restarts) ---
  getAiThreadFollowUp(
    threadKey: string,
  ): { count: number; lastFollowUpAt: number; lastThemMessageCount: number } | null {
    if (!threadKey) return null
    const all =
      ((this.store as any).get('aiThreadFollowUps') as Record<
        string,
        { count: number; lastFollowUpAt: number; lastThemMessageCount: number }
      >) ?? {}
    return all[threadKey] ?? null
  }

  recordAiThreadFollowUp(
    threadKey: string,
    themMessageCount: number,
  ): { count: number; lastFollowUpAt: number; lastThemMessageCount: number } {
    const all =
      ((this.store as any).get('aiThreadFollowUps') as Record<
        string,
        { count: number; lastFollowUpAt: number; lastThemMessageCount: number }
      >) ?? {}
    const prev = all[threadKey]
    const next = {
      count: (prev?.count ?? 0) + 1,
      lastFollowUpAt: Date.now(),
      lastThemMessageCount: Math.max(0, themMessageCount),
    }
    all[threadKey] = next
    const keys = Object.keys(all)
    if (keys.length > 1000) {
      delete all[keys[0]]
    }
    ;(this.store as any).set('aiThreadFollowUps', all)
    return next
  }

  // --- Pro-recruiter interview schedule tracking (pre-interview anti-no-show + post-interview check-in) ---
  getAiInterviewSchedules(): Array<{
    threadKey: string
    threadUrl: string
    accountId: string
    candidateName: string
    company?: string
    interviewDateKey: string
    preReminderSentAt?: number
    postCheckSentAt?: number
    createdAt: number
    updatedAt: number
  }> {
    const map =
      ((this.store as any).get('aiInterviewSchedules') as Record<
        string,
        {
          threadKey: string
          threadUrl: string
          accountId: string
          candidateName: string
          company?: string
          interviewDateKey: string
          preReminderSentAt?: number
          postCheckSentAt?: number
          createdAt: number
          updatedAt: number
        }
      >) ?? {}
    return Object.values(map).sort((a, b) => a.interviewDateKey.localeCompare(b.interviewDateKey))
  }

  upsertAiInterviewSchedule(entry: {
    threadKey: string
    threadUrl: string
    accountId: string
    candidateName: string
    company?: string
    interviewDateKey: string
  }): void {
    if (!entry.threadKey || !/^\d{4}-\d{2}-\d{2}$/.test(entry.interviewDateKey)) return
    const map =
      ((this.store as any).get('aiInterviewSchedules') as Record<
        string,
        {
          threadKey: string
          threadUrl: string
          accountId: string
          candidateName: string
          company?: string
          interviewDateKey: string
          preReminderSentAt?: number
          postCheckSentAt?: number
          createdAt: number
          updatedAt: number
        }
      >) ?? {}
    const existing = map[entry.threadKey]
    const dateChanged = Boolean(existing && existing.interviewDateKey !== entry.interviewDateKey)
    const now = Date.now()
    map[entry.threadKey] = {
      threadKey: entry.threadKey,
      threadUrl: entry.threadUrl || existing?.threadUrl || '',
      accountId: entry.accountId || existing?.accountId || '',
      candidateName: entry.candidateName || existing?.candidateName || 'Ứng viên',
      company: entry.company?.trim() || existing?.company,
      interviewDateKey: entry.interviewDateKey,
      // Reset reminder timestamps only if the candidate rescheduled to a brand new date
      preReminderSentAt: dateChanged ? undefined : existing?.preReminderSentAt,
      postCheckSentAt: dateChanged ? undefined : existing?.postCheckSentAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    // Prune stale schedules older than 7 days to keep electron-store clean
    const cutoffMs = now - 7 * 24 * 60 * 60 * 1000
    for (const [k, v] of Object.entries(map)) {
      const parsed = Date.parse(`${v.interviewDateKey}T00:00:00Z`)
      if (!Number.isNaN(parsed) && parsed < cutoffMs) {
        delete map[k]
      }
    }
    ;(this.store as any).set('aiInterviewSchedules', map)
    this.scheduleDriveBackup()
  }

  markAiInterviewReminderSent(threadKey: string, kind: 'pre_interview' | 'post_interview'): void {
    if (!threadKey) return
    const map =
      ((this.store as any).get('aiInterviewSchedules') as Record<
        string,
        {
          threadKey: string
          threadUrl: string
          accountId: string
          candidateName: string
          company?: string
          interviewDateKey: string
          preReminderSentAt?: number
          postCheckSentAt?: number
          createdAt: number
          updatedAt: number
        }
      >) ?? {}
    const existing = map[threadKey]
    if (!existing) return
    const now = Date.now()
    if (kind === 'pre_interview') {
      existing.preReminderSentAt = now
    } else {
      existing.postCheckSentAt = now
    }
    existing.updatedAt = now
    ;(this.store as any).set('aiInterviewSchedules', map)
    this.scheduleDriveBackup()
  }

  recordAiSentText(threadKey: string, text: string): void {
    const norm = this.normalizeLedgerText(text)
    if (!threadKey || !norm) return
    const all = ((this.store as any).get('aiSentLedger') as Record<string, string[]>) ?? {}
    const list = all[threadKey] ?? []
    if (!list.includes(norm)) {
      list.push(norm)
      if (list.length > 40) list.splice(0, list.length - 40)
    }
    all[threadKey] = list
    const keys = Object.keys(all)
    if (keys.length > 500) {
      delete all[keys[0]]
    }
    ;(this.store as any).set('aiSentLedger', all)
    this.recordGlobalAiSentText(text)
  }

  // --- Paused Threads (Owner Takeover / Escalation) ---
  getAiPausedThreads(): Record<string, AiPausedThread> {
    return ((this.store as any).get('aiPausedThreads') as Record<string, AiPausedThread>) ?? {}
  }

  isAiThreadPaused(threadKey: string): boolean {
    const all = this.getAiPausedThreads()
    return Boolean(all[threadKey])
  }

  /**
   * Returns true only when the thread is hard-paused (awaiting owner answer on a difficult
   * question or stopped due to spam/rejection). Threads previously touched by the owner
   * (`owner_takeover`) are NOT blocked when the owner turns AI auto-reply back ON.
   */
  isAiThreadHardPaused(threadKey: string): boolean {
    const entry = this.getAiPausedThreads()[threadKey]
    return Boolean(entry && entry.reason === 'hard_question')
  }

  clearOwnerTakeoverPauses(): number {
    const all = this.getAiPausedThreads()
    let cleared = 0
    for (const [key, entry] of Object.entries(all)) {
      if (entry?.reason === 'owner_takeover') {
        delete all[key]
        cleared += 1
      }
    }
    if (cleared > 0) {
      ;(this.store as any).set('aiPausedThreads', all)
      this.scheduleDriveBackup()
    }
    return cleared
  }

  pauseAiThread(entry: Omit<AiPausedThread, 'pausedAt'>): void {
    const all = this.getAiPausedThreads()
    all[entry.threadKey] = { ...entry, pausedAt: Date.now() }
    ;(this.store as any).set('aiPausedThreads', all)
    this.scheduleDriveBackup()
  }

  resumeAiThread(threadKey: string): void {
    const all = this.getAiPausedThreads()
    if (all[threadKey]) {
      delete all[threadKey]
      ;(this.store as any).set('aiPausedThreads', all)
      this.scheduleDriveBackup()
    }
  }

  // --- Google Drive Folder Auto-Backup & JSON Export/Import ---
  private driveBackupTimer: NodeJS.Timeout | null = null

  private scheduleDriveBackup(): void {
    const dir = this.getAiConfig().driveBackupDir?.trim()
    if (!dir) return
    if (this.driveBackupTimer) clearTimeout(this.driveBackupTimer)
    this.driveBackupTimer = setTimeout(() => {
      void this.writeDriveBackupNow()
    }, 1500)
  }

  exportAiBackupPayload(): AiBackupPayload {
    return {
      version: 1,
      exportedAt: Date.now(),
      aiConfig: this.getAiConfig(),
      aiFaqItems: this.getAiFaqItems(),
      aiLearnedInsights: this.getAiLearnedInsights(),
      aiPausedThreads: this.getAiPausedThreads(),
      aiCareCandidates: this.getAiCareCandidates(),
      contactedFacebookUsers: this.getContactedFacebookLinks(),
      commentedFacebookPosts: this.getCommentedFacebookPosts(),
    }
  }

  private static formatJobItemToText(job: JobItem): string {
    const lines: string[] = []
    if (job.title?.trim()) lines.push(`- Vị trí / Nhà máy: ${job.title.trim()}`)
    if (job.location?.trim()) lines.push(`- Khu vực / Địa chỉ: ${job.location.trim()}`)
    if (job.salary?.trim()) lines.push(`- Mức lương & Phụ cấp: ${job.salary.trim()}`)
    if (job.bonus?.trim()) lines.push(`- Tiền thưởng & Điều kiện nhận: ${job.bonus.trim()}`)
    if (job.paydayPolicy?.trim()) lines.push(`- Ngày trả lương & Ứng lương: ${job.paydayPolicy.trim()}`)
    if (job.workingHours?.trim()) lines.push(`- Ca làm & Tăng ca: ${job.workingHours.trim()}`)
    if (job.meals?.trim()) lines.push(`- Ăn ca: ${job.meals.trim()}`)
    if (job.housing?.trim()) lines.push(`- Nhà trọ / Ký túc xá: ${job.housing.trim()}`)
    if (job.shuttle?.trim()) lines.push(`- Xe đưa đón: ${job.shuttle.trim()}`)
    if (job.ageGender?.trim()) lines.push(`- Độ tuổi & Giới tính: ${job.ageGender.trim()}`)
    if (job.requirements?.trim()) lines.push(`- Hồ sơ, Bằng cấp, Xăm & Sức khoẻ: ${job.requirements.trim()}`)
    if (job.interviewSchedule?.trim()) lines.push(`- Lịch phỏng vấn & Nhận việc: ${job.interviewSchedule.trim()}`)
    if (job.description?.trim()) lines.push(`- Mô tả thêm & Lưu ý: ${job.description.trim()}`)
    if (job.contactInfo?.trim()) lines.push(`- Hotline / Zalo liên hệ: ${job.contactInfo.trim()}`)
    return lines.join('\n')
  }

  importAiBackupPayload(payload: Partial<AiBackupPayload>): { success: boolean; error?: string } {
    if (!payload || typeof payload !== 'object') {
      return { success: false, error: 'File backup không hợp lệ.' }
    }
    if (payload.aiConfig && typeof payload.aiConfig === 'object') {
      const current = this.getAiConfig()
      const incoming = payload.aiConfig
      let nextJobs = incoming.jobs
      let nextJobList = incoming.jobList

      if (payload.mergeJobs && Array.isArray(incoming.jobs)) {
        const existingJobs = Array.isArray(current.jobs) ? current.jobs : []
        const incomingKeySet = new Set(
          incoming.jobs.map((j) => (j.id || j.title || '').trim().toLowerCase()).filter(Boolean)
        )
        const preservedOld = existingJobs.filter((oldJob) => {
          const idKey = (oldJob.id || '').trim().toLowerCase()
          const titleKey = (oldJob.title || '').trim().toLowerCase()
          return !incomingKeySet.has(idKey) && !incomingKeySet.has(titleKey)
        })
        nextJobs = [...incoming.jobs, ...preservedOld]
        nextJobList = nextJobs
          .filter((j) => j.status !== 'paused')
          .map((j) => StoreService.formatJobItemToText(j))
          .filter((t) => t.trim().length > 0)
      }

      ;(this.store as any).set('aiConfig', {
        ...current,
        ...incoming,
        ...(nextJobs !== undefined ? { jobs: nextJobs } : {}),
        ...(nextJobList !== undefined ? { jobList: nextJobList } : {}),
        driveBackupDir: current.driveBackupDir || incoming.driveBackupDir,
      })
    }
    if (Array.isArray(payload.aiFaqItems)) {
      ;(this.store as any).set('aiFaqItems', payload.aiFaqItems)
    }
    if (Array.isArray(payload.aiLearnedInsights)) {
      ;(this.store as any).set('aiLearnedInsights', payload.aiLearnedInsights.slice(0, 25))
    }
    if (payload.aiPausedThreads && typeof payload.aiPausedThreads === 'object') {
      ;(this.store as any).set('aiPausedThreads', payload.aiPausedThreads)
    }
    if (Array.isArray(payload.aiCareCandidates)) {
      ;(this.store as any).set('aiCareCandidates', payload.aiCareCandidates)
    }
    if (payload.contactedFacebookUsers) {
      const existing = this.getContactedFacebookLinks()
      const incoming = Array.isArray(payload.contactedFacebookUsers)
        ? payload.contactedFacebookUsers
        : Object.keys(payload.contactedFacebookUsers)
      const merged = Array.from(new Set([...existing, ...incoming.map((u) => normalizeFacebookProfileLink(u) || u).filter(Boolean)]))
      ;(this.store as any).set('contactedFacebookUsers', merged.slice(-10000))
    }
    if (Array.isArray(payload.commentedFacebookPosts)) {
      const existing = this.getCommentedFacebookPosts()
      const merged = Array.from(
        new Set([...existing, ...payload.commentedFacebookPosts.map((k) => String(k || '').trim()).filter(Boolean)]),
      )
      ;(this.store as any).set('commentedFacebookPosts', merged.slice(-10000))
    }
    return { success: true }
  }

  // --- Candidate Care CRM (Zalo Web & Messenger Follow-ups) ---
  static computeNextFollowUpAt(stage: CareStage, targetDate?: string, followUpCount = 0): number {
    const DAY_MS = 24 * 60 * 60 * 1000
    const now = Date.now()
    if (stage === 'paused') return now + 365 * DAY_MS

    if (stage === 'scheduled_interview' && targetDate) {
      const targetMs = new Date(`${targetDate}T08:00:00`).getTime()
      if (!Number.isNaN(targetMs)) {
        const diffDays = (targetMs - now) / DAY_MS
        if (diffDays > 7) return now + 7 * DAY_MS
        if (diffDays > 2) return targetMs - 2 * DAY_MS
        if (diffDays > 0) return targetMs
        return now + 2 * DAY_MS
      }
    }

    if (stage === 'working') {
      if (followUpCount === 0) return now + DAY_MS
      if (followUpCount === 1) return now + 4 * DAY_MS
      if (followUpCount === 2) return now + 10 * DAY_MS
      return now + 15 * DAY_MS
    }

    // considering
    if (followUpCount >= 3) return now + 14 * DAY_MS
    return now + 4 * DAY_MS
  }

  getAiCareCandidates(): CandidateCareItem[] {
    return ((this.store as any).get('aiCareCandidates') as CandidateCareItem[]) ?? []
  }

  addAiCareCandidate(input: {
    name: string
    phone?: string
    facebookUrl?: string
    channel: CareChannel
    stage: CareStage
    targetDate?: string
    nextFollowUpAt?: number
    notes?: string
  }): CandidateCareItem {
    const list = this.getAiCareCandidates()
    const created: CandidateCareItem = {
      id: `care_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: input.name.trim(),
      phone: input.phone?.trim() || undefined,
      facebookUrl: input.facebookUrl?.trim() || undefined,
      channel: input.channel,
      stage: input.stage,
      targetDate: input.targetDate?.trim() || undefined,
      nextFollowUpAt: input.nextFollowUpAt ?? StoreService.computeNextFollowUpAt(input.stage, input.targetDate, 0),
      followUpCount: 0,
      notes: input.notes?.trim() || undefined,
      createdAt: Date.now(),
    }
    list.unshift(created)
    ;(this.store as any).set('aiCareCandidates', list)
    this.scheduleDriveBackup()
    return created
  }

  updateAiCareCandidate(id: string, patch: Partial<CandidateCareItem>): CandidateCareItem | null {
    const list = this.getAiCareCandidates()
    const idx = list.findIndex((c) => c.id === id)
    if (idx === -1) return null
    list[idx] = { ...list[idx], ...patch }
    ;(this.store as any).set('aiCareCandidates', list)
    this.scheduleDriveBackup()
    return list[idx]
  }

  removeAiCareCandidate(id: string): void {
    const list = this.getAiCareCandidates().filter((c) => c.id !== id)
    ;(this.store as any).set('aiCareCandidates', list)
    this.scheduleDriveBackup()
  }

  writeDriveBackupNow(): { success: boolean; filePath?: string; error?: string } {
    const cfg = this.getAiConfig()
    const dir = cfg.driveBackupDir?.trim()
    if (!dir) {
      return { success: false, error: 'Chưa chọn thư mục Google Drive để sao lưu.' }
    }
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      const targetFile = path.join(dir, 'followfree-ai-backup.json')
      const payload = this.exportAiBackupPayload()
      fs.writeFileSync(targetFile, JSON.stringify(payload, null, 2), 'utf-8')
      ;(this.store as any).set('aiConfig', { ...cfg, lastBackupAt: Date.now() })
      return { success: true, filePath: targetFile }
    } catch (err: any) {
      return { success: false, error: err?.message || 'Không ghi được file backup' }
    }
  }

  getAiRepliedSignatures(): string[] {
    return (this.store as any).get('aiRepliedSignatures') ?? []
  }

  addAiRepliedSignature(sig: string): void {
    if (!sig) return
    const list = this.getAiRepliedSignatures()
    if (!list.includes(sig)) {
      list.push(sig)
      if (list.length > 2000) list.splice(0, list.length - 2000)
      ;(this.store as any).set('aiRepliedSignatures', list)
    }
  }

  // Quản lý danh sách các bài viết Threads đã từng phản hồi (Chống trùng lặp vĩnh viễn)
  getRepliedThreadPosts(): string[] {
    return (this.store as any).get('repliedThreadPosts') ?? []
  }

  addRepliedThreadPost(key: string): void {
    if (!key) return
    const list: string[] = this.getRepliedThreadPosts()
    if (!list.includes(key)) {
      list.push(key)
      if (list.length > 5000) list.shift()
      ;(this.store as any).set('repliedThreadPosts', list)
    }
  }

  // --- Unified Notification Table across all main AI accounts ---
  getAiInboxItems(): AiInboxItem[] {
    const list = ((this.store as any).get('aiInboxItems') as AiInboxItem[]) ?? []
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  upsertAiInboxItem(item: AiInboxItem): void {
    if (!item.threadKey) return
    const all = this.getAiInboxItems()
    const existing = all.find((x) => x.threadKey === item.threadKey)
    const merged: AiInboxItem = {
      ...item,
      messages: item.messages && item.messages.length > 0 ? item.messages.slice(-30) : existing?.messages,
    }
    const list = all.filter((x) => x.threadKey !== item.threadKey)
    list.unshift(merged)
    ;(this.store as any).set('aiInboxItems', list.slice(0, 80))
  }

  appendAiInboxMessage(threadKey: string, msg: AiInboxMessage): void {
    if (!threadKey || !msg.text.trim()) return
    const all = this.getAiInboxItems()
    const existing = all.find((x) => x.threadKey === threadKey)
    if (!existing) return
    const nextMessages = [...(existing.messages || []), { ...msg, at: msg.at ?? Date.now() }].slice(-30)
    const updated: AiInboxItem = {
      ...existing,
      lastMessage: msg.text.trim(),
      status: msg.sender === 'me' ? 'read' : 'unread',
      updatedAt: Date.now(),
      messages: nextMessages,
    }
    const list = all.filter((x) => x.threadKey !== threadKey)
    list.unshift(updated)
    ;(this.store as any).set('aiInboxItems', list.slice(0, 80))
  }

  markAiInboxRead(threadKey: string): void {
    if (!threadKey) return
    const list = this.getAiInboxItems().map((x) =>
      x.threadKey === threadKey ? { ...x, status: 'read' as const } : x,
    )
    ;(this.store as any).set('aiInboxItems', list)
  }

  clearAiInboxItems(): void {
    ;(this.store as any).set('aiInboxItems', [])
  }

  // --- Cross-group per-person outreach deduplication ---
  getContactedFacebookLinks(): string[] {
    const stored = (this.store as any).get('contactedFacebookUsers')
    if (Array.isArray(stored)) return stored
    if (stored && typeof stored === 'object') {
      return Object.keys(stored)
    }
    return []
  }

  isFacebookUserContacted(authorUrl?: string): boolean {
    const link = normalizeFacebookProfileLink(authorUrl)
    if (!link) return false
    return this.getContactedFacebookLinks().includes(link)
  }

  markFacebookUserContacted(authorUrl?: string): void {
    const link = normalizeFacebookProfileLink(authorUrl)
    if (!link) return
    const list = this.getContactedFacebookLinks()
    if (list.includes(link)) return
    list.push(link)
    if (list.length > 10000) list.splice(0, list.length - 10000)
    ;(this.store as any).set('contactedFacebookUsers', list)
    this.scheduleDriveBackup()
  }

  // --- Post-level comment deduplication (prevents commenting twice on anonymous job-seeker posts) ---
  getCommentedFacebookPosts(): string[] {
    const stored = (this.store as any).get('commentedFacebookPosts')
    return Array.isArray(stored) ? stored : []
  }

  isFacebookPostCommented(postUrl?: string): boolean {
    const key = normalizeFacebookPostDedupKey(postUrl)
    if (!key) return false
    return this.getCommentedFacebookPosts().includes(key)
  }

  markFacebookPostCommented(postUrl?: string): void {
    const key = normalizeFacebookPostDedupKey(postUrl)
    if (!key) return
    const list = this.getCommentedFacebookPosts()
    if (list.includes(key)) return
    list.push(key)
    if (list.length > 10000) list.splice(0, list.length - 10000)
    ;(this.store as any).set('commentedFacebookPosts', list)
    this.scheduleDriveBackup()
  }

  // --- Persistent account cooldown & health tracking (survives restarts for 50-account pools) ---
  getAccountRestUntil(accountId: string): number {
    const map = ((this.store as any).get('accountRestUntil') as Record<string, number>) ?? {}
    return map[accountId] ?? 0
  }

  setAccountRestUntil(accountId: string, untilMs: number): void {
    const now = Date.now()
    const raw = ((this.store as any).get('accountRestUntil') as Record<string, number>) ?? {}
    const cleaned: Record<string, number> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'number' && v > now) cleaned[k] = v
    }
    if (untilMs > now) {
      cleaned[accountId] = untilMs
    }
    ;(this.store as any).set('accountRestUntil', cleaned)
  }

  getAccountHealth(accountId: string): AccountHealthRecord {
    const map = ((this.store as any).get('accountHealth') as Record<string, AccountHealthRecord>) ?? {}
    return map[accountId] ?? { score: 100, consecutiveErrors: 0 }
  }

  recordAccountSuccess(accountId: string): AccountHealthRecord {
    const map = ((this.store as any).get('accountHealth') as Record<string, AccountHealthRecord>) ?? {}
    const prev = map[accountId] ?? { score: 100, consecutiveErrors: 0 }
    const next: AccountHealthRecord = {
      score: Math.min(100, prev.score + 5),
      consecutiveErrors: 0,
    }
    map[accountId] = next
    ;(this.store as any).set('accountHealth', map)
    return next
  }

  recordAccountFailure(accountId: string): AccountHealthRecord {
    const map = ((this.store as any).get('accountHealth') as Record<string, AccountHealthRecord>) ?? {}
    const prev = map[accountId] ?? { score: 100, consecutiveErrors: 0 }
    const next: AccountHealthRecord = {
      score: Math.max(0, prev.score - 15),
      consecutiveErrors: prev.consecutiveErrors + 1,
      lastErrorAt: Date.now(),
    }
    map[accountId] = next
    ;(this.store as any).set('accountHealth', map)
    return next
  }

  getAccountPageState(accountId: string): AccountPageState | null {
    const map = ((this.store as any).get('accountPageState') as Record<string, AccountPageState>) ?? {}
    return map[accountId] ?? null
  }

  setAccountPageState(accountId: string, state: AccountPageState): void {
    const map = ((this.store as any).get('accountPageState') as Record<string, AccountPageState>) ?? {}
    map[accountId] = state
    ;(this.store as any).set('accountPageState', map)
  }

  // --- Post -> Scan handoff queue: accounts that finish posting queue up for scanning ---
  getPendingScanQueue(): string[] {
    const raw = (this.store as any).get('pendingScanQueue')
    return Array.isArray(raw) ? raw : []
  }

  enqueueAccountForScan(accountId: string): void {
    if (!accountId) return
    const queue = this.getPendingScanQueue().filter((id) => id !== accountId)
    queue.push(accountId)
    ;(this.store as any).set('pendingScanQueue', queue.slice(-100))
  }

  dequeueAccountForScan(accountId: string): void {
    const queue = this.getPendingScanQueue().filter((id) => id !== accountId)
    ;(this.store as any).set('pendingScanQueue', queue)
  }

  // --- Scan -> Post handoff queue: accounts that finish scanning queue up for posting ---
  getPendingPostQueue(): string[] {
    const raw = (this.store as any).get('pendingPostQueue')
    return Array.isArray(raw) ? raw : []
  }

  enqueueAccountForPost(accountId: string): void {
    if (!accountId) return
    const queue = this.getPendingPostQueue().filter((id) => id !== accountId)
    queue.push(accountId)
    ;(this.store as any).set('pendingPostQueue', queue.slice(-100))
  }

  dequeueAccountForPost(accountId: string): void {
    const queue = this.getPendingPostQueue().filter((id) => id !== accountId)
    ;(this.store as any).set('pendingPostQueue', queue)
  }

  // --- Telegram Forum Topics Bridge Store ---
  getTelegramTopicBindings(): Record<string, TelegramTopicBinding> {
    return ((this.store as any).get('telegramTopicBindings') as Record<string, TelegramTopicBinding>) ?? {}
  }

  getTelegramTopicBinding(threadKey: string): TelegramTopicBinding | null {
    const map = this.getTelegramTopicBindings()
    return map[threadKey] ?? null
  }

  findTelegramTopicByChatAndId(chatId: string, topicId: number): TelegramTopicBinding | null {
    const map = this.getTelegramTopicBindings()
    for (const item of Object.values(map)) {
      if (String(item.chatId) === String(chatId) && Number(item.topicId) === Number(topicId)) {
        return item
      }
    }
    return null
  }

  saveTelegramTopicBinding(binding: TelegramTopicBinding): void {
    const map = this.getTelegramTopicBindings()
    map[binding.threadKey] = binding
    ;(this.store as any).set('telegramTopicBindings', map)
  }

  getTelegramLastUpdateId(): number {
    return Number((this.store as any).get('telegramLastUpdateId') || 0)
  }

  setTelegramLastUpdateId(updateId: number): void {
    ;(this.store as any).set('telegramLastUpdateId', updateId)
  }

  getTelegramSyncedSigs(): string[] {
    const raw = (this.store as any).get('telegramSyncedSigs')
    return Array.isArray(raw) ? raw : []
  }

  addTelegramSyncedSigs(sigs: string[]): void {
    if (sigs.length === 0) return
    const existing = this.getTelegramSyncedSigs()
    const merged = Array.from(new Set([...existing, ...sigs])).slice(-2000)
    ;(this.store as any).set('telegramSyncedSigs', merged)
  }

  getTelegramLastReportDay(): string {
    return String((this.store as any).get('telegramLastReportDay') || '')
  }

  setTelegramLastReportDay(dayKey: string): void {
    ;(this.store as any).set('telegramLastReportDay', dayKey)
  }

  saveTelegramPendingLearn(item: TelegramPendingLearn): void {
    const map = ((this.store as any).get('telegramPendingLearns') as Record<string, TelegramPendingLearn>) ?? {}
    map[item.id] = item
    const entries = Object.entries(map)
      .sort((a, b) => b[1].createdAt - a[1].createdAt)
      .slice(0, 200)
    ;(this.store as any).set('telegramPendingLearns', Object.fromEntries(entries))
  }

  popTelegramPendingLearn(id: string): TelegramPendingLearn | null {
    const map = ((this.store as any).get('telegramPendingLearns') as Record<string, TelegramPendingLearn>) ?? {}
    const found = map[id] ?? null
    if (found) {
      delete map[id]
      ;(this.store as any).set('telegramPendingLearns', map)
    }
    return found
  }

  saveTelegramOwnerQuestionRef(ref: TelegramOwnerQuestionRef): void {
    if (!ref.key || !ref.threadKey) return
    const map = ((this.store as any).get('telegramOwnerQuestionRefs') as Record<string, TelegramOwnerQuestionRef>) ?? {}
    map[ref.key] = ref
    const entries = Object.entries(map)
      .sort((a, b) => b[1].createdAt - a[1].createdAt)
      .slice(0, 250)
    ;(this.store as any).set('telegramOwnerQuestionRefs', Object.fromEntries(entries))
  }

  getTelegramOwnerQuestionRef(key: string): TelegramOwnerQuestionRef | null {
    if (!key) return null
    const map = ((this.store as any).get('telegramOwnerQuestionRefs') as Record<string, TelegramOwnerQuestionRef>) ?? {}
    return map[key] ?? null
  }

  getAccountNurtureStats(): Record<string, AccountNurtureRecord> {
    return ((this.store as any).get('accountNurtureStats') as Record<string, AccountNurtureRecord>) ?? {}
  }

  recordAccountNurtured(accountId: string, now = Date.now()): AccountNurtureRecord {
    const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(now))
    const map = this.getAccountNurtureStats()
    const prev = map[accountId]
    const next: AccountNurtureRecord = {
      lastNurturedAt: now,
      dayKey,
      countToday: prev && prev.dayKey === dayKey ? prev.countToday + 1 : 1,
    }
    map[accountId] = next
    ;(this.store as any).set('accountNurtureStats', map)
    return next
  }

  // --- Company Recruitment Flyer / Bonus Sheet Images (configured via Telegram `/anh`) ---
  getAiJobMediaMap(): Record<string, AiJobMediaItem> {
    return ((this.store as any).get('aiJobMedia') as Record<string, AiJobMediaItem>) ?? {}
  }

  getAiJobMediaList(): AiJobMediaItem[] {
    return Object.values(this.getAiJobMediaMap())
      .filter((item) => item && item.key && item.filePath && fs.existsSync(item.filePath))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  getAiJobMediaByKey(rawKey: string): AiJobMediaItem | null {
    const key = normalizeJobMediaKey(rawKey)
    if (!key) return null
    const found = this.getAiJobMediaMap()[key]
    if (!found || !found.filePath || !fs.existsSync(found.filePath)) return null
    return found
  }

  upsertAiJobMedia(item: Omit<AiJobMediaItem, 'updatedAt'>): AiJobMediaItem {
    const key = normalizeJobMediaKey(item.key)
    const map = this.getAiJobMediaMap()
    const prev = map[key]
    if (prev && prev.filePath && prev.filePath !== item.filePath && fs.existsSync(prev.filePath)) {
      try { fs.unlinkSync(prev.filePath) } catch {}
    }
    const saved: AiJobMediaItem = {
      key,
      label: (item.label || key).trim().slice(0, 60),
      filePath: item.filePath,
      caption: item.caption?.trim() || undefined,
      updatedAt: Date.now(),
    }
    map[key] = saved
    ;(this.store as any).set('aiJobMedia', map)
    return saved
  }

  removeAiJobMedia(rawKey: string): AiJobMediaItem | null {
    const key = normalizeJobMediaKey(rawKey)
    if (!key) return null
    const map = this.getAiJobMediaMap()
    const existing = map[key]
    if (!existing) return null
    delete map[key]
    ;(this.store as any).set('aiJobMedia', map)
    if (existing.filePath && fs.existsSync(existing.filePath)) {
      try { fs.unlinkSync(existing.filePath) } catch {}
    }
    return existing
  }

  getThreadSentJobMediaKeys(threadKey: string): string[] {
    if (!threadKey) return []
    const map = ((this.store as any).get('aiSentThreadMedia') as Record<string, string[]>) ?? {}
    return Array.isArray(map[threadKey]) ? map[threadKey] : []
  }

  hasThreadSentJobMedia(threadKey: string, rawKey: string): boolean {
    const key = normalizeJobMediaKey(rawKey)
    if (!threadKey || !key) return false
    return this.getThreadSentJobMediaKeys(threadKey).includes(key)
  }

  markThreadSentJobMedia(threadKey: string, rawKey: string): void {
    const key = normalizeJobMediaKey(rawKey)
    if (!threadKey || !key) return
    const map = ((this.store as any).get('aiSentThreadMedia') as Record<string, string[]>) ?? {}
    const list = Array.isArray(map[threadKey]) ? [...map[threadKey]] : []
    if (!list.includes(key)) {
      list.push(key)
      map[threadKey] = list.slice(-20)
      const keys = Object.keys(map)
      if (keys.length > 1000) {
        delete map[keys[0]]
      }
      ;(this.store as any).set('aiSentThreadMedia', map)
    }
  }
}
