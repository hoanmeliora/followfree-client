import { createHash } from 'crypto'
import type { BrowserContext, Page } from 'playwright'
import { AiService } from './ai.service'
import { StoreService, type SocialAccount } from './store.service'
import type { TelegramBridgeService } from './telegram-bridge.service'
import {
  humanClick,
  humanIdleMicroAction,
  humanSendMessage,
  humanSendMessengerImage,
  humanSwitchThreadPause,
  isWithinConfiguredHours,
  normalizeThreadKey,
  randomInt,
  sleep,
} from './messenger/human-browser.utils'
import {
  captureLatestIncomingImages,
  checkLoginScreen,
  countUnreadMessengerBadges,
  detectOwnFacebookName,
  evaluateInterviewFollowUpAction,
  isOutgoingPreviewText,
  looksLikeRecruitmentText,
  readActiveChatPanel,
  recoverMessengerHistory,
  scanAllInboxSidebarThreads,
  scanDeeperOutgoingFollowUpThreads,
  scanMessageRequestThreads,
  scanUnreadSidebarThreads,
  selectHumanPriorityThreads,
  shouldFollowUpSeenThread,
  switchToAllInboxTab,
  switchToUnreadTab,
  type CapturedChatImage,
  type SidebarThreadPreview,
} from './messenger/messenger-dom.helpers'
import { MessengerWatchService } from './messenger/messenger-watch.service'
import { AiOutreachRunner } from './messenger/outreach.runner'
import { AccountNurtureService, type NurtureStatusSummary } from './nurturing/account-nurture.service'

type PushEvent = (channel: string, data: unknown) => void
type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>

/**
 * Builds a context-aware deduplication signature for the latest incoming candidate turn.
 * Includes the immediately preceding outgoing ("me") message plus the entire trailing
 * contiguous block of incoming ("them") messages, so short repeated answers like
 * "Dạ vâng" / "Ok ạ" / "Có ạ" after a NEW question from AI are never swallowed.
 */
export function buildReplyMessageSignature(
  threadKey: string,
  messages: ReadonlyArray<{ sender: 'me' | 'them'; text: string }>,
): string {
  const trailingThem: string[] = []
  let prevMe = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    const norm = (msg.text || '').replace(/\s+/g, ' ').trim()
    if (!norm) continue
    if (msg.sender === 'them') {
      trailingThem.unshift(norm)
    } else {
      prevMe = norm.slice(0, 160)
      break
    }
  }
  const themBlock = trailingThem.slice(-4).join('\n')
  return createHash('sha1').update(`${threadKey}|${prevMe}|${themBlock}`).digest('hex').slice(0, 16)
}

export const HOT_ACCOUNT_WINDOW_MS = 12 * 60 * 1000

/**
 * Picks all eligible active AI Facebook accounts to check during one reply cycle.
 * In "auto" mode, prioritizes "hot" accounts (accounts with recent candidate activity
 * within HOT_ACCOUNT_WINDOW_MS) first, then fairly rotates the remaining idle accounts
 * so active conversations get fast follow-up without starving other accounts.
 */
export function pickReplyAccountsForCycle<
  T extends { id: string; platform?: string; status?: string },
