import { createHash } from 'crypto'
import { BrowserContext, Page } from 'playwright'
import { AiService } from './ai.service'
import { StoreService, SocialAccount, AiVerdictOutcome, AiConfig } from './store.service'

type PushEvent = (channel: string, data: unknown) => void
type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const randomInt = (min: number, max: number): number => Math.floor(Math.random() * (max - min + 1)) + min

const getVietnamTimeParts = (): { hour: number; minute: number } => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date())
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0)
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0)
  return { hour, minute }
}

const isWithinConfiguredHours = (config: AiConfig): boolean => {
  if (config.activeHoursEnabled === false) return true
  const startHour = Math.max(0, Math.min(23, Math.floor(config.activeStartHour ?? 8)))
  const endHour = Math.max(1, Math.min(24, Math.floor(config.activeEndHour ?? 21)))
  if (startHour === endHour) return true
  const { hour } = getVietnamTimeParts()
  return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour
}

async function humanType(page: Page, text: string): Promise<void> {
  let count = 0
  for (const ch of text) {
    await page.keyboard.type(ch, { delay: randomInt(32, 92) })
    count++
    if (count % randomInt(12, 22) === 0) {
      await sleep(randomInt(120, 260))
    }
  }
}

async function humanClick(locator: ReturnType<Page['locator']>): Promise<boolean> {
  if (!(await locator.isVisible({ timeout: 3000 }).catch(() => false))) return false
  await locator.scrollIntoViewIfNeeded().catch(() => {})
  await sleep(randomInt(250, 600))
  await locator.hover().catch(() => {})
  await sleep(randomInt(180, 420))
  await locator.click().catch(async () => {
    await locator.click({ force: true }).catch(() => {})
  })
  return true
}

export class AiMessengerService {
  private replyRunning = false
  private replyBusy = false
  private replyTimer: NodeJS.Timeout | null = null
  private replyRotationIndex = 0

  private outreachRunning = false
  private outreachBusy = false
  private outreachTimer: NodeJS.Timeout | null = null
  private replyOffHoursLogged = false
  private outreachOffHoursLogged = false
  private readonly inFlightOutreachAccounts = new Set<string>()
  private readonly claimedLeadIds = new Set<string>()
  private readonly accountLastOutreachAt = new Map<string, number>()
  private readonly leadFailureCounts = new Map<string, number>()
  private recentLogs: Array<{ time: string; message: string }> = []

