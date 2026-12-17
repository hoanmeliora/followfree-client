import { createHash } from 'crypto'
import type { BrowserContext, Page } from 'playwright'
import { AiService } from './ai.service'
import { StoreService, type SocialAccount } from './store.service'
import type { TelegramBridgeService } from './telegram-bridge.service'
import {
  humanClick,
  humanReadDelay,
  humanType,
  isWithinConfiguredHours,
  normalizeThreadKey,
  randomInt,
  sleep,
} from './messenger/human-browser.utils'
import {
  checkLoginScreen,
  countUnreadMessengerBadges,
  detectOwnFacebookName,
  isOutgoingPreviewText,
  readActiveChatPanel,
  recoverMessengerHistory,
  scanUnreadSidebarThreads,
  switchToUnreadTab,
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

/**
 * Picks all eligible active AI Facebook accounts to check during one reply cycle.
 * In "auto" mode, rotates the starting index fairly and returns all idle accounts so
 * every main account is checked once per cycle (~30m) instead of waiting N × 30m.
 */
export function pickReplyAccountsForCycle<
  T extends { id: string; platform?: string; status?: string },
>(params: {
  accounts: readonly T[]
  replyAccountId?: string
  rotationIndex: number
  isBusy: (accountId: string) => boolean
  isWatching: (accountId: string) => boolean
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

  const start = ((params.rotationIndex % available.length) + available.length) % available.length
  const targets = [...available.slice(start), ...available.slice(0, start)]
  return { targets, nextRotationIndex: (start + 1) % available.length }
}

export class AiMessengerService {
  private replyRunning = false
  private replyBusy = false
  private replyTimer: NodeJS.Timeout | null = null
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
    )
    this.nurtureService = new AccountNurtureService(
      this.store,
      this.createManagedSession,
      this.isProfileBusy,
      (accountId) => this.watchService.isWatching(accountId),
      this.getActiveProfileCount,
      (msg) => this.log(msg),
    )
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

  private scheduleReply(delayMs: number): void {
    if (this.replyTimer) clearTimeout(this.replyTimer)
    if (!this.replyRunning) return
    this.replyTimer = setTimeout(() => {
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
    try {
      const { targets, nextRotationIndex } = pickReplyAccountsForCycle({
        accounts: this.store.getAiAccounts(),
        replyAccountId: config.replyAccountId,
        rotationIndex: this.replyRotationIndex,
        isBusy: (id) => this.isProfileBusy(id),
        isWatching: (id) => this.watchService.isWatching(id),
      })
      this.replyRotationIndex = nextRotationIndex

      if (targets.length === 0) {
        this.log('⏳ Chưa có tài khoản chính rảnh để kiểm tra Messenger lúc này, chờ lượt sau...')
      } else {
        for (let idx = 0; idx < targets.length; idx++) {
          if (!this.replyRunning) break
          const target = targets[idx]
          if (this.isProfileBusy(target.id) || this.watchService.isWatching(target.id)) continue
          await this.runInboxReplyCycle(false, target.id)
          if (idx < targets.length - 1 && this.replyRunning) {
            await sleep(randomInt(15_000, 30_000))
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
        const mins = Math.max(1, Math.min(120, Math.floor(latestConfig.replyCheckIntervalMinutes ?? 30)))
        const baseMs = mins * 60_000
        const jitterMs = Math.round(baseMs * 0.1)
        const nextDelayMs = randomInt(Math.max(30_000, baseMs - jitterMs), baseMs + jitterMs)
        this.log(`⏳ Đã check xong Messenger, nghỉ ~${Math.round(nextDelayMs / 60_000)} phút rồi kiểm tra lượt tiếp theo...`)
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
        const unread = await this.runInboxReplyCycle(true, acc.id)
        totalUnread += unread
        details.push(`• ${acc.displayName || acc.username}: ${unread} hội thoại chưa đọc`)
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

  private async runInboxReplyCycle(forceManualCheck = false, specificAccountId?: string): Promise<number> {
    const config = this.store.getAiConfig()
    const account = specificAccountId
      ? this.store.findAccountById(specificAccountId)
      : this.pickReplyAccount(config.replyAccountId)
    if (!account) {
      this.log('⏳ Tài khoản trực Messenger đang bận tác vụ khác hoặc chưa sẵn sàng, chờ lượt sau...')
      return 0
    }

    const session = await this.createManagedSession(account.id)
    if (!session) return 0
    const { context, page } = session
    let isCheckpoint = false

    try {
      this.log(`💬 [${account.displayName || account.username}] Đang kiểm tra tin nhắn Messenger mới đến...`)
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(randomInt(3200, 4800))
      await recoverMessengerHistory(page, account.messengerPin)

      if (await checkLoginScreen(page)) {
        isCheckpoint = true
        this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return 0
      }

      const detectedName = await detectOwnFacebookName(page, account, this.store, true)
      const accountLabel = detectedName || account.displayName || account.username

      const switchedToUnreadTab = await switchToUnreadTab(page, false)
      if (switchedToUnreadTab) {
        this.log(`🔎 [${accountLabel}] Đã chuyển sang tab "Chưa đọc" để kiểm tra tin nhắn mới.`)
        await sleep(randomInt(1900, 3100))
      }

      const unreadThreads = await scanUnreadSidebarThreads(page, switchedToUnreadTab, true)
      if (unreadThreads.length === 0) {
        this.log(`✅ [${accountLabel}] Đã kiểm tra Messenger, hiện chưa có tin nhắn chưa đọc mới.`)
        return 0
      }

      const now = Date.now()
      for (const t of unreadThreads) {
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
      this.pushEvent('ai:data_updated', {})

      const threadsToProcess = unreadThreads.slice(0, 4)
      this.log(`📩 Phát hiện ${unreadThreads.length} tin nhắn chưa đọc trên ${accountLabel}`)
      const repliedSigs = new Set(this.store.getAiRepliedSignatures())
      const faqItems = this.store.getAiFaqItems()

      let sentAnyInCycle = false
      for (const thread of threadsToProcess) {
        if ((!this.replyRunning && !forceManualCheck) || page.isClosed()) break
        const threadKey = normalizeThreadKey(thread.href)

        // Ưu tiên di chuột bấm trực tiếp vào cuộc trò chuyện ở cột trái (giống người thật, không reload cả trang)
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
        await sleep(randomInt(1900, 3100))
        await recoverMessengerHistory(page, account.messengerPin)
        await page
          .waitForSelector('div[role="main"] div[role="row"], div[role="textbox"][contenteditable="true"]', { timeout: 6000 })
          .catch(() => {})
        await sleep(randomInt(850, 1500))

        const convo = await readActiveChatPanel(page, thread.label, true)
        const normalizedMsgs = convo.messages
          .map((m) => ({
            sender: m.sender,
            text: m.text || (m.isNonText ? '[Hình ảnh / Tệp đính kèm]' : ''),
          }))
          .filter((m) => m.text.length > 0)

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
            })
          }
        } else if (!isOutgoingPreviewText(thread.preview)) {
          if (thread.href.includes('/e2ee/') && !account.messengerPin?.trim()) {
            this.log(
              `🔐 [${accountLabel}] Đoạn chat "${convo.candidateName || thread.label}" đang mã hóa đầu cuối (E2EE) nhưng nick chưa điền mã PIN 6 số -> hãy nhập PIN Messenger 6 số cho nick này trong tab Trợ lý AI để đọc đủ tin nhắn & tự tư vấn!`,
            )
          }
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
        }

        const latestConfig = this.store.getAiConfig()
        if (!this.replyRunning || !latestConfig.autoReplyMessages) continue
        if (this.store.isAiThreadPaused(threadKey)) continue
        if (convo.messages.length === 0) continue

        // Kiểm tra xem Chủ có vừa tự nhắn tay trên điện thoại/trình duyệt khác không
        const recentOutgoing = convo.messages.filter((m) => m.sender === 'me').slice(-3)
        const ownerChattedManually = recentOutgoing.some((m) => {
          if (m.isNonText) return true
          const norm = m.text.replace(/\s+/g, ' ').trim()
          return norm.length > 0 && !this.store.isKnownAiSentText(threadKey, norm)
        })
        if (ownerChattedManually) {
          this.store.pauseAiThread({
            threadKey,
            threadUrl: thread.href,
            candidateName: convo.candidateName,
            reason: 'owner_takeover',
          })
          this.pushEvent('ai:data_updated', {})
          this.log(`🙋 Phát hiện Chủ vừa tự chat với "${convo.candidateName}" -> AI tự rút lui, không chen ngang!`)
          continue
        }

        const textMessages = convo.messages.filter((m) => m.text.length > 0).map(({ sender, text }) => ({ sender, text }))
        if (textMessages.length === 0) continue
        const lastMsg = textMessages[textMessages.length - 1]
        const lastCandidateSnippet =
          textMessages
            .filter((m) => m.sender === 'them')
            .slice(-2)
            .map((m) => m.text)
            .join(' | ') || lastMsg.text
        if (lastMsg.sender === 'me') continue

        const sig = buildReplyMessageSignature(threadKey, textMessages)
        if (repliedSigs.has(sig)) continue

        const learnedInsights = this.store.getAiLearnedInsights()
        const aiReply = await this.aiService.generateMessengerReply(
          convo.candidateName,
          textMessages,
          latestConfig,
          faqItems,
          learnedInsights,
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
          continue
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
            status: 'owner_needed',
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

          if (!isRejectedSpam && latestConfig.pauseReplyMessage?.trim()) {
            const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
            if (await inputBox.isVisible({ timeout: 2500 }).catch(() => false)) {
              const holdMsg = latestConfig.pauseReplyMessage.trim()
              await humanReadDelay(lastMsg.text.length)
              if (await humanClick(inputBox)) {
                await sleep(randomInt(320, 680))
                await humanType(page, holdMsg)
                await sleep(randomInt(420, 820))
                await page.keyboard.press('Enter')
                await sleep(randomInt(1300, 2200))
                this.store.recordAiSentText(threadKey, holdMsg)
                sentAnyInCycle = true
              }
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
          })
          this.log(
            isRejectedSpam
              ? `🚫 AI tạm dừng hội thoại với "${convo.candidateName}" (${aiReply.reason || 'quấy rối / không tìm việc'}).`
              : `❓ Câu hỏi khó từ "${convo.candidateName}" đã đẩy về bảng Chờ Chủ trả lời & Telegram.`,
          )
          continue
        }

        const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
        if (await inputBox.isVisible({ timeout: 3000 }).catch(() => false)) {
          await humanReadDelay(lastMsg.text.length)
          if (await humanClick(inputBox)) {
            await sleep(randomInt(400, 850))
            await humanType(page, aiReply.reply)
            await sleep(randomInt(480, 960))
            await page.keyboard.press('Enter')
            await sleep(randomInt(1600, 2900))
            sentAnyInCycle = true
            this.store.recordAiSentText(threadKey, aiReply.reply)
            this.store.addAiRepliedSignature(sig)
            repliedSigs.add(sig)
            if (aiReply.suggestedStage === 'rejected') {
              this.store.pauseAiThread({
                threadKey,
                threadUrl: thread.href,
                candidateName: convo.candidateName,
                reason: 'hard_question',
              })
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
            await this.telegramBridge?.syncThreadMessages({
              threadKey,
              threadUrl: thread.href,
              accountId: account.id,
              accountLabel,
              candidateName: convo.candidateName,
              messages: [...textMessages.slice(-10), { sender: 'me', text: aiReply.reply }],
              suggestedStage: aiReply.suggestedStage,
            })
            this.log(`✅ AI đã trả lời "${convo.candidateName}": "${aiReply.reply}"`)
          }
        }
      }
      if (sentAnyInCycle && !page.isClosed()) {
        await sleep(randomInt(1800, 3400))
      }
      return unreadThreads.length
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