>(params: {
  accounts: readonly T[]
  replyAccountId?: string
  rotationIndex: number
  isBusy: (accountId: string) => boolean
  isWatching: (accountId: string) => boolean
  hotAccountTimestamps?: Readonly<Record<string, number>>
  now?: number
}): { targets: T[]; nextRotationIndex: number } {
  const activeFb = params.accounts.filter(
    (a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE',
  )
  if (activeFb.length === 0) return { targets: [], nextRotationIndex: params.rotationIndex }

  const specificId = (params.replyAccountId || '').trim()
  if (specificId && specificId !== 'auto') {
    const exact = activeFb.find((a) => a.id === specificId)
    if (exact) {
      const ready = !params.isBusy(exact.id) && !params.isWatching(exact.id)
      return { targets: ready ? [exact] : [], nextRotationIndex: params.rotationIndex }
    }
  }

  const available = activeFb.filter((a) => !params.isBusy(a.id) && !params.isWatching(a.id))
  if (available.length === 0) return { targets: [], nextRotationIndex: params.rotationIndex }

  const now = params.now ?? Date.now()
  const hotMap = params.hotAccountTimestamps ?? {}
  const hotAccounts: T[] = []
  const coldAccounts: T[] = []

  for (const acc of available) {
    const lastHotAt = hotMap[acc.id] ?? 0
    if (lastHotAt > 0 && now - lastHotAt <= HOT_ACCOUNT_WINDOW_MS) {
      hotAccounts.push(acc)
    } else {
      coldAccounts.push(acc)
    }
  }

  hotAccounts.sort((a, b) => (hotMap[b.id] ?? 0) - (hotMap[a.id] ?? 0))

  if (coldAccounts.length === 0) {
    return { targets: hotAccounts, nextRotationIndex: params.rotationIndex }
  }

  const start = ((params.rotationIndex % coldAccounts.length) + coldAccounts.length) % coldAccounts.length
  const rotatedCold = [...coldAccounts.slice(start), ...coldAccounts.slice(0, start)]
  return {
    targets: [...hotAccounts, ...rotatedCold],
    nextRotationIndex: (start + 1) % coldAccounts.length,
  }
}

/**
 * Decides whether the browser window should stay open in "live hold" mode to keep
 * replying in real time before switching to the next account:
 * - While a recently chatted candidate is ONLINE (or actively typing): stay open
 *   up to 3 minutes of silence so active back-and-forth conversations finish smoothly.
 * - As soon as all candidates are OFFLINE (and nobody is typing) or 3 minutes pass
 *   with no new messages: exit immediately so the bot switches to the next account.
 */
export function shouldContinueLiveMessengerHold(params: {
  isAutoReplyActive: boolean
  isRunning: boolean
  hasActivityInSession: boolean
  sessionElapsedMs: number
  idleSinceLastActivityMs: number
  repliedCount: number
  totalActiveAccounts: number
  hasOtherHotAccounts?: boolean
  isCandidateOnline: boolean
  isCandidateTyping?: boolean
}): {
  stayOpen: boolean
  idleLimitMs: number
  maxSessionMs: number
  maxReplies: number
  reason: 'online_hold' | 'typing_hold' | 'offline_switch' | 'idle_timeout' | 'safety_cap' | 'inactive'
} {
  const idleLimitMs = params.isCandidateOnline ? 3 * 60_000 : 0
  // High safety ceiling only to prevent infinite loop if an external bot keeps spamming
  const maxSessionMs = 45 * 60_000
  const maxReplies = 60

  if (!params.isAutoReplyActive || !params.isRunning || !params.hasActivityInSession) {
    return { stayOpen: false, idleLimitMs, maxSessionMs, maxReplies, reason: 'inactive' }
  }
  if (params.sessionElapsedMs >= maxSessionMs || params.repliedCount >= maxReplies) {
    return { stayOpen: false, idleLimitMs, maxSessionMs, maxReplies, reason: 'safety_cap' }
  }
  if (params.isCandidateTyping) {
    return { stayOpen: true, idleLimitMs: 3 * 60_000, maxSessionMs, maxReplies, reason: 'typing_hold' }
  }
  if (!params.isCandidateOnline) {
    return { stayOpen: false, idleLimitMs: 0, maxSessionMs, maxReplies, reason: 'offline_switch' }
  }
  if (params.idleSinceLastActivityMs >= idleLimitMs) {
    return { stayOpen: false, idleLimitMs, maxSessionMs, maxReplies, reason: 'idle_timeout' }
  }
  return { stayOpen: true, idleLimitMs, maxSessionMs, maxReplies, reason: 'online_hold' }
}

/**
 * Computes an adaptive rest delay between Messenger check cycles:
 * - Hot (just chatted with candidates): short 1.5–2.5m check-back so active leads never wait 30m.
 * - Quiet (no incoming messages): gradually backs off (3.5m -> 7m -> 13m -> configuredMaxMinutes)
 *   to stay natural and leave quiet windows for background account nurturing.
 */
export function computeAdaptiveReplyDelayMs(params: {
  hadActivityInCycle: boolean
  consecutiveQuietCycles: number
  configuredMaxMinutes: number
  autoReplyMessages: boolean
  jitterFactor?: number
}): number {
  const maxMins = Math.max(1, Math.min(120, Math.floor(params.configuredMaxMinutes || 30)))
  const maxMs = maxMins * 60_000
  const factor = params.jitterFactor ?? 0.9 + Math.random() * 0.2

  if (!params.autoReplyMessages) {
    return Math.max(30_000, Math.round(maxMs * factor))
  }

  if (params.hadActivityInCycle) {
    const hotBaseMs = Math.min(maxMs, 2 * 60_000)
    return Math.max(45_000, Math.round(hotBaseMs * factor))
  }

  const quietLadderMins = [3.5, 7, 13, maxMins]
  const stepIdx = Math.min(Math.max(0, params.consecutiveQuietCycles - 1), quietLadderMins.length - 1)
  const targetMins = Math.min(maxMins, quietLadderMins[stepIdx])
  return Math.max(45_000, Math.round(targetMins * 60_000 * factor))
}

export class AiMessengerService {
  private replyRunning = false
  private replyBusy = false
  private replyTimer: NodeJS.Timeout | null = null
  private replyNextRunAt = 0
  private replyRotationIndex = 0

  private notifyCheckRunning = false
  private notifyCheckTimer: NodeJS.Timeout | null = null

  private outreachRunning = false
  private outreachBusy = false
  private outreachTimer: NodeJS.Timeout | null = null
  private replyOffHoursLogged = false
  private outreachOffHoursLogged = false
  private recentLogs: Array<{ time: string; message: string }> = []
  private telegramBridge: TelegramBridgeService | null = null
  private readonly cleanCheckedRecentPreviews = new Map<string, string>()
  private readonly recentFollowUpProbeAt = new Map<string, number>()
  private readonly hotAccountTimestamps = new Map<string, number>()
  private consecutiveQuietCycles = 0

  private readonly watchService: MessengerWatchService
  private readonly outreachRunner: AiOutreachRunner
  private readonly nurtureService: AccountNurtureService

  constructor(
    private readonly store: StoreService,
    private readonly aiService: AiService,
    private readonly createManagedSession: CreateManagedSession,
    private readonly isProfileBusy: (accountId: string) => boolean,
    private readonly pushEvent: PushEvent,
    private readonly getActiveProfileCount: () => number = () => 0,
  ) {
    this.watchService = new MessengerWatchService(
      this.store,
      this.createManagedSession,
      this.isProfileBusy,
      this.pushEvent,
      (msg) => this.log(msg),
    )
    this.outreachRunner = new AiOutreachRunner(
      this.store,
      this.aiService,
      this.createManagedSession,
      this.isProfileBusy,
      (accountId) => this.watchService.isWatching(accountId),
      () => this.outreachRunning,
      () => this.stopOutreach(),
      this.pushEvent,
      (msg) => this.log(msg),
      (accountId) => this.handleOutreachSent(accountId),
    )
    this.nurtureService = new AccountNurtureService(
      this.store,
      this.createManagedSession,
      this.isProfileBusy,
      (accountId) => this.watchService.isWatching(accountId),
      this.getActiveProfileCount,
      (msg) => this.log(msg),
      () => this.isMessagingPriorityActive(),
      (accountId) => this.isAccountHotForMessaging(accountId),
    )
  }

  /** Returns true while Messenger live-reply or outreach holds priority over background account nurturing. */
  private isMessagingPriorityActive(): boolean {
    if (this.replyBusy || this.outreachBusy) return true
    if (this.replyRunning && this.store.getAiConfig().autoReplyMessages) {
      // If any main account had live candidate chat within the last 5 minutes, keep priority for messaging
      const now = Date.now()
      for (const ts of this.hotAccountTimestamps.values()) {
        if (now - ts < 5 * 60_000) return true
      }
      // Also defer nurturing while there are freshly unread candidate threads waiting for AI reply
      const hasFreshUnread = this.store.getAiInboxItems().some(
        (item) =>
          item.status === 'unread' &&
          now - item.updatedAt < 15 * 60_000 &&
          !this.store.isAiThreadHardPaused(item.threadKey),
      )
      if (hasFreshUnread) return true
    }
    return false
  }

  private isAccountHotForMessaging(accountId: string): boolean {
    const lastHotAt = this.hotAccountTimestamps.get(accountId) ?? 0
    return lastHotAt > 0 && Date.now() - lastHotAt <= HOT_ACCOUNT_WINDOW_MS
  }

  private getHotAccountTimestampRecord(): Record<string, number> {
    const now = Date.now()
    const record: Record<string, number> = {}
    for (const [id, ts] of this.hotAccountTimestamps.entries()) {
      if (now - ts <= HOT_ACCOUNT_WINDOW_MS) {
        record[id] = ts
      } else {
        this.hotAccountTimestamps.delete(id)
      }
    }
    return record
  }

  setTelegramBridge(bridge: TelegramBridgeService): void {
    this.telegramBridge = bridge
    this.watchService.setTelegramBridge(bridge)
  }

  isRunning(): boolean {
    return this.replyRunning || this.outreachRunning
  }

  getStatus(): {
    running: boolean
    busy: boolean
    replyRunning: boolean
    replyBusy: boolean
    outreachRunning: boolean
    outreachBusy: boolean
    autoReplyMessages: boolean
    logs: Array<{ time: string; message: string }>
  } {
    return {
      running: this.isRunning(),
      busy: this.replyBusy || this.outreachBusy,
      replyRunning: this.replyRunning,
      replyBusy: this.replyBusy,
      outreachRunning: this.outreachRunning,
      outreachBusy: this.outreachBusy,
      autoReplyMessages: Boolean(this.store.getAiConfig().autoReplyMessages),
      logs: this.recentLogs,
    }
  }

  private log(message: string): void {
    const time = new Date().toLocaleTimeString('vi-VN')
    console.log(`[AI-Messenger] ${message}`)
    const entry = { time, message }
    this.recentLogs = [entry, ...this.recentLogs].slice(0, 80)
    this.pushEvent('ai:log', entry)
  }

  private validateAiSetup(): { ok: boolean; error?: string } {
    const config = this.store.getAiConfig()
    const provider = config.provider || 'gemini'
    if ((provider === 'gemini' || provider === 'openai') && !config.apiKey?.trim()) {
      return { ok: false, error: 'Chưa nhập API Key! Vui lòng nhập Gemini/OpenAI API Key hoặc chọn AI Tự Host.' }
    }
    if (provider === 'custom' && !config.customBaseUrl?.trim()) {
      return { ok: false, error: 'Chưa nhập URL Server AI tự host (vd: http://127.0.0.1:11434/v1)!' }
    }
    const fbAccounts = this.store
      .getAiAccounts()
      .filter((a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE')
    if (fbAccounts.length === 0) {
      return { ok: false, error: 'Chưa có tài khoản Facebook chính ACTIVE nào trong kho AI!' }
    }
    return { ok: true }
  }

  startReply(): { success: boolean; error?: string } {
    const config = this.store.getAiConfig()
    if (config.autoReplyMessages) {
      const check = this.validateAiSetup()
      if (!check.ok) return { success: false, error: check.error }
      const hasJobs = (config.jobList || []).some((j) => j.trim().length > 0) || Boolean(config.jobsText?.trim())
      const hasFaqs = this.store.getAiFaqItems().length > 0
      if (!hasJobs && !hasFaqs) {
        return { success: false, error: 'Chế độ AI tự trả lời cần có ít nhất 1 công việc hoặc mẫu FAQ để trả lời!' }
      }
      this.store.clearOwnerTakeoverPauses()
    } else {
      const fbAccounts = this.store
        .getAiAccounts()
        .filter((a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE')
      if (fbAccounts.length === 0) {
        return { success: false, error: 'Chưa có tài khoản Facebook chính ACTIVE nào trong kho AI!' }
      }
    }
    if (this.replyRunning) return { success: true }
    this.replyRunning = true
    this.pushEvent('ai:status', this.getStatus())
    this.log(
      config.autoReplyMessages
        ? '💬 Đã bật AI Trực & Tự Động Trả Lời Tin Nhắn Messenger'
        : '👀 Đã bật Trực Messenger (chỉ gom tin mới về App & Telegram, AI không tự trả lời)',
    )
    this.scheduleReply(1000)
    return { success: true }
  }

  stopReply(): void {
    this.replyRunning = false
    if (this.replyTimer) {
      clearTimeout(this.replyTimer)
      this.replyTimer = null
    }
    this.pushEvent('ai:status', this.getStatus())
    this.log('⏹️ Đã dừng AI Trực Messenger')
  }

  setAutoReplyFromRemote(enabled: boolean): {
    success: boolean
    error?: string
    replyRunning: boolean
    autoReplyMessages: boolean
  } {
    if (enabled) {
      const check = this.validateAiSetup()
      if (!check.ok) {
        return {
          success: false,
          error: check.error,
          replyRunning: this.replyRunning,
          autoReplyMessages: Boolean(this.store.getAiConfig().autoReplyMessages),
        }
      }
      const config = this.store.getAiConfig()
      const hasJobs = (config.jobList || []).some((j) => j.trim().length > 0) || Boolean(config.jobsText?.trim())
      const hasFaqs = this.store.getAiFaqItems().length > 0
      if (!hasJobs && !hasFaqs) {
        return {
          success: false,
          error: 'Chế độ AI tự trả lời cần có ít nhất 1 công việc hoặc mẫu FAQ!',
          replyRunning: this.replyRunning,
          autoReplyMessages: Boolean(config.autoReplyMessages),
        }
      }
      this.store.updateAiConfig({ autoReplyMessages: true, telegramAutoCheck: false })
      this.store.clearOwnerTakeoverPauses()
      this.stopNotifyOnlyCheck()
      if (!this.replyRunning) {
        const started = this.startReply()
        if (!started.success) {
          return {
            success: false,
            error: started.error,
            replyRunning: this.replyRunning,
            autoReplyMessages: true,
          }
        }
      } else {
        this.log('🤖 [Telegram] Đã BẬT chế độ AI tự động trả lời tin nhắn ứng viên.')
      }
      this.pushEvent('ai:data_updated', {})
      this.pushEvent('ai:status', this.getStatus())
      return { success: true, replyRunning: this.replyRunning, autoReplyMessages: true }
    }

    this.store.updateAiConfig({ autoReplyMessages: false })
    this.log('⚪ [Telegram] Đã TẮT chế độ AI tự động trả lời tin nhắn (chỉ trực & báo tin mới).')
    this.pushEvent('ai:data_updated', {})
    this.pushEvent('ai:status', this.getStatus())
    return { success: true, replyRunning: this.replyRunning, autoReplyMessages: false }
  }

  startOutreach(): { success: boolean; error?: string } {
    const check = this.validateAiSetup()
    if (!check.ok) return { success: false, error: check.error }
    if (this.outreachRunning) return { success: true }
    this.outreachRunning = true
    this.pushEvent('ai:status', this.getStatus())
    this.log('🎯 Đã bật AI Tìm & Nhắn Tin Ứng Viên Mới')
    this.scheduleOutreach(1000)
    return { success: true }
  }

  stopOutreach(): void {
    this.outreachRunning = false
    if (this.outreachTimer) {
      clearTimeout(this.outreachTimer)
      this.outreachTimer = null
    }
    this.pushEvent('ai:status', this.getStatus())
    this.log('⏹️ Đã dừng AI Tìm & Nhắn Tin Ứng Viên')
  }

  onNewLead(): void {
    const config = this.store.getAiConfig()
    if (!this.outreachRunning || !isWithinConfiguredHours(config)) return
    if (!this.outreachBusy) this.scheduleOutreach(0)
  }

  start(): { success: boolean; error?: string } {
    const config = this.store.getAiConfig()
    if (!config.autoReplyMessages && !config.autoOutreachLeads) {
      return { success: false, error: 'Hãy bật ít nhất 1 chế độ: Trực Messenger hoặc Tìm & Nhắn Ứng Viên!' }
    }
    if (config.autoReplyMessages) {
      const r = this.startReply()
      if (!r.success) return r
    }
    if (config.autoOutreachLeads) {
      const o = this.startOutreach()
      if (!o.success) return o
    }
    return { success: true }
  }

  /** Dừng các vòng tự động AI trên giao diện (vẫn giữ phiên /watch và cho phép rep từ Telegram). */
  stop(): void {
    if (this.replyRunning) this.stopReply()
    if (this.outreachRunning) this.stopOutreach()
  }

  /** Gọi khi thoát hẳn phần mềm: dừng toàn bộ AI, tự nuôi nick, đóng các phiên /watch và hủy hàng đợi gửi tin. */
  shutdown(): void {
    this.stop()
    this.stopNotifyOnlyCheck()
    this.nurtureService.stop()
    this.watchService.shutdown()
  }

  startNurturing(): void {
    this.nurtureService.start()
  }

  stopNurturing(): void {
    this.nurtureService.stop()
  }

  setAutoNurtureEnabled(enabled: boolean): NurtureStatusSummary {
    return this.nurtureService.setEnabled(enabled)
  }

  getNurtureStatus(): NurtureStatusSummary {
    return this.nurtureService.getStatus()
  }

  async runNurtureNow(): Promise<{ success: boolean; message: string }> {
    return this.nurtureService.runOneNow()
  }

  isNotifyOnlyCheckRunning(): boolean {
    return this.notifyCheckRunning
  }

  /**
   * Periodic notify-only Messenger check (~25–30m) for owners who want Telegram
   * alerts without enabling fully automated AI replies.
   */
  startNotifyOnlyCheck(): void {
    if (this.notifyCheckRunning) return
    this.notifyCheckRunning = true
    this.log('🔔 Đã bật tự động kiểm tra tin nhắn mới định kỳ (~25–30 phút/lần, chỉ báo về Telegram, không tự rep).')
    this.scheduleNotifyOnlyCheck(randomInt(25, 30) * 60_000)
  }

  stopNotifyOnlyCheck(): void {
    this.notifyCheckRunning = false
    if (this.notifyCheckTimer) {
      clearTimeout(this.notifyCheckTimer)
      this.notifyCheckTimer = null
    }
  }

  private scheduleNotifyOnlyCheck(delayMs: number): void {
    if (this.notifyCheckTimer) clearTimeout(this.notifyCheckTimer)
    if (!this.notifyCheckRunning) return
    this.notifyCheckTimer = setTimeout(() => {
      void this.runNotifyOnlyCheckLoop()
    }, delayMs)
  }

  private async runNotifyOnlyCheckLoop(): Promise<void> {
    if (!this.notifyCheckRunning) return
    const config = this.store.getAiConfig()
    try {
      if (isWithinConfiguredHours(config) && !this.replyRunning && !this.replyBusy) {
        const res = await this.triggerReplyCheckNow()
        if (!res.success && res.error) {
          this.log(`🔔 Tự động check định kỳ: ${res.error}`)
        }
      }
    } catch (err: any) {
      this.log(`⚠️ Lỗi tự động check Messenger định kỳ: ${err?.message || err}`)
    } finally {
      if (this.notifyCheckRunning) {
        const mins = Math.max(15, Math.min(120, Math.floor(config.replyCheckIntervalMinutes ?? 28)))
        const baseMs = mins * 60_000
        const jitterMs = Math.round(baseMs * 0.1)
        this.scheduleNotifyOnlyCheck(randomInt(Math.max(15 * 60_000, baseMs - jitterMs), baseMs + jitterMs))
      }
    }
  }

  getWatchedAccountIds(): string[] {
    return this.watchService.getWatchedAccountIds()
  }

  async startWatchAccount(
    accountId: string,
  ): Promise<{ success: boolean; error?: string; accountName?: string; alreadyWatching?: boolean }> {
    return this.watchService.startWatchAccount(accountId)
  }

  async stopWatchAccount(accountId: string): Promise<{ success: boolean; accountName?: string }> {
    return this.watchService.stopWatchAccount(accountId)
  }

  async sendDirectReplyFromMobile(threadKey: string, replyText: string): Promise<{ success: boolean; error?: string }> {
    return this.watchService.sendDirectReply(threadKey, replyText)
  }

  /**
   * Called immediately when Outreach sends a fresh DM from `accountId`:
   * marks the account as hot and pulls forward a long quiet reply timer (~1.5–2.2m)
   * so online candidates who reply right away are greeted immediately.
   */
  private handleOutreachSent(accountId: string): void {
    const now = Date.now()
    this.hotAccountTimestamps.set(accountId, now)
    this.consecutiveQuietCycles = 0
    const cfg = this.store.getAiConfig()
    if (!this.replyRunning || !cfg.autoReplyMessages || this.replyBusy) return
    const wakeDelayMs = randomInt(90_000, 130_000)
    if (this.replyNextRunAt === 0 || this.replyNextRunAt - now > wakeDelayMs + 20_000) {
      this.scheduleReply(wakeDelayMs)
      this.log(`⚡ Vừa nhắn mở lời xong -> tự đánh thức Trực Messenger sau ~2 phút để đón khách rep nóng hổi!`)
    }
  }

  private scheduleReply(delayMs: number): void {
    if (this.replyTimer) clearTimeout(this.replyTimer)
    this.replyNextRunAt = 0
    if (!this.replyRunning) return
    this.replyNextRunAt = Date.now() + delayMs
    this.replyTimer = setTimeout(() => {
      this.replyNextRunAt = 0
      void this.runReplyLoop()
    }, delayMs)
  }

  private scheduleOutreach(delayMs: number): void {
    if (this.outreachTimer) clearTimeout(this.outreachTimer)
    if (!this.outreachRunning) return
    this.outreachTimer = setTimeout(() => {
      void this.runOutreachLoop()
    }, delayMs)
  }

  private async runReplyLoop(): Promise<void> {
    if (!this.replyRunning) return
    const config = this.store.getAiConfig()
    if (!isWithinConfiguredHours(config)) {
      if (!this.replyOffHoursLogged) {
        const startHour = config.activeStartHour ?? 8
        const endHour = config.activeEndHour ?? 21
        this.log(`🌙 Ngoài khung giờ hoạt động (${startHour}h–${endHour}h), AI Trực Messenger tạm nghỉ...`)
        this.replyOffHoursLogged = true
      }
      this.scheduleReply(60_000)
      return
    }
    this.replyOffHoursLogged = false
    if (this.replyBusy) {
      this.scheduleReply(30_000)
      return
    }
    this.replyBusy = true
    this.pushEvent('ai:status', this.getStatus())
    let hadActivityInCycle = false
    let totalRepliedInCycle = 0
    try {
      const { targets, nextRotationIndex } = pickReplyAccountsForCycle({
        accounts: this.store.getAiAccounts(),
        replyAccountId: config.replyAccountId,
        rotationIndex: this.replyRotationIndex,
        isBusy: (id) => this.isProfileBusy(id),
        isWatching: (id) => this.watchService.isWatching(id),
        hotAccountTimestamps: this.getHotAccountTimestampRecord(),
      })
      this.replyRotationIndex = nextRotationIndex

      if (targets.length === 0) {
        this.log('⏳ Chưa có tài khoản chính rảnh để kiểm tra Messenger lúc này, chờ lượt sau...')
      } else {
        for (let idx = 0; idx < targets.length; idx++) {
          if (!this.replyRunning) break
          const target = targets[idx]
          if (this.isProfileBusy(target.id) || this.watchService.isWatching(target.id)) continue
          const res = await this.runInboxReplyCycle(false, target.id)
          if (res.hadLiveActivity || res.repliedCount > 0) {
            hadActivityInCycle = true
            totalRepliedInCycle += res.repliedCount
            this.hotAccountTimestamps.set(target.id, Date.now())
          }
          if (idx < targets.length - 1 && this.replyRunning) {
            await sleep(randomInt(4_000, 9_000))
          }
        }
      }
    } catch (err: any) {
      this.log(`⚠️ Lỗi luồng Trực Messenger: ${err?.message || err}`)
    } finally {
      this.replyBusy = false
      this.pushEvent('ai:status', this.getStatus())
      if (this.replyRunning) {
        const latestConfig = this.store.getAiConfig()
        if (hadActivityInCycle) {
          this.consecutiveQuietCycles = 0
        } else {
          this.consecutiveQuietCycles += 1
        }
        const nextDelayMs = computeAdaptiveReplyDelayMs({
          hadActivityInCycle,
          consecutiveQuietCycles: this.consecutiveQuietCycles,
          configuredMaxMinutes: latestConfig.replyCheckIntervalMinutes ?? 30,
          autoReplyMessages: Boolean(latestConfig.autoReplyMessages),
        })
        const approxMins = Math.max(1, Math.round(nextDelayMs / 60_000))
        if (hadActivityInCycle) {
          this.log(
            `🔥 Vừa xử lý xong đợt khách (${totalRepliedInCycle} lượt rep) — nghỉ ngắn ~${approxMins} phút rồi quay lại trực tiếp ngay!`,
          )
        } else {
          this.log(
            `⏳ Hộp thư hiện yên ắng (lượt #${this.consecutiveQuietCycles}), nghỉ ~${approxMins} phút (tranh thủ nhường máy nuôi nick nếu đến lịch) rồi check tiếp...`,
          )
        }
        this.scheduleReply(nextDelayMs)
      }
    }
  }

  private async runOutreachLoop(): Promise<void> {
    if (!this.outreachRunning) return
    const config = this.store.getAiConfig()
    if (!isWithinConfiguredHours(config)) {
      if (!this.outreachOffHoursLogged) {
        const startHour = config.activeStartHour ?? 8
        const endHour = config.activeEndHour ?? 21
        this.log(`🌙 Ngoài khung giờ hoạt động (${startHour}h–${endHour}h), AI Tìm & Nhắn UV tạm nghỉ cho an toàn...`)
        this.outreachOffHoursLogged = true
      }
      this.scheduleOutreach(60_000)
      return
    }
    this.outreachOffHoursLogged = false
    if (this.outreachBusy) {
      this.scheduleOutreach(30_000)
      return
    }
    this.outreachBusy = true
    this.pushEvent('ai:status', this.getStatus())
    let batchResult = { sent: 0, rejected: 0, idle: true, error: 0 }
    try {
      batchResult = await this.outreachRunner.runBatch()
    } catch (err: any) {
      batchResult = { sent: 0, rejected: 0, idle: false, error: 1 }
      this.log(`⚠️ Lỗi luồng Tìm & Nhắn UV: ${err?.message || err}`)
    } finally {
      this.outreachBusy = false
      this.pushEvent('ai:status', this.getStatus())
      if (this.outreachRunning) {
        const latestConfig = this.store.getAiConfig()
        const cooldownMs = Math.max(1, latestConfig.outreachDelayMinutes ?? 3) * 60_000
        let delayMs = 45_000
        if (batchResult.sent > 0) {
          const readyNow = this.outreachRunner.hasReadyAccount(latestConfig)
          delayMs = readyNow
            ? 8_000
            : Math.min(cooldownMs, this.outreachRunner.getShortestRemainingCooldownMs(latestConfig, cooldownMs))
          this.log(`⏳ Đã gửi xong ${batchResult.sent} ứng viên, đợi ${Math.max(5, Math.round(delayMs / 1000))} giây rồi chạy đợt tiếp theo...`)
        } else if (batchResult.rejected > 0 && batchResult.error === 0) {
          delayMs = 3_000
        } else if (batchResult.idle) {
          const shortestCooldown = this.outreachRunner.getShortestRemainingCooldownMs(latestConfig, 45_000)
          delayMs = Math.max(10_000, Math.min(45_000, shortestCooldown))
        } else {
          delayMs = 20_000
        }
        this.scheduleOutreach(delayMs)
      }
    }
  }

  private pickReplyAccount(replyAccountId?: string): SocialAccount | null {
    const fbAccounts = this.store
      .getAiAccounts()
      .filter((a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE')
    if (fbAccounts.length === 0) return null
    if (replyAccountId && replyAccountId !== 'auto') {
      const exact = fbAccounts.find((a) => a.id === replyAccountId)
      if (exact) return !this.isProfileBusy(exact.id) && !this.watchService.isWatching(exact.id) ? exact : null
    }
    const available = fbAccounts.filter((a) => !this.isProfileBusy(a.id) && !this.watchService.isWatching(a.id))
    if (available.length === 0) return null
    const chosen = available[this.replyRotationIndex % available.length]
    this.replyRotationIndex = (this.replyRotationIndex + 1) % available.length
    return chosen
  }

  async sendOwnerReply(
    pendingId: string,
    answerText: string,
    saveAsFaq: boolean,
  ): Promise<{ success: boolean; error?: string }> {
    const cleanAnswer = (answerText || '').trim()
    if (!cleanAnswer) return { success: false, error: 'Nội dung trả lời không được để trống.' }

    const pending = this.store.getAiPendingQuestions().find((q) => q.id === pendingId)
    if (!pending) return { success: false, error: 'Không tìm thấy câu hỏi cần trả lời.' }

    const account =
      this.store.findAccountById(pending.accountId) || this.pickReplyAccount(this.store.getAiConfig().replyAccountId)
    if (!account) return { success: false, error: 'Không tìm thấy tài khoản Facebook chính đang ACTIVE.' }

    const hasKnownTarget =
      this.store.getAiInboxItems().some((x) => x.threadKey === pending.threadKey) ||
      Boolean(this.store.getTelegramTopicBinding(pending.threadKey))
    if (!hasKnownTarget) {
      this.store.upsertAiInboxItem({
        threadKey: pending.threadKey,
        threadUrl: pending.threadUrl,
        accountId: account.id,
        accountUsername: account.displayName || account.username,
        candidateName: pending.candidateName,
        lastMessage: pending.question,
        status: 'owner_needed',
        updatedAt: Date.now(),
      })
    }

    const sendRes = await this.watchService.sendDirectReply(pending.threadKey, cleanAnswer)
    if (!sendRes.success) {
      return { success: false, error: sendRes.error || 'Không gửi được tin nhắn.' }
    }

    this.store.resolveAiPendingQuestion(pending.id, 'answered')
    // Mở lại AI sau khi typeAndSendReplyOnPage chạy xong (vì hàm đó mặc định gắn owner_takeover)
    this.store.resumeAiThread(pending.threadKey)
    this.telegramBridge?.clearHardQuestionReminder(pending.threadKey)
    if (saveAsFaq) {
      this.store.addAiFaqItem({
        question: pending.question,
        answer: cleanAnswer,
        source: 'learned',
      })
    }
    this.pushEvent('ai:data_updated', {})
    this.log(`✅ Chủ đã trả lời "${pending.candidateName}"${saveAsFaq ? ' và lưu vào Kho FAQ tự học' : ''}.`)
    return { success: true }
  }

  async triggerReplyCheckNow(): Promise<{ success: boolean; error?: string; summary?: string }> {
    if (this.replyBusy) {
      return { success: false, error: 'Đang kiểm tra Messenger rồi, vui lòng đợi vài giây...' }
    }
    this.replyBusy = true
    this.pushEvent('ai:status', this.getStatus())
    try {
      const config = this.store.getAiConfig()
      const accounts = this.store.getAiAccounts().filter((a) => a.status === 'ACTIVE')
      const targets =
        config.replyAccountId && config.replyAccountId.trim() && config.replyAccountId !== 'auto'
          ? accounts.filter((a) => a.id === config.replyAccountId)
          : accounts
      if (targets.length === 0) {
        return { success: false, error: 'Chưa có nick chính nào đang ACTIVE để kiểm tra.' }
      }

      let totalUnread = 0
      const details: string[] = []
      for (const acc of targets) {
        if (this.watchService.isWatching(acc.id)) {
          details.push(`• ${acc.displayName || acc.username}: đang mở trực /watch (tự báo tin mới mỗi 10s)`)
          continue
        }
        if (this.isProfileBusy(acc.id)) {
          details.push(`• ${acc.displayName || acc.username}: đang bận tác vụ khác`)
          continue
        }
        const cycleRes = await this.runInboxReplyCycle(true, acc.id)
        totalUnread += cycleRes.foundCount
        details.push(`• ${acc.displayName || acc.username}: ${cycleRes.foundCount} hội thoại chưa đọc`)
      }
      return {
        success: true,
        summary: `Đã kiểm tra ${targets.length} nick (tổng ${totalUnread} tin chưa đọc):\n${details.join('\n')}`,
      }
    } catch (err: any) {
      return { success: false, error: err?.message || 'Lỗi khi kiểm tra Messenger' }
    } finally {
      this.replyBusy = false
      this.pushEvent('ai:status', this.getStatus())
    }
  }

  private async runInboxReplyCycle(
    forceManualCheck = false,
    specificAccountId?: string,
  ): Promise<{ foundCount: number; repliedCount: number; hadLiveActivity: boolean }> {
    const emptyResult = { foundCount: 0, repliedCount: 0, hadLiveActivity: false }
    const config = this.store.getAiConfig()
    const account = specificAccountId
      ? this.store.findAccountById(specificAccountId)
      : this.pickReplyAccount(config.replyAccountId)
    if (!account) {
      this.log('⏳ Tài khoản trực Messenger đang bận tác vụ khác hoặc chưa sẵn sàng, chờ lượt sau...')
      return emptyResult
    }

    const session = await this.createManagedSession(account.id)
    if (!session) return emptyResult
    const { context, page } = session
    let isCheckpoint = false
    const sessionStartedAt = Date.now()

    try {
      this.log(`💬 [${account.displayName || account.username}] Đang kiểm tra tin nhắn Messenger mới đến...`)
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(randomInt(3200, 4800))
      await recoverMessengerHistory(page, account.messengerPin)

      if (await checkLoginScreen(page)) {
        isCheckpoint = true
        this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return emptyResult
      }

      const detectedName = await detectOwnFacebookName(page, account, this.store, true)
      const accountLabel = detectedName || account.displayName || account.username
      const isAutoReplyActive = this.replyRunning && Boolean(this.store.getAiConfig().autoReplyMessages)
      if (isAutoReplyActive) {
        this.store.clearOwnerTakeoverPauses()
      }

      // 1. Giống người thật mở Messenger: liếc trước top 14 hội thoại ở tab "Tất cả"
      //    để thấy cả tin Chưa đọc lẫn tin Đã lỡ bấm xem nhưng chưa trả lời (trong 3 ngày gần đây).
      const allInboxScan = await scanAllInboxSidebarThreads(page, 14, 3)

      // 2. Sau đó ghé tab "Chưa đọc" để bắt thêm các tin chưa đọc bị trôi sâu xuống dưới top 14.
      const switchedToUnreadTab = await switchToUnreadTab(page, false)
      if (switchedToUnreadTab) {
        this.log(`🔎 [${accountLabel}] Đã kiểm tra hộp thư chính & chuyển sang tab "Chưa đọc"...`)
        await sleep(randomInt(1800, 2900))
      }

      const unreadTabThreads = await scanUnreadSidebarThreads(page, switchedToUnreadTab, true)

      // Gộp toàn bộ tin chưa đọc từ cả tab "Tất cả" và tab "Chưa đọc"
      const mergedUnreadMap = new Map<string, SidebarThreadPreview>()
      for (const item of [...allInboxScan.unread, ...unreadTabThreads]) {
        const key = normalizeThreadKey(item.href)
        if (!mergedUnreadMap.has(key)) mergedUnreadMap.set(key, item)
      }
      const allUnreadThreads = Array.from(mergedUnreadMap.values())

      // Tin cũ đã bấm xem (<= 3 ngày) chỉ quét trả lời bù khi AI đang bật tự động trả lời
      // và loại trừ các cuộc chat ta đã kiểm tra sạch trước đó với đúng preview y hệt.
      const candidateRecentThreads = isAutoReplyActive
        ? allInboxScan.recentUnanswered.filter((item) => {
            const key = normalizeThreadKey(item.href)
            if (this.store.isAiThreadHardPaused(key)) return false
            if (this.cleanCheckedRecentPreviews.get(key) === item.preview) return false
            return true
          })
        : []

      // Xả SẠCH toàn bộ tin chưa đọc trước (trần an toàn 20 người/đợt) thay vì cắt ngang ở 4-6 người!
      // Việc phụ (tin cũ quên rep, nhắc lịch PV, đào tin Đã xem, Tin nhắn chờ) chỉ chạy sau khi đã rep xong khách mới.
      const MAX_UNREAD_DRAIN_PER_PASS = 20
      const secondaryTurnCap = 10
      const mainInboxThreads = selectHumanPriorityThreads({
        unreadThreads: allUnreadThreads,
        recentInboxThreads: candidateRecentThreads,
        requestThreads: [],
        normalizeKey: normalizeThreadKey,
        isPaused: (key) => this.store.isAiThreadHardPaused(key),
        maxTotal: Math.max(secondaryTurnCap, Math.min(MAX_UNREAD_DRAIN_PER_PASS, allUnreadThreads.length + 3)),
        maxRecentInbox: 3,
        maxRequests: 0,
        maxRecentAgeDays: 3,
      })

      const now = Date.now()
      for (const t of allUnreadThreads) {
        this.store.upsertAiInboxItem({
          threadKey: normalizeThreadKey(t.href),
          threadUrl: t.href,
          accountId: account.id,
          accountUsername: accountLabel,
          candidateName: t.label,
          lastMessage: t.preview,
          status: 'unread',
          updatedAt: now,
        })
      }
      if (allUnreadThreads.length > 0) {
        this.pushEvent('ai:data_updated', {})
      }

      const unreadSelectedCount = mainInboxThreads.filter((t) => t.source === 'unread').length
      const recentSelectedCount = mainInboxThreads.filter((t) => t.source === 'recent_inbox').length
      if (mainInboxThreads.length > 0) {
        const summaryParts: string[] = []
        if (unreadSelectedCount > 0) summaryParts.push(`${unreadSelectedCount} chưa đọc`)
        if (recentSelectedCount > 0) summaryParts.push(`${recentSelectedCount} tin cũ chưa rep (≤3 ngày)`)
        this.log(`📩 [${accountLabel}] Sẽ xử lý hết ${summaryParts.join(' + ')} ở Hộp thư chính`)
      }

      const repliedSigs = new Set(this.store.getAiRepliedSignatures())
      const faqItems = this.store.getAiFaqItems()
      const rememberCheckedRecent = (key: string, preview: string) => {
        this.cleanCheckedRecentPreviews.set(key, preview)
        if (this.cleanCheckedRecentPreviews.size > 500) {
          const oldest = this.cleanCheckedRecentPreviews.keys().next().value
          if (oldest) this.cleanCheckedRecentPreviews.delete(oldest)
        }
      }

      let sentAnyInCycle = false
      let repliedCountInSession = 0
      let processedThreadsCount = 0
      let lastActivityAt = Date.now()
      let hadLiveActivity = allUnreadThreads.length > 0
      let activeCandidateOnline = false
      let activeCandidateTyping = false
      let lastOnlineThreadKey = ''
      let lastOnlineCandidateAt = 0

      const processThread = async (thread: SidebarThreadPreview, alreadyOpen = false): Promise<boolean> => {
        if ((!this.replyRunning && !forceManualCheck) || page.isClosed()) return false
        const threadKey = normalizeThreadKey(thread.href)

        if (!alreadyOpen) {
          // Ưu tiên di chuột bấm trực tiếp vào cuộc trò chuyện ở cột trái (giống người thật, không reload cả trang)
          const tidMatch = thread.href.match(/\/messages\/(?:requests\/|e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
          const tid = tidMatch?.[1] || ''
          let clickedSidebar = false
          if (tid && page.url().includes('/messages/')) {
            const sidebarLink = page.locator(`a[href*="/t/${tid}"]`).first()
            if (await sidebarLink.isVisible({ timeout: 1500 }).catch(() => false)) {
              clickedSidebar = await humanClick(sidebarLink)
            }
          }
          if (!clickedSidebar) {
            await page.goto(thread.href, { waitUntil: 'domcontentloaded', timeout: 30000 })
          }
          await page.waitForSelector('div[role="main"]', { timeout: 8000 }).catch(() => {})
          await sleep(randomInt(1700, 2900))
          await recoverMessengerHistory(page, account.messengerPin)
          await page
            .waitForSelector('div[role="main"] div[role="row"], div[role="textbox"][contenteditable="true"]', { timeout: 6000 })
            .catch(() => {})
          await sleep(randomInt(750, 1400))
        }

        const convo = await readActiveChatPanel(page, thread.label, true)
        const normalizedMsgs = convo.messages
          .map((m) => ({
            sender: m.sender,
            text: m.text || (m.isNonText ? '[Hình ảnh / Tệp đính kèm]' : ''),
          }))
          .filter((m) => m.text.length > 0)

        // Kiểm tra xem khối tin liên tiếp mới nhất của ứng viên có chứa ảnh/tệp không -> chụp ảnh thật (ăn cả E2EE)
        let hasTrailingCandidateMedia = false
        for (let i = normalizedMsgs.length - 1; i >= 0; i--) {
          if (normalizedMsgs[i].sender === 'them') {
            if (normalizedMsgs[i].text.includes('[Hình ảnh / Tệp đính kèm]')) {
              hasTrailingCandidateMedia = true
            }
          } else {
            break
          }
        }
        const incomingImages: CapturedChatImage[] = hasTrailingCandidateMedia
          ? await captureLatestIncomingImages(page, 2)
          : []

        if (normalizedMsgs.length > 0) {
          const latestMsg = normalizedMsgs[normalizedMsgs.length - 1]
          const previewSnippet =
            normalizedMsgs
              .filter((m) => m.sender === 'them')
              .slice(-2)
              .map((m) => m.text)
              .join(' | ') || latestMsg.text

          this.store.upsertAiInboxItem({
            threadKey,
            threadUrl: thread.href,
            accountId: account.id,
            accountUsername: accountLabel,
            candidateName: convo.candidateName,
            lastMessage: previewSnippet,
            status: latestMsg.sender === 'me' ? 'read' : 'unread',
            updatedAt: Date.now(),
            messages: normalizedMsgs.slice(-25),
          })
          this.pushEvent('ai:data_updated', {})
          if (latestMsg.sender === 'them') {
            await this.telegramBridge?.syncThreadMessages({
              threadKey,
              threadUrl: thread.href,
              candidateProfileUrl: convo.profileUrl,
              presenceStatus: convo.presenceStatus,
              accountId: account.id,
              accountLabel,
              candidateName: convo.candidateName,
              messages: normalizedMsgs.slice(-15),
              incomingImages: incomingImages.length > 0 ? incomingImages : undefined,
            })
          } else if (thread.source === 'recent_inbox') {
            rememberCheckedRecent(threadKey, thread.preview)
          }
        } else if (!isOutgoingPreviewText(thread.preview)) {
          if (thread.href.includes('/e2ee/') && !account.messengerPin?.trim()) {
            this.log(
              `🔐 [${accountLabel}] Đoạn chat "${convo.candidateName || thread.label}" đang mã hóa đầu cuối (E2EE) nhưng nick chưa điền mã PIN 6 số -> hãy nhập PIN Messenger 6 số cho nick này trong tab Trợ lý AI để đọc đủ tin nhắn & tự tư vấn!`,
            )
          }
          if (thread.source !== 'recent_inbox') {
            await this.telegramBridge?.syncThreadMessages({
              threadKey,
              threadUrl: thread.href,
              candidateProfileUrl: convo.profileUrl,
              presenceStatus: convo.presenceStatus,
              accountId: account.id,
              accountLabel,
              candidateName: convo.candidateName || thread.label,
              messages: [{ sender: 'them', text: thread.preview || 'Có tin nhắn mới trên Messenger' }],
            })
          } else {
            rememberCheckedRecent(threadKey, thread.preview)
          }
        }

        const latestConfig = this.store.getAiConfig()
        if (!this.replyRunning || !latestConfig.autoReplyMessages) return false
        if (this.store.isAiThreadHardPaused(threadKey)) return false
        if (convo.messages.length === 0) return false

        const textMessages = normalizedMsgs
        if (textMessages.length === 0) return false
        const lastMsg = textMessages[textMessages.length - 1]
        const lastCandidateSnippet =
          textMessages
            .filter((m) => m.sender === 'them')
            .slice(-2)
            .map((m) => m.text)
            .join(' | ') || lastMsg.text
        if (lastMsg.sender === 'me') {
          if (thread.source === 'recent_inbox') rememberCheckedRecent(threadKey, thread.preview)
          return false
        }

        const sigBaseMessages =
          incomingImages.length > 0
            ? [
                ...textMessages,
                { sender: 'them' as const, text: `img:${incomingImages.map((im) => im.hash).join(',')}` },
              ]
            : textMessages
        const sig = buildReplyMessageSignature(threadKey, sigBaseMessages)
        if (repliedSigs.has(sig)) {
          if (thread.source === 'recent_inbox') rememberCheckedRecent(threadKey, thread.preview)
          return false
        }

        // Nếu đây là Tin nhắn đang chờ (Message Request) có nút "Chấp nhận / Accept" chắn trước ô chat -> bấm chấp nhận tự nhiên
        if (thread.source === 'message_request') {
          const acceptBtn = page
            .locator('div[role="main"] div[role="button"], div[role="main"] button')
            .filter({ hasText: /^Chấp nhận$|^Accept$/i })
            .first()
          if (await acceptBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
            await humanClick(acceptBtn)
            await sleep(randomInt(1200, 2100))
          }
        }

        const learnedInsights = this.store.getAiLearnedInsights()
        const availableJobMedia = this.store.getAiJobMediaList().map((item) => ({
          key: item.key,
          label: item.label,
          alreadySent: this.store.hasThreadSentJobMedia(threadKey, item.key),
        }))
        const aiReply = await this.aiService.generateMessengerReply(
          convo.candidateName,
          textMessages,
          latestConfig,
          faqItems,
          learnedInsights,
          incomingImages.map(({ mimeType, base64 }) => ({ mimeType, base64 })),
          availableJobMedia,
        )
        if (aiReply.detectedPhone) {
          const existingCare = this.store
            .getAiCareCandidates()
            .some((c) => c.phone && c.phone.replace(/\D/g, '') === aiReply.detectedPhone)
          if (!existingCare) {
            this.store.addAiCareCandidate({
              name: convo.candidateName,
              phone: aiReply.detectedPhone,
              facebookUrl: convo.profileUrl || thread.href,
              channel: 'messenger',
              stage: aiReply.suggestedStage === 'interview' ? 'scheduled_interview' : 'considering',
              notes: 'AI tự bắt SĐT từ hội thoại Messenger',
            })
            this.pushEvent('ai:data_updated', {})
          }
        }
        if (!aiReply.success) {
          this.log(`⚠️ AI chưa tạo được câu trả lời cho ${convo.candidateName}: ${aiReply.error}`)
          return false
        }

        if (!aiReply.canAnswer || !aiReply.reply) {
          const isRejectedSpam = aiReply.suggestedStage === 'rejected'
          if (!isRejectedSpam) {
            this.store.addAiPendingQuestion({
              accountId: account.id,
              threadKey,
              threadUrl: thread.href,
              candidateName: convo.candidateName,
              question: lastMsg.text,
              reason: aiReply.reason || 'Câu hỏi nằm ngoài dữ liệu công việc & FAQ',
            })
          }
          this.store.upsertAiInboxItem({
            threadKey,
            threadUrl: thread.href,
            accountId: account.id,
            accountUsername: accountLabel,
            candidateName: convo.candidateName,
            lastMessage: lastCandidateSnippet,
            status: isRejectedSpam ? 'read' : 'owner_needed',
            updatedAt: Date.now(),
            messages: textMessages.slice(-25),
          })
          this.store.pauseAiThread({
            threadKey,
            threadUrl: thread.href,
            candidateName: convo.candidateName,
            reason: 'hard_question',
          })
          this.store.addAiRepliedSignature(sig)
          repliedSigs.add(sig)
          if (thread.source === 'recent_inbox') rememberCheckedRecent(threadKey, thread.preview)

          // Khi không xem được ảnh khách gửi (silentOwnerEscalation) -> TUYỆT ĐỐI KHÔNG trả lời khách (kể cả câu chờ), chỉ gửi ảnh + tin báo cho Chủ!
          const suppressHoldMessage = isRejectedSpam || Boolean(aiReply.silentOwnerEscalation)
          if (!suppressHoldMessage && latestConfig.pauseReplyMessage?.trim()) {
            const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
            const holdMsg = latestConfig.pauseReplyMessage.trim()
            if (await humanSendMessage(page, inputBox, holdMsg, lastMsg.text.length)) {
              this.store.recordAiSentText(threadKey, holdMsg)
              sentAnyInCycle = true
              repliedCountInSession += 1
              lastActivityAt = Date.now()
              hadLiveActivity = true
              this.hotAccountTimestamps.set(account.id, lastActivityAt)
            }
          }

          this.pushEvent('ai:data_updated', {})
          await this.telegramBridge?.syncThreadMessages({
            threadKey,
            threadUrl: thread.href,
            candidateProfileUrl: convo.profileUrl,
            presenceStatus: convo.presenceStatus,
            accountId: account.id,
            accountLabel,
            candidateName: convo.candidateName,
            messages: textMessages.slice(-10),
            hardQuestionReason: aiReply.reason || (isRejectedSpam ? 'Khách quấy rối / không có nhu cầu tìm việc' : 'Ngoài dữ liệu công việc & FAQ'),
            isRejectedSpam,
            incomingImages: incomingImages.length > 0 ? incomingImages : undefined,
            silentImageEscalation: Boolean(aiReply.silentOwnerEscalation),
          })
          this.log(
            isRejectedSpam
              ? `🚫 AI tạm dừng hội thoại với "${convo.candidateName}" (${aiReply.reason || 'quấy rối / không tìm việc'}).`
              : aiReply.silentOwnerEscalation
                ? `📸 Khách "${convo.candidateName}" gửi ảnh nhưng AI không xem được -> AI KHÔNG trả lời khách, đã gửi cả ảnh + thông báo cho Chủ trên Telegram!`
                : `❓ Câu hỏi khó từ "${convo.candidateName}" đã đẩy về bảng Chờ Chủ trả lời & Telegram.`,
          )
          return !isRejectedSpam
        }

        const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
        if (await humanSendMessage(page, inputBox, aiReply.reply, lastMsg.text.length)) {
          sentAnyInCycle = true
          repliedCountInSession += 1
          lastActivityAt = Date.now()
          hadLiveActivity = true
          activeCandidateOnline = Boolean(convo.isCandidateOnline)
          activeCandidateTyping = Boolean(convo.isCandidateTyping)
          if (activeCandidateOnline) {
            lastOnlineThreadKey = threadKey
            lastOnlineCandidateAt = lastActivityAt
          }
          this.hotAccountTimestamps.set(account.id, lastActivityAt)
          this.store.recordAiSentText(threadKey, aiReply.reply)
          this.store.addAiRepliedSignature(sig)
          repliedSigs.add(sig)

          let sentMediaLabel = ''
          if (aiReply.attachMediaKey && !this.store.hasThreadSentJobMedia(threadKey, aiReply.attachMediaKey)) {
            const mediaItem = this.store.getAiJobMediaByKey(aiReply.attachMediaKey)
            if (mediaItem) {
              await sleep(randomInt(1100, 2100))
              if (await humanSendMessengerImage(page, mediaItem.filePath)) {
                this.store.markThreadSentJobMedia(threadKey, mediaItem.key)
                sentMediaLabel = mediaItem.label
                this.log(
                  `🖼️ [${accountLabel}] Đã gửi kèm ảnh "${mediaItem.label}" cho "${convo.candidateName}" (đổi hash chống spam, tối đa 1 lần/cty).`,
                )
              }
            }
          }

          if (aiReply.suggestedStage === 'rejected') {
            this.store.pauseAiThread({
              threadKey,
              threadUrl: thread.href,
              candidateName: convo.candidateName,
              reason: 'hard_question',
            })
          }
          if (aiReply.interviewDate) {
            this.store.upsertAiInterviewSchedule({
              threadKey,
              threadUrl: thread.href,
              accountId: account.id,
              candidateName: convo.candidateName,
              company: aiReply.interviewCompany,
              interviewDateKey: aiReply.interviewDate,
            })
            this.log(
              `📅 [${accountLabel}] Đã lưu lịch hẹn PV cho "${convo.candidateName}" (${aiReply.interviewDate}${aiReply.interviewCompany ? ` · ${aiReply.interviewCompany}` : ''}) -> sẽ tự nhắc chống bom lịch & hỏi thăm sau PV!`,
            )
          }
          this.store.upsertAiInboxItem({
            threadKey,
            threadUrl: thread.href,
            accountId: account.id,
            accountUsername: accountLabel,
            candidateName: convo.candidateName,
            lastMessage: lastCandidateSnippet,
            status: 'ai_replied',
            updatedAt: Date.now(),
            messages: [...textMessages.slice(-24), { sender: 'me', text: aiReply.reply }],
          })
          this.pushEvent('ai:data_updated', {})
          const syncedOutgoingMessages = sentMediaLabel
            ? [
                ...textMessages.slice(-10),
                { sender: 'me' as const, text: aiReply.reply },
                { sender: 'me' as const, text: `[🖼️ Đã gửi ảnh bảng thưởng: ${sentMediaLabel}]` },
              ]
            : [...textMessages.slice(-10), { sender: 'me' as const, text: aiReply.reply }]
          await this.telegramBridge?.syncThreadMessages({
            threadKey,
            threadUrl: thread.href,
            accountId: account.id,
            accountLabel,
            candidateName: convo.candidateName,
            messages: syncedOutgoingMessages,
            suggestedStage: aiReply.suggestedStage,
          })
          const sourceTag =
            thread.source === 'recent_inbox'
              ? ' (trả lời bù tin cũ)'
              : thread.source === 'message_request'
                ? ' (Tin nhắn đang chờ)'
                : ''
          this.log(`✅ AI đã trả lời "${convo.candidateName}"${sourceTag}: "${aiReply.reply}"`)
          return true
        }
        return false
      }

      // Pha 1: Xử lý HẾT Hộp thư chính trước (Chưa đọc -> Đã đọc chưa trả lời <= 3 ngày)
      let returnedToAllTab = !switchedToUnreadTab
      for (let idx = 0; idx < mainInboxThreads.length; idx++) {
        if ((!this.replyRunning && !forceManualCheck) || page.isClosed()) break
        const nextThread = mainInboxThreads[idx]
        if (nextThread.source === 'recent_inbox' && !returnedToAllTab) {
          returnedToAllTab = true
          if (await switchToAllInboxTab(page)) {
            await sleep(randomInt(1200, 2100))
          }
        }
        await processThread(nextThread)
        processedThreadsCount += 1
        if (idx < mainInboxThreads.length - 1 && !page.isClosed()) {
          await humanSwitchThreadPause()
        }
      }

      // 2.2. Chống "BOM" phỏng vấn (nhắc tối hôm trước / sáng hôm PV) & Chăm sau PV (+1-2 ngày cứu ca trượt / gieo giới thiệu)
      let interviewCareSentCount = 0
      if (isAutoReplyActive && processedThreadsCount < secondaryTurnCap && !page.isClosed()) {
        const dueSchedules = this.store
          .getAiInterviewSchedules()
          .filter((sch) => sch.accountId === account.id)
          .map((sch) => ({
            schedule: sch,
            action: evaluateInterviewFollowUpAction({
              schedule: sch,
              isHardPaused: this.store.isAiThreadHardPaused(sch.threadKey),
            }),
          }))
          .filter(
            (entry): entry is { schedule: (typeof entry)['schedule']; action: 'pre_interview' | 'post_interview' } =>
              entry.action !== null,
          )
          .slice(0, Math.min(2, secondaryTurnCap - processedThreadsCount))

        for (let idx = 0; idx < dueSchedules.length; idx++) {
          if (!this.replyRunning || page.isClosed()) break
          const { schedule, action } = dueSchedules[idx]
          const tidMatch = schedule.threadUrl.match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
          const tid = tidMatch?.[1] || ''
          let clickedSidebar = false
          if (tid && page.url().includes('/messages/')) {
            const sidebarLink = page.locator(`a[href*="/t/${tid}"]`).first()
            if (await sidebarLink.isVisible({ timeout: 1500 }).catch(() => false)) {
              clickedSidebar = await humanClick(sidebarLink)
            }
          }
          if (!clickedSidebar) {
            await page.goto(schedule.threadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
          }
          await page.waitForSelector('div[role="main"]', { timeout: 8000 }).catch(() => {})
          await sleep(randomInt(1800, 2900))
          await recoverMessengerHistory(page, account.messengerPin)
          await sleep(randomInt(800, 1400))

          const convo = await readActiveChatPanel(page, schedule.candidateName, true)
          const textMessages = convo.messages.filter((m) => m.text.length > 0).map(({ sender, text }) => ({ sender, text }))
          const latestConfig = this.store.getAiConfig()
          if (!this.replyRunning || !latestConfig.autoReplyMessages) break

          const careRes = await this.aiService.generateInterviewFollowUpMessage(
            action,
            convo.candidateName || schedule.candidateName,
            schedule.company,
            schedule.interviewDateKey,
            textMessages,
            latestConfig,
          )
          if (!careRes.success) {
            this.log(`⚠️ Chưa tạo được tin chăm lịch PV cho "${schedule.candidateName}": ${careRes.error}`)
            continue
          }
          if (!careRes.shouldSend || !careRes.reply) {
            this.store.markAiInterviewReminderSent(schedule.threadKey, action)
            this.log(`⏭️ Bỏ qua nhắc lịch PV "${schedule.candidateName}" (${careRes.reason || 'không cần gửi'}).`)
            continue
          }

          const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
          if (await humanSendMessage(page, inputBox, careRes.reply, 35)) {
            sentAnyInCycle = true
            repliedCountInSession += 1
            lastActivityAt = Date.now()
            hadLiveActivity = true
            activeCandidateOnline = Boolean(convo.isCandidateOnline)
            activeCandidateTyping = Boolean(convo.isCandidateTyping)
            if (activeCandidateOnline) {
              lastOnlineThreadKey = schedule.threadKey
              lastOnlineCandidateAt = lastActivityAt
            }
            interviewCareSentCount += 1
            processedThreadsCount += 1
            this.hotAccountTimestamps.set(account.id, lastActivityAt)
            this.store.recordAiSentText(schedule.threadKey, careRes.reply)
            this.store.markAiInterviewReminderSent(schedule.threadKey, action)
            this.store.upsertAiInboxItem({
              threadKey: schedule.threadKey,
              threadUrl: schedule.threadUrl,
              accountId: account.id,
              accountUsername: accountLabel,
              candidateName: convo.candidateName || schedule.candidateName,
              lastMessage: careRes.reply,
              status: 'ai_replied',
              updatedAt: Date.now(),
              messages: [...textMessages.slice(-24), { sender: 'me', text: careRes.reply }],
            })
            this.pushEvent('ai:data_updated', {})
            await this.telegramBridge?.syncThreadMessages({
              threadKey: schedule.threadKey,
              threadUrl: schedule.threadUrl,
              accountId: account.id,
              accountLabel,
              candidateName: convo.candidateName || schedule.candidateName,
              messages: [...textMessages.slice(-10), { sender: 'me', text: careRes.reply }],
            })
            this.log(
              action === 'pre_interview'
                ? `📅 [${accountLabel}] Đã nhắc lịch chống bom PV cho "${schedule.candidateName}" (${schedule.interviewDateKey}): "${careRes.reply}"`
                : `🌟 [${accountLabel}] Đã hỏi thăm sau PV cho "${schedule.candidateName}" (${schedule.interviewDateKey}): "${careRes.reply}"`,
            )
          }

          if (idx < dueSchedules.length - 1 && !page.isClosed()) {
            await humanSwitchThreadPause()
          }
        }
      }

      // 2.5. Kiểm tra & nhắn nhắc nhẹ ứng viên ĐÃ XEM (Seen) tin tuyển dụng (do AI hoặc Chủ đã nhắn) cách đây 1-3 ngày nhưng chưa trả lời
      //      (cuộn nhẹ cột trái tới ~36 dòng để bắt cả khách nhắn 1-3 ngày trước đã trôi xuống dưới dòng #14).
      let followUpSentCount = 0
      const FOLLOWUP_PROBE_COOLDOWN_MS = 6 * 60 * 60 * 1000
      if (isAutoReplyActive && processedThreadsCount < secondaryTurnCap && !page.isClosed()) {
        const filterEligibleFollowUps = (items: SidebarThreadPreview[]) =>
          items.filter((item) => {
            const key = normalizeThreadKey(item.href)
            if (!key || this.store.isAiThreadHardPaused(key)) return false
            if (
              !this.store.isKnownAiRecruitmentThread(key, item.preview) &&
              !looksLikeRecruitmentText(item.preview)
            ) {
              return false
            }
            const lastProbed = this.recentFollowUpProbeAt.get(key) ?? 0
            if (lastProbed > 0 && Date.now() - lastProbed < FOLLOWUP_PROBE_COOLDOWN_MS) return false
            const rec = this.store.getAiThreadFollowUp(key)
            if (rec && rec.count >= 2) return false
            return true
          })

        let rawFollowUpPool = [...allInboxScan.outgoingFollowUpCandidates]
        if (filterEligibleFollowUps(rawFollowUpPool).length < 2) {
          if (!returnedToAllTab) {
            returnedToAllTab = true
            if (await switchToAllInboxTab(page)) {
              await sleep(randomInt(1200, 2100))
            }
          }
          const deeper = await scanDeeperOutgoingFollowUpThreads(page, 36, 3)
          const merged = new Map<string, SidebarThreadPreview>()
          for (const item of [...rawFollowUpPool, ...deeper]) {
            const k = normalizeThreadKey(item.href)
            if (k && !merged.has(k)) merged.set(k, item)
          }
          rawFollowUpPool = Array.from(merged.values())
        }

        const eligibleFollowUpCandidates = filterEligibleFollowUps(rawFollowUpPool)
          .sort((a, b) => (a.ageDays ?? 1) - (b.ageDays ?? 1))
          .slice(0, Math.min(2, secondaryTurnCap - processedThreadsCount))

        for (let idx = 0; idx < eligibleFollowUpCandidates.length; idx++) {
          if (!this.replyRunning || page.isClosed()) break
          const thread = eligibleFollowUpCandidates[idx]
          const threadKey = normalizeThreadKey(thread.href)

          if (!returnedToAllTab) {
            returnedToAllTab = true
            if (await switchToAllInboxTab(page)) {
              await sleep(randomInt(1200, 2100))
            }
          }

          this.recentFollowUpProbeAt.set(threadKey, Date.now())
          if (this.recentFollowUpProbeAt.size > 500) {
            const oldestKey = this.recentFollowUpProbeAt.keys().next().value
            if (oldestKey) this.recentFollowUpProbeAt.delete(oldestKey)
          }

          const tidMatch = thread.href.match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
          const tid = tidMatch?.[1] || ''
          let clickedSidebar = false
          if (tid && page.url().includes('/messages/')) {
            const sidebarLink = page.locator(`a[href*="/t/${tid}"]`).first()
            if (await sidebarLink.isVisible({ timeout: 1500 }).catch(() => false)) {
              clickedSidebar = await humanClick(sidebarLink)
            }
          }
          if (!clickedSidebar) {
            await page.goto(thread.href, { waitUntil: 'domcontentloaded', timeout: 30000 })
          }
          await page.waitForSelector('div[role="main"]', { timeout: 8000 }).catch(() => {})
          await sleep(randomInt(1800, 2900))
          await recoverMessengerHistory(page, account.messengerPin)
          await sleep(randomInt(800, 1400))

          const convo = await readActiveChatPanel(page, thread.label, true)
          const textMessages = convo.messages.filter((m) => m.text.length > 0).map(({ sender, text }) => ({ sender, text }))
          if (textMessages.length === 0) continue

          const lastMsg = textMessages[textMessages.length - 1]
          const themMessageCount = textMessages.filter((m) => m.sender === 'them').length
          const fullTranscript = textMessages.map((m) => m.text).join('\n')
          const isRecruitmentConversation =
            this.store.isKnownAiRecruitmentThread(threadKey, thread.preview) ||
            (lastMsg.sender === 'me' && this.store.isKnownAiSentText(threadKey, lastMsg.text)) ||
            looksLikeRecruitmentText(fullTranscript)

          const canFollowUp = shouldFollowUpSeenThread({
            isPaused: this.store.isAiThreadHardPaused(threadKey),
            isRecruitmentConversation,
            lastSender: lastMsg.sender,
            lastOutgoingSeen: Boolean(convo.lastOutgoingSeen),
            ageDays: thread.ageDays ?? null,
            themMessageCount,
            record: this.store.getAiThreadFollowUp(threadKey),
          })

          if (!canFollowUp) {
            if (lastMsg.sender === 'me' && !convo.lastOutgoingSeen) {
              this.log(`👀 [${accountLabel}] "${convo.candidateName}" chưa xem tin trước đó -> không nhắn giục.`)
            }
            continue
          }

          const latestConfig = this.store.getAiConfig()
          if (!this.replyRunning || !latestConfig.autoReplyMessages) break

          const followUpRes = await this.aiService.generateSeenFollowUpMessage(
            convo.candidateName,
            textMessages,
            latestConfig,
          )
          if (!followUpRes.success) {
            this.log(`⚠️ AI chưa tạo được câu nhắc cho "${convo.candidateName}": ${followUpRes.error}`)
            continue
          }
          if (!followUpRes.shouldFollowUp || !followUpRes.reply) {
            this.store.recordAiThreadFollowUp(threadKey, themMessageCount)
            this.log(`⏭️ Bỏ qua nhắn nhắc "${convo.candidateName}" (${followUpRes.reason || 'không phù hợp'}).`)
            continue
          }

          const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
          if (await humanSendMessage(page, inputBox, followUpRes.reply, 30)) {
            sentAnyInCycle = true
            repliedCountInSession += 1
            lastActivityAt = Date.now()
            hadLiveActivity = true
            activeCandidateOnline = Boolean(convo.isCandidateOnline)
            activeCandidateTyping = Boolean(convo.isCandidateTyping)
            if (activeCandidateOnline) {
              lastOnlineThreadKey = threadKey
              lastOnlineCandidateAt = lastActivityAt
            }
            followUpSentCount += 1
            processedThreadsCount += 1
            this.hotAccountTimestamps.set(account.id, lastActivityAt)
            this.store.recordAiSentText(threadKey, followUpRes.reply)
            this.store.recordAiThreadFollowUp(threadKey, themMessageCount)
            this.store.upsertAiInboxItem({
              threadKey,
              threadUrl: thread.href,
              accountId: account.id,
              accountUsername: accountLabel,
              candidateName: convo.candidateName,
              lastMessage: followUpRes.reply,
              status: 'ai_replied',
              updatedAt: Date.now(),
              messages: [...textMessages.slice(-24), { sender: 'me', text: followUpRes.reply }],
            })
            this.pushEvent('ai:data_updated', {})
            await this.telegramBridge?.syncThreadMessages({
              threadKey,
              threadUrl: thread.href,
              accountId: account.id,
              accountLabel,
              candidateName: convo.candidateName,
              messages: [...textMessages.slice(-10), { sender: 'me', text: followUpRes.reply }],
            })
            this.log(
              `🔔 [${accountLabel}] Đã nhắn nhắc nhẹ "${convo.candidateName}" (đã xem ${thread.ageDays} ngày chưa trả lời): "${followUpRes.reply}"`,
            )
          }

          if (idx < eligibleFollowUpCandidates.length - 1 && !page.isClosed()) {
            await humanSwitchThreadPause()
          }
        }
      }

      // 3. Luôn tách riêng suất ghé "Tin nhắn đang chờ" (Message Requests <= 3 ngày, tối đa 5 tin/lượt)
      //    để dù hộp thư chính đông khách cũng không bỏ sót ứng viên lạ/ẩn danh chủ động nhắn tin xin việc.
      const MAX_MESSAGE_REQUESTS_PER_PASS = 5
      let requestCount = 0
      if (repliedCountInSession < 25 && (this.replyRunning || forceManualCheck) && !page.isClosed()) {
        const rawRequests = await scanMessageRequestThreads(page, 8, 3)
        const selectedRequests = selectHumanPriorityThreads({
          unreadThreads: [],
          recentInboxThreads: [],
          requestThreads: rawRequests,
          normalizeKey: normalizeThreadKey,
          isPaused: (key) => this.store.isAiThreadHardPaused(key),
          maxTotal: MAX_MESSAGE_REQUESTS_PER_PASS,
          maxRequests: MAX_MESSAGE_REQUESTS_PER_PASS,
          maxRecentAgeDays: 3,
        })
        requestCount = selectedRequests.length
        if (selectedRequests.length > 0) {
          this.log(`📬 [${accountLabel}] Phát hiện ${selectedRequests.length} Tin nhắn đang chờ gần đây (≤3 ngày), đang kiểm tra...`)
          for (let idx = 0; idx < selectedRequests.length; idx++) {
            if ((!this.replyRunning && !forceManualCheck) || page.isClosed()) break
            await processThread(selectedRequests[idx])
            processedThreadsCount += 1
            if (idx < selectedRequests.length - 1 && !page.isClosed()) {
              await humanSwitchThreadPause()
            }
          }
        }
      }

      // Pha 4 — PHIÊN TRỰC NÓNG LIÊN TỤC (Live Stay-Open):
      // - Nếu có khách vừa nhắn đang ONLINE (hoặc đang gõ) -> ở lại trực chờ rep tối đa 3 phút
      //   (hễ có người nhắn thêm thì rep hết & reset 3 phút; hết người nhắn mới đổi nick).
      // - Nếu khách đã OFFLINE hết -> liếc nhanh cột trái 1 lần xem còn ai mới nhắn không,
      //   không còn ai thì đóng ngay lập tức để đổi sang nick khác kiểm tra!
      const activeMainAccounts = this.store
        .getAiAccounts()
        .filter((a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE')

      const isAnyRecentCandidateOnline = () => {
        if (activeCandidateOnline || activeCandidateTyping) return true
        // Nếu có 1 khách khác trong phiên này vốn đang online cách đây < 3 phút (khi vừa chuyển sang rep 1 khách offline)
        const openKey = normalizeThreadKey(page.url().split('?')[0])
        if (lastOnlineCandidateAt > 0 && lastOnlineThreadKey !== openKey && Date.now() - lastOnlineCandidateAt < 3 * 60_000) {
          return true
        }
        return false
      }

      // Trước khi quyết định đóng đổi nick, liếc nhanh cột trái 1 lần để chắc chắn không còn khách mới nhắn tới trong lúc vừa rep xong
      if (!forceManualCheck && isAutoReplyActive && (sentAnyInCycle || hadLiveActivity) && !page.isClosed()) {
        if (!returnedToAllTab) {
          returnedToAllTab = true
          await switchToAllInboxTab(page).catch(() => {})
          await sleep(randomInt(700, 1300))
        }
        const quickCheck = await scanAllInboxSidebarThreads(page, 14, 1)
        const quickUnread = quickCheck.unread.filter((item) => {
          const key = normalizeThreadKey(item.href)
          return Boolean(key) && !this.store.isAiThreadHardPaused(key)
        })
        for (let idx = 0; idx < quickUnread.length; idx++) {
          if (!this.replyRunning || !this.store.getAiConfig().autoReplyMessages || page.isClosed()) break
          const acted = await processThread(quickUnread[idx], false)
          if (acted) lastActivityAt = Date.now()
          if (idx < quickUnread.length - 1 && !page.isClosed()) {
            await humanSwitchThreadPause()
          }
        }
      }

      let liveHoldDecision = shouldContinueLiveMessengerHold({
        isAutoReplyActive: !forceManualCheck && isAutoReplyActive,
        isRunning: this.replyRunning,
        hasActivityInSession: sentAnyInCycle || hadLiveActivity,
        sessionElapsedMs: Date.now() - sessionStartedAt,
        idleSinceLastActivityMs: Date.now() - lastActivityAt,
        repliedCount: repliedCountInSession,
        totalActiveAccounts: activeMainAccounts.length,
        isCandidateOnline: isAnyRecentCandidateOnline(),
        isCandidateTyping: activeCandidateTyping,
      })

      if (!liveHoldDecision.stayOpen && (sentAnyInCycle || hadLiveActivity) && !forceManualCheck && isAutoReplyActive) {
        this.log(
          `⚫ [${accountLabel}] Đã trả lời hết khách & khách hiện đã offline -> đổi sang nick khác kiểm tra ngay!`,
        )
      }

      if (liveHoldDecision.stayOpen && !page.isClosed()) {
        this.log(
          `🟢 [${accountLabel}] Khách đang online -> giữ cửa sổ trực nóng chờ rep trong 3 phút (hết người nhắn hoặc khách off là đổi nick ngay)...`,
        )

        let liveExtraReplies = 0
        while (liveHoldDecision.stayOpen && !page.isClosed()) {
          // Chờ nhịp 10-16s (chia nhỏ từng đoạn 2s để phản hồi dừng ngay nếu Chủ tắt AI)
          const pollWaitMs = randomInt(10_000, 16_000)
          const waitUntil = Date.now() + pollWaitMs
          let didMicroAction = false
          while (Date.now() < waitUntil && this.replyRunning && !page.isClosed()) {
            await sleep(Math.min(2000, Math.max(200, waitUntil - Date.now())))
            if (!didMicroAction && Date.now() > waitUntil - pollWaitMs / 2) {
              didMicroAction = true
              await humanIdleMicroAction(page)
            }
          }
          if (!this.replyRunning || !this.store.getAiConfig().autoReplyMessages || page.isClosed()) break
          if (!isWithinConfiguredHours(this.store.getAiConfig())) break

          if (await checkLoginScreen(page)) {
            isCheckpoint = true
            this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập giữa lúc trực nóng -> đánh dấu CHECKPOINT`)
            this.store.updateAccountStatus(account.id, 'CHECKPOINT')
            break
          }

          // 1) Kiểm tra ngay khung chat đang mở ở cột phải (cập nhật trạng thái online/typing theo thời gian thực + bắt tin rep mới)
          const currentUrl = page.url().split('?')[0]
          if (/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(currentUrl)) {
            const activeKey = normalizeThreadKey(currentUrl)
            const livePanel = await readActiveChatPanel(page, '', true)
            activeCandidateOnline = Boolean(livePanel.isCandidateOnline)
            activeCandidateTyping = Boolean(livePanel.isCandidateTyping)
            if (activeCandidateOnline) {
              lastOnlineThreadKey = activeKey
              lastOnlineCandidateAt = Date.now()
            } else if (lastOnlineThreadKey === activeKey) {
              // Chính khách online đang mở vừa chuyển sang offline -> không giữ cờ online cũ nữa
              lastOnlineCandidateAt = 0
            }
            if (!this.store.isAiThreadHardPaused(activeKey)) {
              const liveNorm = livePanel.messages
                .map((m) => ({
                  sender: m.sender,
                  text: m.text || (m.isNonText ? '[Hình ảnh / Tệp đính kèm]' : ''),
                }))
                .filter((m) => m.text.length > 0)
              const lastLive = liveNorm[liveNorm.length - 1]
              if (lastLive?.sender === 'them') {
                const liveSig = buildReplyMessageSignature(activeKey, liveNorm)
                if (!repliedSigs.has(liveSig)) {
                  const acted = await processThread(
                    {
                      href: currentUrl,
                      label: livePanel.candidateName || 'Ứng viên',
                      preview: lastLive.text,
                      isUnread: true,
                      source: 'unread',
                    },
                    true,
                  )
                  if (acted) {
                    liveExtraReplies += 1
                    lastActivityAt = Date.now()
                  }
                }
              }
            }
          }

          // 2) Liếc cột trái xem có khách khác vừa nhắn tin mới đến không (trả lời HẾT sạch trước khi xét đổi nick!)
          const liveScan = await scanAllInboxSidebarThreads(page, 14, 1)
          const liveUnread = liveScan.unread.filter((item) => {
            const key = normalizeThreadKey(item.href)
            return Boolean(key) && !this.store.isAiThreadHardPaused(key)
          })
          for (let idx = 0; idx < liveUnread.length; idx++) {
            if (!this.replyRunning || !this.store.getAiConfig().autoReplyMessages || page.isClosed()) break
            const acted = await processThread(liveUnread[idx], false)
            if (acted) {
              liveExtraReplies += 1
              lastActivityAt = Date.now()
            }
            if (idx < liveUnread.length - 1 && !page.isClosed()) {
              await humanSwitchThreadPause()
            }
          }

          liveHoldDecision = shouldContinueLiveMessengerHold({
            isAutoReplyActive: Boolean(this.store.getAiConfig().autoReplyMessages),
            isRunning: this.replyRunning,
            hasActivityInSession: sentAnyInCycle || hadLiveActivity,
            sessionElapsedMs: Date.now() - sessionStartedAt,
            idleSinceLastActivityMs: Date.now() - lastActivityAt,
            repliedCount: repliedCountInSession,
            totalActiveAccounts: activeMainAccounts.length,
            isCandidateOnline: isAnyRecentCandidateOnline(),
            isCandidateTyping: activeCandidateTyping,
          })
        }

        const holdDurationSec = Math.round((Date.now() - sessionStartedAt) / 1000)
        const exitNote =
          liveHoldDecision.reason === 'offline_switch'
            ? 'khách đã offline & hết người nhắn -> đổi nick kiểm tra ngay'
            : liveHoldDecision.reason === 'safety_cap'
              ? 'đạt trần an toàn phiên -> tạm lưu phiên & đổi nick'
              : 'hết 3 phút không còn ai nhắn thêm -> đổi nick kiểm tra'
        this.log(
          `✅ [${accountLabel}] Kết thúc phiên trực nóng (${holdDurationSec}s, +${liveExtraReplies} lượt rep nối tiếp; tổng ${repliedCountInSession} lượt rep · ${exitNote}).`,
        )
      }

      const totalFoundCount =
        allUnreadThreads.length + recentSelectedCount + requestCount + followUpSentCount + interviewCareSentCount
      if (totalFoundCount === 0 && repliedCountInSession === 0) {
        this.log(
          `✅ [${accountLabel}] Đã kiểm tra Hộp thư chính, Chưa đọc, Lịch hẹn PV, Đã xem chưa rep & Tin nhắn chờ — hiện chưa có tin cần xử lý.`,
        )
      }
      if (sentAnyInCycle && !page.isClosed()) {
        await sleep(randomInt(1500, 2800))
      }
      return {
        foundCount: totalFoundCount,
        repliedCount: repliedCountInSession,
        hadLiveActivity: hadLiveActivity || sentAnyInCycle,
      }
    } finally {
      if (!isCheckpoint && !page.isClosed()) {
        const latestCookies = await context.cookies().catch(() => [])
        if (latestCookies.length > 0) {
          this.store.updateAccountCookie(account.id, JSON.stringify(latestCookies))
        }
      }
      await context.close().catch(() => {})
    }
  }

  async getUnreadMessageCount(accountId: string): Promise<{ count: number; error?: string }> {
    const account = this.store.getAiAccounts().find((item) => item.id === accountId)
    if (!account) return { count: 0, error: 'Không tìm thấy tài khoản Facebook' }
    if (account.status !== 'ACTIVE') return { count: 0 }
    if (this.watchService.isWatching(account.id) || this.isProfileBusy(account.id)) {
      return { count: 0, error: 'Tài khoản đang được một tác vụ khác sử dụng' }
    }

    const session = await this.createManagedSession(account.id)
    if (!session) return { count: 0, error: 'Tài khoản đang được một tác vụ khác sử dụng' }
    const { context, page } = session
    try {
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(randomInt(2800, 4200))
      if (await checkLoginScreen(page)) return { count: 0, error: 'Phiên Facebook đã hết hạn' }
      await recoverMessengerHistory(page, account.messengerPin)
      await sleep(randomInt(1200, 2100))
      const count = await countUnreadMessengerBadges(page)
      return { count }
    } catch (error: any) {
      return { count: 0, error: error?.message || 'Không thể kiểm tra Messenger' }
    } finally {
      await context.close().catch(() => {})
    }
  }
}