  constructor(
    private readonly store: StoreService,
    private readonly aiService: AiService,
    private readonly createManagedSession: CreateManagedSession,
    private readonly isProfileBusy: (accountId: string) => boolean,
    private readonly pushEvent: PushEvent,
  ) {}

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
    logs: Array<{ time: string; message: string }>
  } {
    return {
      running: this.isRunning(),
      busy: this.replyBusy || this.outreachBusy,
      replyRunning: this.replyRunning,
      replyBusy: this.replyBusy,
      outreachRunning: this.outreachRunning,
      outreachBusy: this.outreachBusy,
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
    const fbAccounts = this.store.getAiAccounts().filter(
      (a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE',
    )
    if (fbAccounts.length === 0) {
      return { ok: false, error: 'Chưa có tài khoản Facebook chính ACTIVE nào trong kho AI!' }
    }
    return { ok: true }
  }

  startReply(): { success: boolean; error?: string } {
    const check = this.validateAiSetup()
    if (!check.ok) return { success: false, error: check.error }
    const config = this.store.getAiConfig()
    const hasJobs = (config.jobList || []).some((j) => j.trim().length > 0) || Boolean(config.jobsText?.trim())
    const hasFaqs = this.store.getAiFaqItems().length > 0
    if (!hasJobs && !hasFaqs) {
      return { success: false, error: 'Chế độ Trực Messenger cần có ít nhất 1 công việc hoặc mẫu FAQ để trả lời!' }
    }
    if (this.replyRunning) return { success: true }
    this.replyRunning = true
    this.pushEvent('ai:status', this.getStatus())
    this.log('💬 Đã bật AI Trực & Trả Lời Tin Nhắn Messenger')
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
    // Reschedule even during a current cycle: runOutreachLoop checks its busy guard,
    // and the normal completion path schedules the next queued lead.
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

  stop(): void {
    if (this.replyRunning) this.stopReply()
    if (this.outreachRunning) this.stopOutreach()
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
      await this.runInboxReplyCycle()
    } catch (err: any) {
      this.log(`⚠️ Lỗi luồng Trực Messenger: ${err?.message || err}`)
    } finally {
      this.replyBusy = false
      this.pushEvent('ai:status', this.getStatus())
      if (this.replyRunning) {
        this.scheduleReply(randomInt(90_000, 150_000))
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
    let batchResult: { sent: number; rejected: number; idle: boolean; error: number } = { sent: 0, rejected: 0, idle: true, error: 0 }
    try {
      batchResult = await this.runOutreachBatch()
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
          // If other parallel accounts are already off cooldown, check sooner; otherwise wait account cooldown
          const readyNow = this.pickOutreachAccounts(latestConfig, 1).length > 0
          delayMs = readyNow ? 8_000 : Math.min(cooldownMs, this.getShortestRemainingCooldownMs(latestConfig, cooldownMs))
          this.log(`⏳ Đã gửi xong ${batchResult.sent} ứng viên, đợi ${Math.max(5, Math.round(delayMs / 1000))} giây rồi chạy đợt tiếp theo...`)
        } else if (batchResult.rejected > 0 && batchResult.error === 0) {
          delayMs = 3_000
        } else if (batchResult.idle) {
          const shortestCooldown = this.getShortestRemainingCooldownMs(latestConfig, 45_000)
          delayMs = Math.max(10_000, Math.min(45_000, shortestCooldown))
        } else {
          delayMs = 20_000
        }
        this.scheduleOutreach(delayMs)
      }
    }
  }

  private pickReplyAccount(replyAccountId?: string): SocialAccount | null {
    const fbAccounts = this.store.getAiAccounts().filter(
      (a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE',
    )
    if (fbAccounts.length === 0) return null
    if (replyAccountId && replyAccountId !== 'auto') {
      const exact = fbAccounts.find((a) => a.id === replyAccountId)
      if (exact) return !this.isProfileBusy(exact.id) ? exact : null
    }
    // Xoay vòng qua tất cả nick chính đang rảnh để trực Messenger cho cả 2-3 nick
    const available = fbAccounts.filter((a) => !this.isProfileBusy(a.id))
    if (available.length === 0) return null
    const chosen = available[this.replyRotationIndex % available.length]
    this.replyRotationIndex = (this.replyRotationIndex + 1) % available.length
    return chosen
  }

  private isAccountReadyForOutreach(account: SocialAccount, config: AiConfig, now: number): boolean {
    if ((account.platform || '').toUpperCase() !== 'FACEBOOK' || account.status !== 'ACTIVE') return false
    if (this.isProfileBusy(account.id) || this.inFlightOutreachAccounts.has(account.id)) return false
    const mode = config.outreachMode || 'dm_and_friend'
    if (mode === 'dm_and_friend' && account.dmLimitedUntil && account.dmLimitedUntil > now) return false
    const maxPerDay = config.maxOutreachPerDay ?? 10
    if ((this.store.getAccountDailyStats(account.id).outreachToday ?? 0) >= maxPerDay) return false
    const cooldownMs = Math.max(1, config.outreachDelayMinutes ?? 3) * 60_000
    const lastSentAt = this.accountLastOutreachAt.get(account.id) ?? 0
    return now - lastSentAt >= cooldownMs
  }

  private getShortestRemainingCooldownMs(config: AiConfig, fallbackMs: number): number {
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
      // Selected ID no longer exists or is DM-limited/cooling down -> only fall back if account missing/DM-limited
      const exactAccount = fbAccounts.find((a) => a.id === outreachAccountId)
      const needsFallback =
        !exactAccount ||
        exactAccount.status !== 'ACTIVE' ||
        ((config.outreachMode || 'dm_and_friend') === 'dm_and_friend' &&
          Boolean(exactAccount.dmLimitedUntil && exactAccount.dmLimitedUntil > now))
      if (!needsFallback) return []
    }

    const sorted = [...ready].sort((a, b) => {
      const sA = this.store.getAccountDailyStats(a.id)
      const sB = this.store.getAccountDailyStats(b.id)
      return (sA.outreachToday ?? 0) - (sB.outreachToday ?? 0)
    })
    return sorted.slice(0, Math.max(1, maxConcurrent))
  }

  private async checkLoginScreen(page: Page): Promise<boolean> {
    return page
      .evaluate(() => !!document.querySelector('input[name="email"], input[name="pass"]') || /login|checkpoint/i.test(location.href))
      .catch(() => false)
  }

  private async recoverMessengerHistory(page: Page, pin?: string): Promise<void> {
    if (!pin?.trim()) return
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await sleep(1200)
      const dialog = page.locator('[role="dialog"]:visible').last()
      if (await dialog.count().catch(() => 0) === 0) continue
      const dialogText = await dialog.innerText().catch(() => '')
      if (!/(nhập mã PIN để khôi phục|enter your PIN to restore|mã PIN)/i.test(dialogText)) continue
      const inputs = dialog.locator('input:visible')
      const inputCount = await inputs.count().catch(() => 0)
      if (inputCount >= 6) {
        for (let i = 0; i < 6; i += 1) await inputs.nth(i).fill('1').catch(() => {})
      } else {
        if (inputCount > 0) {
          await inputs.first().click().catch(() => {})
          await page.keyboard.type(pin.trim(), { delay: 80 }).catch(() => {})
        }
      }
      const confirmButton = dialog.getByRole('button', { name: /tiếp tục|khôi phục|xác nhận|continue|restore|confirm|done/i }).last()
      if (await confirmButton.isVisible().catch(() => false)) await confirmButton.click().catch(() => {})
      else await page.keyboard.press('Enter').catch(() => {})
      await sleep(4000)
      return
    }
  }

  private normalizeThreadKey(url: string): string {
    return (url || '').split('?')[0].split('#')[0].replace(/\/+$/, '')
  }

  private async notifyOwnerHardQuestion(
    page: Page,
    ownerNotifyUrl: string,
    candidateName: string,
    question: string,
    reason: string,
    threadUrl: string
  ): Promise<void> {
    const cleanUrl = ownerNotifyUrl.trim()
    if (!cleanUrl) return
    try {
      await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await sleep(2500)
      const msgBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
      if (await msgBox.isVisible({ timeout: 4000 }).catch(() => false)) {
        const alertText =
          `[Trợ Lý AI - Cần Chủ Trả Lời]\n` +
          `Ứng viên: ${candidateName}\n` +
          `Hỏi: "${question}"\n` +
          `Lý do AI chưa tự trả lời: ${reason || 'Ngoài dữ liệu công việc/FAQ'}\n` +
          `Link đoạn chat: ${threadUrl}`
        await msgBox.click()
        await sleep(400)
        await page.keyboard.type(alertText, { delay: 15 })
        await sleep(400)
        await page.keyboard.press('Enter')
        await sleep(1200)
        this.log(`📨 Đã nhắn báo câu hỏi khó của "${candidateName}" về Messenger Chủ.`)
      }
    } catch (err: any) {
      this.log(`⚠️ Không gửi được thông báo tới Messenger Chủ: ${err?.message || err}`)
    }
  }

  async sendOwnerReply(
    pendingId: string,
    answerText: string,
    saveAsFaq: boolean
  ): Promise<{ success: boolean; error?: string }> {
    const cleanAnswer = (answerText || '').trim()
    if (!cleanAnswer) return { success: false, error: 'Nội dung trả lời không được để trống.' }

    const pending = this.store.getAiPendingQuestions().find((q) => q.id === pendingId)
    if (!pending) return { success: false, error: 'Không tìm thấy câu hỏi cần trả lời.' }

    const account = this.store.findAccountById(pending.accountId) || this.pickReplyAccount(this.store.getAiConfig().replyAccountId)
    if (!account) return { success: false, error: 'Không tìm thấy tài khoản Facebook chính đang ACTIVE.' }
    if (this.isProfileBusy(account.id)) {
      return { success: false, error: 'Trình duyệt của tài khoản này đang bận xử lý, vui lòng thử lại sau vài giây.' }
    }

    const session = await this.createManagedSession(account.id)
    if (!session) return { success: false, error: 'Không khởi tạo được phiên trình duyệt.' }
    const { context, page } = session

    try {
      await page.goto(pending.threadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await sleep(2500)
      if (await this.checkLoginScreen(page)) {
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return { success: false, error: `Tài khoản ${account.username} bị hết phiên đăng nhập.` }
      }

      const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
      if (!(await inputBox.isVisible({ timeout: 4000 }).catch(() => false))) {
        return { success: false, error: 'Không tìm thấy ô nhập tin nhắn trong cuộc trò chuyện.' }
      }

      await inputBox.click()
      await sleep(500)
      await page.keyboard.type(cleanAnswer, { delay: 20 })
      await sleep(500)
      await page.keyboard.press('Enter')
      await sleep(1500)

      this.store.recordAiSentText(pending.threadKey, cleanAnswer)
      this.store.resolveAiPendingQuestion(pending.id, 'answered')
      this.store.resumeAiThread(pending.threadKey)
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
    } finally {
      await context.close().catch(() => {})
    }
  }

  private async runInboxReplyCycle(): Promise<void> {
    const config = this.store.getAiConfig()
    const account = this.pickReplyAccount(config.replyAccountId)
    if (!account) {
      this.log('⏳ Tài khoản trực Messenger đang bận tác vụ khác hoặc chưa sẵn sàng, chờ lượt sau...')
      return
    }

    const session = await this.createManagedSession(account.id)
    if (!session) return
    const { context, page } = session

    try {
      this.log(`💬 [${account.username}] Đang kiểm tra tin nhắn Messenger mới đến...`)
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(4000)

      if (await this.checkLoginScreen(page)) {
        this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return
      }

      // Tìm các hội thoại chưa đọc ở danh sách bên trái
      const unreadThreads = await page.evaluate(() => {
        const results: Array<{ href: string; label: string }> = []
        const links = Array.from(document.querySelectorAll('a[href*="/messages/t/"]')) as HTMLAnchorElement[]
        for (const a of links) {
          const href = (a.href || '').split('?')[0]
          if (!href) continue
          const aria = (a.getAttribute('aria-label') || a.closest('[role="row"]')?.getAttribute('aria-label') || '').toLowerCase()
          const hasUnreadBadge = Boolean(a.closest('[role="row"]')?.querySelector('[aria-label*="chưa đọc" i], [aria-label*="unread" i]'))
          const isUnread = aria.includes('chưa đọc') || aria.includes('unread') || hasUnreadBadge
          if (isUnread) {
            results.push({ href, label: (a.innerText || '').split('\n')[0]?.trim() || 'Ứng viên' })
          }
        }
        const unique = new Map<string, { href: string; label: string }>()
        for (const r of results) if (!unique.has(r.href)) unique.set(r.href, r)
        return Array.from(unique.values()).slice(0, 4)
      }).catch(() => [] as Array<{ href: string; label: string }>)

      if (unreadThreads.length === 0) {
        this.log(`✅ [${account.username}] Đã kiểm tra Messenger, hiện chưa có tin nhắn chưa đọc mới.`)
        return
      }

      this.log(`📩 Phát hiện ${unreadThreads.length} tin nhắn chưa đọc trên ${account.username}`)
      const repliedSigs = new Set(this.store.getAiRepliedSignatures())
      const faqItems = this.store.getAiFaqItems()

      for (const thread of unreadThreads) {
        if (!this.replyRunning || page.isClosed()) break
        const threadKey = this.normalizeThreadKey(thread.href)

        if (this.store.isAiThreadPaused(threadKey)) {
          continue
        }

        await page.goto(thread.href, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await sleep(3000)

        const convo = await page.evaluate(() => {
          const headerName = (document.querySelector('div[role="main"] h1, div[role="main"] h2 span')?.textContent || '').trim() || 'Bạn'
          const msgRows = Array.from(document.querySelectorAll('div[role="main"] div[role="row"]')) as HTMLElement[]
          const messages: Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }> = []
          const mainEl = document.querySelector('div[role="main"]')
          const mainRect = mainEl?.getBoundingClientRect()
          const midX = mainRect ? mainRect.left + mainRect.width / 2 : window.innerWidth * 0.65

          for (const row of msgRows.slice(-12)) {
            const textEl = row.querySelector('div[dir="auto"]') as HTMLElement | null
            const text = (textEl?.innerText || '').trim()
            if (text && text.length <= 800) {
              const rect = textEl!.getBoundingClientRect()
              const centerX = rect.left + rect.width / 2
              const sender: 'them' | 'me' = centerX > midX ? 'me' : 'them'
              messages.push({ sender, text })
              continue
            }
            const mediaEl = row.querySelector('img, video, audio, svg[aria-label]') as HTMLElement | null
            if (mediaEl) {
              const rect = mediaEl.getBoundingClientRect()
              if (rect.width > 16) {
                const sender: 'them' | 'me' = rect.left + rect.width / 2 > midX ? 'me' : 'them'
                messages.push({ sender, text: '', isNonText: true })
              }
            }
          }
          return { candidateName: headerName, messages }
        }).catch(() => ({ candidateName: thread.label, messages: [] as Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }> }))

        if (convo.messages.length === 0) continue

        // Kiểm tra xem Chủ có vừa tự nhắn tay trên điện thoại/trình duyệt khác không
        const aiSentLedger = new Set(this.store.getAiSentTexts(threadKey))
        const recentOutgoing = convo.messages.filter((m) => m.sender === 'me').slice(-3)
        const ownerChattedManually = recentOutgoing.some((m) => {
          if (m.isNonText) return true
          const norm = m.text.replace(/\s+/g, ' ').trim().toLowerCase()
          return norm.length > 0 && !aiSentLedger.has(norm)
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
        if (lastMsg.sender === 'me') continue

        const sig = createHash('sha1').update(`${threadKey}|${lastMsg.text}`).digest('hex').slice(0, 16)
        if (repliedSigs.has(sig)) continue

        const aiReply = await this.aiService.generateMessengerReply(convo.candidateName, textMessages, config, faqItems)
        if (!aiReply.success) {
          this.log(`⚠️ AI chưa tạo được câu trả lời cho ${convo.candidateName}: ${aiReply.error}`)
          continue
        }

        if (!aiReply.canAnswer || !aiReply.reply) {
          this.store.addAiPendingQuestion({
            accountId: account.id,
            threadKey,
            threadUrl: thread.href,
            candidateName: convo.candidateName,
            question: lastMsg.text,
            reason: aiReply.reason || 'Câu hỏi nằm ngoài dữ liệu công việc & FAQ',
          })
          this.store.pauseAiThread({
            threadKey,
            threadUrl: thread.href,
            candidateName: convo.candidateName,
            reason: 'hard_question',
          })
          this.store.addAiRepliedSignature(sig)
          repliedSigs.add(sig)

          if (config.pauseReplyMessage?.trim()) {
            const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
            if (await inputBox.isVisible({ timeout: 2500 }).catch(() => false)) {
              const holdMsg = config.pauseReplyMessage.trim()
              await inputBox.click()
              await sleep(400)
              await page.keyboard.type(holdMsg, { delay: 20 })
              await sleep(400)
              await page.keyboard.press('Enter')
              await sleep(1000)
              this.store.recordAiSentText(threadKey, holdMsg)
            }
          }

          if (config.ownerNotifyUrl?.trim()) {
            await this.notifyOwnerHardQuestion(
              page,
              config.ownerNotifyUrl,
              convo.candidateName,
              lastMsg.text,
              aiReply.reason || '',
              thread.href,
            )
          }

          this.pushEvent('ai:data_updated', {})
          this.log(`❓ Câu hỏi khó từ "${convo.candidateName}" đã đẩy về bảng Chờ Chủ trả lời.`)
          continue
        }

        const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
        if (await inputBox.isVisible({ timeout: 3000 }).catch(() => false)) {
          await humanClick(inputBox)
          await sleep(randomInt(400, 800))
          await humanType(page, aiReply.reply)
          await sleep(randomInt(450, 900))
          await page.keyboard.press('Enter')
          await sleep(randomInt(1200, 2000))
          this.store.recordAiSentText(threadKey, aiReply.reply)
          this.store.addAiRepliedSignature(sig)
          repliedSigs.add(sig)
          this.log(`✅ AI đã trả lời "${convo.candidateName}": "${aiReply.reply}"`)
        }
      }
    } finally {
      await context.close().catch(() => {})
    }
  }

  async getUnreadMessageCount(accountId: string): Promise<{ count: number; error?: string }> {
    const account = this.store.getAiAccounts().find((item) => item.id === accountId)
    if (!account) return { count: 0, error: 'Không tìm thấy tài khoản Facebook' }

    const session = await this.createManagedSession(account.id)
    if (!session) return { count: 0, error: 'Tài khoản đang được một tác vụ khác sử dụng' }
    const { context, page } = session
    try {
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(3500)
      if (await this.checkLoginScreen(page)) return { count: 0, error: 'Phiên Facebook đã hết hạn' }
      await this.recoverMessengerHistory(page, account.messengerPin)
      await sleep(1500)

      const count = await page.evaluate(() => {
        const isBlueDot = (element: Element): boolean => {
          const el = element as HTMLElement
          const style = window.getComputedStyle(el)
          const rect = el.getBoundingClientRect()
          const match = (style.backgroundColor || style.color).match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
          if (!match) return false
          const red = Number(match[1]); const green = Number(match[2]); const blue = Number(match[3])
          return blue > red * 1.4 && blue > green * 1.25 && rect.width >= 5 && rect.width <= 20 && rect.height >= 5 && rect.height <= 20 && (style.borderRadius === '50%' || Math.abs(rect.width - rect.height) <= 2)
        }

        // Ưu tiên dấu hiệu trực quan: chấm xanh ở cuối dòng chat.
        const blueDots = new Set<Element>()
        for (const dot of Array.from(document.querySelectorAll('*'))) {
          if (!isBlueDot(dot)) continue
          blueDots.add(dot)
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

        // Một số giao diện Facebook chỉ để số badge, không gắn aria-label cho link.
        const links = Array.from(document.querySelectorAll('a[href*="/messages/"]')) as HTMLAnchorElement[]
        const badgeRows = new Set<HTMLElement>()
        for (const link of links) {
          const row = (link.closest('[role="row"]') || link.parentElement) as HTMLElement | null
          const badge = row?.querySelector('[role="status"], [data-visualcompletion="ignore"], span') as HTMLElement | null
          if (badge && /^\s*\d{1,3}\+?\s*$/.test(badge.textContent || '')) badgeRows.add(row || link)

          // Messenger cũng đánh dấu tin chưa đọc bằng một chấm xanh nhỏ ở mép phải.
          const blueDot = Array.from((row || link).querySelectorAll('*')).some((element) => {
            const el = element as HTMLElement
            const style = window.getComputedStyle(el)
            const rect = el.getBoundingClientRect()
            return isBlueDot(el)
          })
          if (blueDot) badgeRows.add(row || link)
        }
        return badgeRows.size
      }).catch(() => 0)
      return { count }
    } catch (error: any) {
      return { count: 0, error: error?.message || 'Không thể kiểm tra Messenger' }
    } finally {
      await context.close().catch(() => {})
    }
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
      while (Date.now() < endAt && this.outreachRunning) {
        await page.mouse.wheel(0, randomInt(260, 680)).catch(() => {})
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

  private async runOutreachBatch(): Promise<{ sent: number; rejected: number; idle: boolean; error: number }> {
    const config = this.store.getAiConfig()
    const desiredConcurrency =
      config.outreachAccountId && config.outreachAccountId !== 'rotate'
        ? 1
        : Math.max(1, Math.min(5, Math.floor(config.maxConcurrentOutreach ?? 3)))
    const accounts = this.pickOutreachAccounts(config, desiredConcurrency)
    if (accounts.length === 0) {
      this.log(`⏳ Chưa có nick Facebook chính sẵn sàng (đang bận, đang giãn cách nghỉ giữa các lượt, hết giới hạn ngày hoặc giới hạn 24h).`)
      return { sent: 0, rejected: 0, idle: true, error: 0 }
    }

    // Store prepends incoming leads, so sort by scan timestamp and take the oldest
    // still-unprocessed lead to prevent newer traffic starving earlier candidates.
    const availableLeads = this.store
      .getLeads()
      .filter((l) => l.status === 'new' && !this.claimedLeadIds.has(l.id))
      .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))
    if (availableLeads.length === 0) {
      this.log('ℹ️ Chưa có ứng viên mới từ tab "Săn UV Facebook". Sẽ tự kiểm tra lại...')
      return { sent: 0, rejected: 0, idle: true, error: 0 }
    }

    const pairCount = Math.min(accounts.length, availableLeads.length)
    const pairs = Array.from({ length: pairCount }, (_, idx) => ({
      account: accounts[idx],
      lead: availableLeads[idx],
    }))

    if (pairs.length > 1) {
      this.log(`⚡ Chạy song song ${pairs.length} luồng nick chính: ${pairs.map((p) => p.account.username).join(', ')}`)
    }

    for (const { account, lead } of pairs) {
      this.inFlightOutreachAccounts.add(account.id)
      this.claimedLeadIds.add(lead.id)
    }

    const outcomes = await Promise.all(
      pairs.map(async ({ account, lead }) => {
        try {
          const outcome = await this.processSingleOutreach(account, lead, config)
          if (outcome === 'sent') {
            this.accountLastOutreachAt.set(account.id, Date.now())
          }
          return outcome
        } finally {
          this.inFlightOutreachAccounts.delete(account.id)
          this.claimedLeadIds.delete(lead.id)
        }
      }),
    )

    return {
      sent: outcomes.filter((o) => o === 'sent').length,
      rejected: outcomes.filter((o) => o === 'rejected').length,
      idle: false,
      error: outcomes.filter((o) => o === 'error').length,
    }
  }

  private async processSingleOutreach(
    account: SocialAccount,
    lead: ReturnType<StoreService['getLeads']>[number],
    config: AiConfig,
  ): Promise<'sent' | 'rejected' | 'error'> {
    const mode = config.outreachMode || 'dm_and_friend'
    if (this.store.getAiVerdicts().some((v) => v.leadId === lead.id && v.outcome !== 'failed')) {
      this.store.updateLeadStatus(lead.id, 'read')
      return 'rejected'
    }
    this.log(`🤖 [${account.username}] AI đang thẩm định ứng viên "${lead.authorName}"...`)

    const verdict = await this.aiService.verifyAndCraftOutreach(lead.content, lead.authorName, config)
    if (!verdict.success) {
      this.log(`⚠️ Lỗi AI thẩm định: ${verdict.error}`)
      return 'error'
    }

    const priorFailed = this.store.getAiVerdicts().find((v) => v.leadId === lead.id && v.outcome === 'failed')
    const verdictData = {
      leadId: lead.id,
      authorName: lead.authorName.replace(/^[💬📌]\s*/gu, '').trim(),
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
      this.log(`⏭️ AI loại "${lead.authorName}" (${verdict.reason || 'Không phải ứng viên tìm việc'}) -> chuyển sang người tiếp sau 3 giây.`)
      return 'rejected'
    }

    const session = await this.createManagedSession(account.id)
    if (!session) {
      this.finishVerdict(verdictRecord.id, 'failed', 'Đang chờ profile rảnh; lead được giữ lại để thử tiếp')
      return 'error'
    }
    const { context, page } = session
    let sentVia: 'dm' | 'comment' | null = null

    try {
      let sent = false
      let hitDmLimit = false
      let friendRequested = false

      // Ưu tiên 1: Nếu có link trang cá nhân thật (không ẩn danh) -> vào mở trang cá nhân
      if (lead.authorUrl && lead.authorUrl.includes('facebook.com')) {
        await page.goto(lead.authorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await sleep(randomInt(2200, 3800))

        if (await this.checkLoginScreen(page)) {
          this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
          this.store.updateAccountStatus(account.id, 'CHECKPOINT')
          return 'error'
        }

        // Lướt nhẹ trang cá nhân 1-2 nhịp như người thật xem profile trước khi thao tác
        await page.mouse.wheel(0, randomInt(160, 320)).catch(() => {})
        await sleep(randomInt(900, 1600))

        const isAlreadyFriend = await page
          .locator('div[role="button"], a[role="button"]')
          .filter({ hasText: /^Bạn bè$|^Friends$/i })
          .first()
          .isVisible({ timeout: 1500 })
          .catch(() => false)

        if (config.autoAddFriendBeforeMessage !== false || mode !== 'dm_and_friend') {
          const addFriendBtn = page
            .locator('div[role="button"], a[role="button"]')
            .filter({ hasText: /^Thêm bạn bè$|^Add friend$/i })
            .first()
          if (await humanClick(addFriendBtn)) {
            friendRequested = true
            await sleep(randomInt(1400, 2400))
            this.log(`🤝 [${account.username}] Đã gửi lời mời kết bạn tới "${lead.authorName}"`)
          }
        }

        const allowSendDm =
          mode === 'dm_and_friend' || (mode === 'dm_friends_only' && isAlreadyFriend)

        if (allowSendDm) {
          const msgBtn = page
            .locator('div[role="button"], a[role="button"]')
            .filter({ hasText: /^Nhắn tin$|^Message$/i })
            .first()

          if (await humanClick(msgBtn)) {
            await sleep(randomInt(2200, 3400))
            const chatInput = page.locator('div[role="textbox"][contenteditable="true"]').last()
            if (await humanClick(chatInput)) {
              await sleep(randomInt(400, 800))
              await humanType(page, verdict.message)
              await sleep(randomInt(500, 950))
              await page.keyboard.press('Enter')
              await sleep(randomInt(1500, 2500))
              sent = true
              sentVia = 'dm'
              const currentThreadKey = this.normalizeThreadKey(page.url())
              if (currentThreadKey.includes('/messages/t/')) {
                this.store.recordAiSentText(currentThreadKey, verdict.message)
              }
              this.log(`✉️ [${account.username}] Đã nhắn tin mời việc cho "${lead.authorName}": "${verdict.message}"`)
            } else {
              // Kiểm tra xem có phải Facebook vừa khoá "Tin nhắn đang chờ 24h" không
              const limitReached = await page
                .evaluate(() => {
                  const text = (document.body?.innerText || '').toLowerCase()
                  return (
                    text.includes('đạt giới hạn về số tin nhắn đang chờ') ||
                    text.includes('số yêu cầu bạn có thể gửi trong 24 giờ') ||
                    text.includes('reached the limit') ||
                    text.includes('pending message') ||
                    text.includes('limit on message requests')
                  )
                })
                .catch(() => false)

              if (limitReached) {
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
          sent = true
          sentVia = 'dm'
          this.log(`🤝 [${account.username}] Chế độ "Chỉ nhắn Bạn bè": đã gửi Kết bạn tới "${lead.authorName}", chờ đồng ý để không dính giới hạn tin nhắn chờ.`)
        }
      }

      if (hitDmLimit) {
        // Giữ nguyên lead.status === 'new' để nick chính tiếp theo nhắn tiếp cho người này
        this.finishVerdict(
          verdictRecord.id,
          'failed',
          `Nick ${account.username} hết lượt Tin nhắn chờ 24h -> đã tạm nghỉ nick này 24h & chuyển sang nick khác`,
        )
        return 'rejected'
      }

      // Dự phòng (hoặc chế độ friend_and_comment): Bình luận bài của chính ứng viên mời tự inbox (0% dính giới hạn tin nhắn chờ)
      const isCommentFromHrPost = lead.id.startsWith('fb_cmt_')
      if (!sent && !isCommentFromHrPost && lead.postUrl && lead.postUrl.includes('facebook.com')) {
        await page.goto(lead.postUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await sleep(randomInt(2200, 3600))

        if (await this.checkLoginScreen(page)) {
          this.store.updateAccountStatus(account.id, 'CHECKPOINT')
          return 'error'
        }

        const cmtBox = page.locator('div[role="textbox"][contenteditable="true"]').first()
        if (await humanClick(cmtBox)) {
          await sleep(randomInt(400, 750))
          await humanType(page, verdict.message)
          await sleep(randomInt(500, 900))
          await page.keyboard.press('Enter')
          await sleep(randomInt(1500, 2300))
          sent = true
          sentVia = 'comment'
          this.log(`💬 [${account.username}] Đã bình luận mời việc bài của "${lead.authorName}": "${verdict.message}"`)
        }
      }

      if (sent) {
        this.leadFailureCounts.delete(lead.id)
        this.store.updateLeadStatus(lead.id, 'contacted')
        this.store.incrementAccountDailyOutreach(account.id)
        this.finishVerdict(verdictRecord.id, sentVia === 'comment' ? 'sent_comment' : 'sent_dm')
        await this.browseLikeHumanAfterChat(page, account.username, config.browseAfterOutreachSeconds ?? 50)
        return 'sent'
      } else {
        this.store.updateLeadStatus(lead.id, 'read')
        this.log(`⚠️ Không mở được khung chat hoặc bình luận cho "${lead.authorName}", chuyển sang người tiếp sau 3 giây.`)
        this.finishVerdict(verdictRecord.id, 'failed', 'Không mở được khung chat/bình luận (nút Nhắn tin bị ẩn hoặc bài của HR)')
        return 'rejected'
      }
    } catch (err: any) {
      // Lỗi mạng/proxy khi mở trang: cho thử lại tối đa 2 lần rồi bỏ qua để không kẹt vòng lặp và không tốn token AI
      const failures = (this.leadFailureCounts.get(lead.id) ?? 0) + 1
      this.leadFailureCounts.set(lead.id, failures)
      const shortMsg = String(err?.message || err).split('\n')[0]
      this.finishVerdict(verdictRecord.id, 'failed', `Lỗi mạng (lần ${failures}/2): ${shortMsg}`)
      if (failures >= 2) {
        this.store.updateLeadStatus(lead.id, 'read')
        this.leadFailureCounts.delete(lead.id)
        this.log(`⚠️ Bỏ qua "${lead.authorName}" sau ${failures} lần lỗi mạng: ${shortMsg}`)
      } else {
        this.log(`⚠️ Lỗi mở trang "${lead.authorName}" (lần ${failures}/2), sẽ thử lại: ${shortMsg}`)
      }
      return 'error'
    } finally {
      await context.close().catch(() => {})
    }
  }
}
