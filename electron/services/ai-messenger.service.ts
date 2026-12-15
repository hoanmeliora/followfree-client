import { createHash } from 'crypto'
import { BrowserContext, Page } from 'playwright'
import { AiService } from './ai.service'
import { StoreService, SocialAccount, AiVerdictOutcome, AiConfig, normalizeFacebookProfileLink } from './store.service'
import type { TelegramBridgeService } from './telegram-bridge.service'

type PushEvent = (channel: string, data: unknown) => void
type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const randomInt = (min: number, max: number): number => Math.floor(Math.random() * (max - min + 1)) + min
const pageMousePositions = new WeakMap<Page, { x: number; y: number }>()
const OUTREACH_MESSAGES_PER_ACCOUNT_TURN = 2

async function humanMoveTo(page: Page, targetX: number, targetY: number): Promise<void> {
  const start = pageMousePositions.get(page) ?? { x: randomInt(180, 420), y: randomInt(160, 360) }
  const steps = randomInt(8, 16)
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
    const jitterX = i < steps ? randomInt(-4, 4) : 0
    const jitterY = i < steps ? randomInt(-4, 4) : 0
    const x = Math.round(start.x + (targetX - start.x) * ease + jitterX)
    const y = Math.round(start.y + (targetY - start.y) * ease + jitterY)
    await page.mouse.move(x, y).catch(() => {})
    await sleep(randomInt(12, 32))
  }
  pageMousePositions.set(page, { x: targetX, y: targetY })
}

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
    await page.keyboard.type(ch, { delay: randomInt(45, 130) })
    count++
    if (count % randomInt(9, 18) === 0) {
      await sleep(randomInt(180, 450))
    }
  }
}

async function humanClick(locator: ReturnType<Page['locator']>): Promise<boolean> {
  if (!(await locator.isVisible({ timeout: 3000 }).catch(() => false))) return false
  await locator.scrollIntoViewIfNeeded().catch(() => {})
  await sleep(randomInt(350, 800))
  const page = locator.page()
  const box = await locator.boundingBox().catch(() => null)
  if (box && box.width > 4 && box.height > 4) {
    const targetX = Math.round(box.x + box.width * (0.35 + Math.random() * 0.3))
    const targetY = Math.round(box.y + box.height * (0.35 + Math.random() * 0.3))
    await humanMoveTo(page, targetX, targetY)
    await sleep(randomInt(220, 520))
    await page.mouse.down().catch(() => {})
    await sleep(randomInt(55, 135))
    await page.mouse.up().catch(() => {})
    return true
  }
  await locator.hover().catch(() => {})
  await sleep(randomInt(220, 480))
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
  private readonly claimedUserKeys = new Set<string>()
  private readonly accountLastOutreachAt = new Map<string, number>()
  private readonly accountLastSessionEndedAt = new Map<string, number>()
  private readonly leadFailureCounts = new Map<string, number>()
  private readonly watchSessions = new Map<
    string,
    { context: BrowserContext; page: Page; timer: NodeJS.Timeout | null; busy: boolean; lastPreviews: Map<string, string> }
  >()
  private readonly replyQueues = new Map<
    string,
    Array<{ threadKey: string; replyText: string; resolve: (res: { success: boolean; error?: string }) => void }>
  >()
  private readonly activeReplyWorkers = new Set<string>()
  private stopping = false
  private recentLogs: Array<{ time: string; message: string }> = []
  private telegramBridge: TelegramBridgeService | null = null

  constructor(
    private readonly store: StoreService,
    private readonly aiService: AiService,
    private readonly createManagedSession: CreateManagedSession,
    private readonly isProfileBusy: (accountId: string) => boolean,
    private readonly pushEvent: PushEvent,
  ) {}

  setTelegramBridge(bridge: TelegramBridgeService): void {
    this.telegramBridge = bridge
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

  /** Dừng các vòng tự động AI trên giao diện (vẫn giữ phiên /watch và cho phép rep từ Telegram). */
  stop(): void {
    if (this.replyRunning) this.stopReply()
    if (this.outreachRunning) this.stopOutreach()
  }

  /** Gọi khi thoát hẳn phần mềm: dừng toàn bộ AI, đóng các phiên /watch và hủy hàng đợi gửi tin. */
  shutdown(): void {
    this.stopping = true
    this.stop()
    this.stopAllWatchAccounts()
    for (const [, tasks] of this.replyQueues.entries()) {
      for (const task of tasks) {
        task.resolve({ success: false, error: 'Ứng dụng đang đóng lại.' })
      }
    }
    this.replyQueues.clear()
  }

  getWatchedAccountIds(): string[] {
    return Array.from(this.watchSessions.keys())
  }

  async startWatchAccount(accountId: string): Promise<{ success: boolean; error?: string; accountName?: string; alreadyWatching?: boolean }> {
    const account = this.store.findAccountById(accountId)
    if (!account) return { success: false, error: 'Không tìm thấy tài khoản.' }
    const label = account.displayName || account.username
    if (this.watchSessions.has(accountId)) {
      return { success: true, accountName: label, alreadyWatching: true }
    }
    if (this.watchSessions.size >= 1) {
      const watchingId = Array.from(this.watchSessions.keys())[0]
      const watchingAcc = this.store.findAccountById(watchingId)
      const watchingName = watchingAcc?.displayName || watchingAcc?.username || watchingId
      const msg = `Chỉ được mở trực tối đa 1 nick cùng lúc! Hiện đang trực "${watchingName}" — hãy bấm Đóng trước rồi mở "${label}".`
      this.log(`⚠️ ${msg}`)
      return { success: false, error: msg }
    }
    if (this.isProfileBusy(accountId)) {
      const msg = `Nick "${label}" đang hoạt động tác vụ khác trên màn hình (nhắn tin / đăng bài / quét). Vui lòng đợi lượt đó xong rồi mở trực!`
      this.log(`⏳ ${msg}`)
      return { success: false, error: msg }
    }

    const session = await this.createManagedSession(accountId).catch((err: any) => {
      const reason = err?.message || 'Lỗi không xác định'
      this.log(`❌ Không mở được trình duyệt trực "${label}": ${reason}`)
      return null
    })
    if (!session) {
      const msg = `Không mở được trình duyệt cho "${label}" (có thể đã đủ 4 luồng trình duyệt đang mở trên màn hình hoặc lỗi proxy/profile).`
      this.log(`⚠️ ${msg}`)
      return { success: false, error: msg }
    }
    const { context, page } = session

    try {
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(3500)
      await this.recoverMessengerHistory(page, account.messengerPin)

      if (await this.checkLoginScreen(page)) {
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        await context.close().catch(() => {})
        return { success: false, error: `Nick ${label} hết phiên đăng nhập (CHECKPOINT).` }
      }

      const detectedName = await this.detectOwnFacebookName(page, account)
      const finalLabel = detectedName || account.displayName || account.username

      const watchEntry = {
        context,
        page,
        timer: null as NodeJS.Timeout | null,
        busy: false,
        lastPreviews: new Map<string, string>(),
      }
      this.watchSessions.set(accountId, watchEntry)
      context.on('close', () => {
        const entry = this.watchSessions.get(accountId)
        if (entry?.timer) clearInterval(entry.timer)
        this.watchSessions.delete(accountId)
      })

      this.log(`👁️ [${finalLabel}] Đã mở chế độ trực Messenger liên tục (nhịp người thật 8–15s, không reload).`)
      const scheduleWatchPoll = () => {
        const current = this.watchSessions.get(accountId)
        if (!current) return
        current.timer = setTimeout(async () => {
          await this.pollWatchAccount(accountId)
          scheduleWatchPoll()
        }, randomInt(8500, 14500))
      }
      void this.pollWatchAccount(accountId).then(() => scheduleWatchPoll())

      return { success: true, accountName: finalLabel }
    } catch (err: any) {
      await context.close().catch(() => {})
      this.watchSessions.delete(accountId)
      return { success: false, error: err?.message || 'Lỗi khi mở chế độ trực Messenger' }
    }
  }

  async stopWatchAccount(accountId: string): Promise<{ success: boolean; accountName?: string }> {
    const entry = this.watchSessions.get(accountId)
    const account = this.store.findAccountById(accountId)
    const label = account?.displayName || account?.username || accountId
    if (!entry) return { success: true, accountName: label }
    if (entry.timer) clearTimeout(entry.timer)
    this.watchSessions.delete(accountId)
    await Promise.race([entry.context.close().catch(() => {}), sleep(3000)])
    this.log(`⏹️ [${label}] Đã đóng chế độ trực Messenger.`)
    return { success: true, accountName: label }
  }

  private stopAllWatchAccounts(): void {
    for (const id of Array.from(this.watchSessions.keys())) {
      void this.stopWatchAccount(id)
    }
  }

  private async detectOwnFacebookName(page: Page, account: SocialAccount): Promise<string> {
    if (account.displayName) return account.displayName
    const detected = await page.evaluate(() => {
      const ignore = /^(facebook|messenger|tài khoản|account|trang cá nhân của bạn|your profile|menu|thông báo|notifications)$/i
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
            // ignore
          }
        }
      }
      return ''
    }).catch(() => '')
    if (detected) {
      this.store.updateAccountDisplayName(account.id, detected)
    }
    return detected
  }

  private async pollWatchAccount(accountId: string): Promise<void> {
    const entry = this.watchSessions.get(accountId)
    if (!entry || entry.busy || entry.page.isClosed()) return
    const account = this.store.findAccountById(accountId)
    if (!account) {
      await this.stopWatchAccount(accountId)
      return
    }

    entry.busy = true
    try {
      const { page } = entry
      if (!page.url().includes('/messages/t')) {
        await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
        await sleep(2500)
      }

      // Đảm bảo đang đứng ở tab "Chưa đọc" để chỉ thấy các tin mới đến
      await page.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll('[role="button"], [role="tab"], button, a, span')) as HTMLElement[]
        for (const el of candidates) {
          if (el.closest('div[role="main"]')) continue
          const txt = (el.innerText || el.textContent || '').trim().toLowerCase()
          if (txt !== 'chưa đọc' && txt !== 'unread') continue
          const rect = el.getBoundingClientRect()
          if (rect.width < 20 || rect.height < 16 || rect.left > window.innerWidth * 0.45 || rect.top > 320) continue
          const target = (el.closest('[role="button"], [role="tab"], button, a') as HTMLElement) || el
          const pressed = target.getAttribute('aria-selected') === 'true' || target.getAttribute('aria-pressed') === 'true'
          if (!pressed) target.click()
          return
        }
      }).catch(() => {})

      const unreadList = await page.evaluate(() => {
        const out: Array<{ href: string; label: string; preview: string }> = []
        const links = Array.from(document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]')) as HTMLAnchorElement[]
        const ignoreLabel = /^(đoạn chat|chats?|chưa đọc|unread|đang hoạt động|active now|tin nhắn mới|·)$/i
        for (const a of links) {
          if (a.closest('div[role="main"]')) continue
          const rect = a.getBoundingClientRect()
          if (rect.width < 40 || rect.height < 20 || rect.left > window.innerWidth * 0.45) continue
          const href = (a.href || '').split('?')[0]
          if (!href || !/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(href)) continue
          const row = a.closest('[role="row"]') || a
          const lines = ((row as HTMLElement).innerText || a.innerText || '')
            .split('\n')
            .map((s) => s.trim())
            .filter((s) => s.length > 0 && !ignoreLabel.test(s))
          const avatarAlt = (row.querySelector('img[alt]')?.getAttribute('alt') || '').trim()
          const label = (lines[0] && !ignoreLabel.test(lines[0]) ? lines[0] : '') || avatarAlt || 'Ứng viên'
          const preview = lines.slice(1, 3).join(' • ') || 'Có tin nhắn mới'
          out.push({ href, label, preview })
        }
        return out
      }).catch(() => [] as Array<{ href: string; label: string; preview: string }>)

      const accountLabel = account.displayName || account.username

      // Nếu đang đứng sẵn trong 1 đoạn chat mở ở cột phải, kiểm tra luôn tin nhắn mới tại chỗ (phòng trường hợp Facebook tự đánh dấu đã đọc nên không còn ở tab Chưa đọc)
      const currentTidMatch = page.url().match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
      if (currentTidMatch?.[1]) {
        const activePanel = await this.readActiveChatPanel(page, '')
        if (activePanel.messages.length > 0) {
          const activeThreadUrl = page.url().split('?')[0]
          const activeThreadKey = this.normalizeThreadKey(activeThreadUrl)
          const latestMsg = activePanel.messages[activePanel.messages.length - 1]
          if (latestMsg?.sender === 'them') {
            this.store.upsertAiInboxItem({
              threadKey: activeThreadKey,
              threadUrl: activeThreadUrl,
              accountId: account.id,
              accountUsername: accountLabel,
              candidateName: activePanel.candidateName,
              lastMessage: latestMsg.text,
              status: 'unread',
              updatedAt: Date.now(),
              messages: activePanel.messages.slice(-25),
            })
            await this.telegramBridge?.syncThreadMessages({
              threadKey: activeThreadKey,
              threadUrl: activeThreadUrl,
              candidateProfileUrl: activePanel.profileUrl,
              presenceStatus: activePanel.presenceStatus,
              accountId: account.id,
              accountLabel,
              candidateName: activePanel.candidateName,
              messages: activePanel.messages.slice(-15),
            })
          }
        }
      }

      const changed = unreadList.filter((t) => {
        const key = this.normalizeThreadKey(t.href)
        const sig = `${t.label}|${t.preview}`
        return entry.lastPreviews.get(key) !== sig
      })
      if (changed.length === 0) return

      for (const thread of changed.slice(0, 3)) {
        if (!this.watchSessions.has(accountId) || page.isClosed()) break
        const threadKey = this.normalizeThreadKey(thread.href)
        entry.lastPreviews.set(threadKey, `${thread.label}|${thread.preview}`)

        const tidMatch = thread.href.match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
        const tid = tidMatch?.[1] || ''
        let clickedThread = false
        if (tid) {
          const threadLink = page.locator(`a[href*="/t/${tid}"]`).first()
          if (await threadLink.isVisible({ timeout: 1500 }).catch(() => false)) {
            clickedThread = await humanClick(threadLink)
          }
        }
        if (!clickedThread) {
          await page.goto(thread.href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
        }
        await page.waitForSelector('div[role="main"]', { timeout: 6000 }).catch(() => {})
        await sleep(randomInt(1800, 2800))
        await this.recoverMessengerHistory(page, account.messengerPin)

        const convo = await this.readActiveChatPanel(page, thread.label)

        const finalMsgs = convo.messages.length > 0 ? convo.messages : [{ sender: 'them' as const, text: thread.preview }]
        this.store.upsertAiInboxItem({
          threadKey,
          threadUrl: thread.href,
          accountId: account.id,
          accountUsername: accountLabel,
          candidateName: convo.candidateName,
          lastMessage: finalMsgs[finalMsgs.length - 1]?.text || thread.preview,
          status: 'unread',
          updatedAt: Date.now(),
          messages: finalMsgs.slice(-25),
        })
        this.pushEvent('ai:data_updated', {})
        await this.telegramBridge?.syncThreadMessages({
          threadKey,
          threadUrl: thread.href,
          candidateProfileUrl: convo.profileUrl,
          presenceStatus: convo.presenceStatus,
          accountId: account.id,
          accountLabel,
          candidateName: convo.candidateName,
          messages: finalMsgs.slice(-15),
        })
      }
    } finally {
      if (this.watchSessions.has(accountId)) {
        entry.busy = false
      }
    }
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
      if (exact) return !this.isProfileBusy(exact.id) && !this.watchSessions.has(exact.id) ? exact : null
    }
    // Xoay vòng qua tất cả nick chính đang rảnh để trực Messenger cho cả 2-3 nick
    const available = fbAccounts.filter((a) => !this.isProfileBusy(a.id) && !this.watchSessions.has(a.id))
    if (available.length === 0) return null
    const chosen = available[this.replyRotationIndex % available.length]
    this.replyRotationIndex = (this.replyRotationIndex + 1) % available.length
    return chosen
  }

  private isAccountReadyForOutreach(account: SocialAccount, config: AiConfig, now: number): boolean {
    if ((account.platform || '').toUpperCase() !== 'FACEBOOK' || account.status !== 'ACTIVE') return false
    if (this.isProfileBusy(account.id) || this.watchSessions.has(account.id) || this.inFlightOutreachAccounts.has(account.id)) return false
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
      await sleep(1500)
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

    if (await this.checkLoginScreen(page)) return 'checkpoint'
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
  ): Promise<'ok' | 'checkpoint' | 'warning'> {
    let clickedIntoAuthor = false
    if (postUrl && postUrl.includes('facebook.com')) {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
      await sleep(randomInt(2400, 4000))
      if (await this.checkLoginScreen(page)) return 'checkpoint'
      await this.checkSecurityWarningPopup(page, account)
      await page.mouse.wheel(0, randomInt(220, 450)).catch(() => {})
      await sleep(randomInt(1800, 3200))

      // Thử click trực tiếp vào link tên tác giả trên bài viết để tạo click + Referer tự nhiên
      const uidMatch = authorUrl.match(/(?:\/user\/|[?&]id=)(\d+)/i)
      const slugMatch = !uidMatch ? authorUrl.match(/facebook\.com\/([^/?#]+)/i) : null
      const matchToken = uidMatch?.[1] || (slugMatch?.[1] && slugMatch[1] !== 'groups' ? slugMatch[1] : '')
      const cleanName = authorName.replace(/^[💬📌]\s*/gu, '').trim()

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
      await page.goto(authorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await sleep(randomInt(2600, 4400))
    }

    if (await this.checkLoginScreen(page)) return 'checkpoint'
    await this.checkSecurityWarningPopup(page, account)
    return 'ok'
  }

  private async readProfileNaturally(page: Page): Promise<void> {
    const scrolls = randomInt(2, 4)
    for (let i = 0; i < scrolls; i++) {
      await page.mouse.wheel(0, randomInt(240, 480)).catch(() => {})
      await sleep(randomInt(2200, 4200))
    }
    // Kéo ngược lên đầu trang cá nhân nơi chứa nút Nhắn tin / Kết bạn
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' })).catch(() => {})
    await sleep(randomInt(1500, 2600))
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
      const cleanPin = pin.trim()
      if (inputCount >= 6) {
        const digits = cleanPin.split('')
        for (let i = 0; i < Math.min(6, digits.length); i += 1) {
          await inputs.nth(i).fill(digits[i]).catch(() => {})
        }
      } else {
        if (inputCount > 0) {
          await inputs.first().click().catch(() => {})
          await page.keyboard.type(cleanPin, { delay: 80 }).catch(() => {})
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
    const clean = (url || '').split('?')[0].split('#')[0].replace(/\/+$/, '')
    return clean.replace(/^https?:\/\/(?:web|m|mbasic|touch)\.facebook\.com/i, 'https://www.facebook.com')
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
        config.replyAccountId && config.replyAccountId.trim()
          ? accounts.filter((a) => a.id === config.replyAccountId)
          : accounts
      if (targets.length === 0) {
        return { success: false, error: 'Chưa có nick chính nào đang ACTIVE để kiểm tra.' }
      }

      let totalUnread = 0
      const details: string[] = []
      for (const acc of targets) {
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

  private async readActiveChatPanel(
    page: Page,
    fallbackLabel: string,
  ): Promise<{ candidateName: string; presenceStatus: string; profileUrl: string; messages: Array<{ sender: 'them' | 'me'; text: string }> }> {
    return page
      .evaluate((fbLabel: string) => {
        const invalidNames =
          /^(đoạn chat|chats?|messenger|facebook|bạn|you|ứng viên|trang cá nhân|profile|đang hoạt động|active now|thông tin về đoạn chat)$/i
        let headerName = ''
        for (const sel of [
          'div[role="main"] h1',
          'div[role="main"] h2 span',
          'div[role="main"] h2',
          'div[role="main"] a[role="link"] span',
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
            document.querySelectorAll('div[role="main"] [aria-label*="Đang hoạt động" i], div[role="main"] [aria-label*="Active now" i]'),
          )[0]
          if (greenDot) presenceStatus = '🟢 Đang online'
        }

        let profileUrl = ''
        for (const a of Array.from(document.querySelectorAll('div[role="main"] a[href], div[role="complementary"] a[href]')) as HTMLAnchorElement[]) {
          const rawHref = a.getAttribute('href') || a.href || ''
          if (!rawHref) continue
          const full = rawHref.startsWith('http') ? rawHref : `https://www.facebook.com${rawHref.startsWith('/') ? '' : '/'}${rawHref}`
          if (!full.includes('facebook.com/') || /\/(messages|groups|watch|marketplace|help|settings|policies|privacy|l\.php)\b/i.test(full)) continue
          profileUrl = full.includes('profile.php') ? full.replace(/&.*$/, '') : full.split('?')[0].replace(/\/+$/, '')
          break
        }

        const messages: Array<{ sender: 'them' | 'me'; text: string }> = []
        const mainEl = document.querySelector('div[role="main"]')
        const midX = mainEl ? mainEl.getBoundingClientRect().left + mainEl.getBoundingClientRect().width / 2 : window.innerWidth * 0.65
        const noisePattern =
          /^(đã xem|đã gửi|đã nhận|sent|delivered|seen|you sent|bạn đã gửi|đang nhập|\d{1,2}:\d{2}(\s*(am|pm|sa|ch))?|hôm nay|hôm qua|enter)$/i
        for (const row of (Array.from(document.querySelectorAll('div[role="main"] div[role="row"]')) as HTMLElement[]).slice(-15)) {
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
          if (pickedText && pickedEl) {
            const rect = pickedEl.getBoundingClientRect()
            messages.push({ sender: rect.left + rect.width / 2 > midX ? 'me' : 'them', text: pickedText })
          }
        }
        return { candidateName: headerName, presenceStatus, profileUrl, messages }
      }, fallbackLabel)
      .catch(() => ({
        candidateName: fallbackLabel || 'Ứng viên',
        presenceStatus: '⚫ Offline / Ẩn trạng thái',
        profileUrl: '',
        messages: [] as Array<{ sender: 'them' | 'me'; text: string }>,
      }))
  }

  private resolveThreadTarget(
    threadKey: string,
  ): { threadKey: string; threadUrl: string; accountId: string; candidateName: string } | null {
    const inboxItem = this.store.getAiInboxItems().find((x) => x.threadKey === threadKey)
    if (inboxItem) {
      return {
        threadKey: inboxItem.threadKey,
        threadUrl: inboxItem.threadUrl,
        accountId: inboxItem.accountId,
        candidateName: inboxItem.candidateName,
      }
    }
    const tgBinding = this.store.getTelegramTopicBinding(threadKey)
    if (tgBinding) {
      return {
        threadKey: tgBinding.threadKey,
        threadUrl: tgBinding.threadUrl,
        accountId: tgBinding.accountId,
        candidateName: tgBinding.candidateName,
      }
    }
    return null
  }

  async sendDirectReplyFromMobile(
    threadKey: string,
    replyText: string,
  ): Promise<{ success: boolean; error?: string }> {
    if (this.stopping) return { success: false, error: 'Ứng dụng đang đóng lại.' }
    const cleanText = (replyText || '').trim()
    if (!cleanText) return { success: false, error: 'Nội dung tin nhắn không được để trống.' }

    const item = this.resolveThreadTarget(threadKey)
    if (!item) return { success: false, error: 'Không tìm thấy cuộc trò chuyện này.' }

    const account = this.store.findAccountById(item.accountId)
    if (!account) return { success: false, error: 'Không tìm thấy tài khoản Facebook phụ trách đoạn chat này.' }

    return new Promise((resolve) => {
      const queue = this.replyQueues.get(account.id) || []
      queue.push({ threadKey, replyText: cleanText, resolve })
      this.replyQueues.set(account.id, queue)
      if (!this.activeReplyWorkers.has(account.id)) {
        void this.processAccountReplyQueue(account.id)
      }
    })
  }

  private async processAccountReplyQueue(accountId: string): Promise<void> {
    if (this.activeReplyWorkers.has(accountId)) return
    this.activeReplyWorkers.add(accountId)

    const account = this.store.findAccountById(accountId)
    if (!account) {
      const orphaned = this.replyQueues.get(accountId) || []
      this.replyQueues.delete(accountId)
      for (const task of orphaned) task.resolve({ success: false, error: 'Không tìm thấy tài khoản Facebook.' })
      this.activeReplyWorkers.delete(accountId)
      return
    }

    const accountLabel = account.displayName || account.username
    const watchEntry = this.watchSessions.get(account.id)
    let ownsContext = false
    let context: BrowserContext | null = null
    let page: Page | null = null

    try {
      if (watchEntry && !watchEntry.page.isClosed()) {
        for (let i = 0; i < 20 && watchEntry.busy; i++) {
          await sleep(300)
        }
        watchEntry.busy = true
        context = watchEntry.context
        page = watchEntry.page
      } else {
        if (this.isProfileBusy(account.id)) {
          const waiting = this.replyQueues.get(accountId) || []
          this.replyQueues.delete(accountId)
          for (const task of waiting) {
            task.resolve({ success: false, error: `Nick ${accountLabel} đang bận tác vụ khác, vui lòng thử lại sau 10–20 giây!` })
          }
          return
        }
        const session = await this.createManagedSession(account.id)
        if (!session) {
          const waiting = this.replyQueues.get(accountId) || []
          this.replyQueues.delete(accountId)
          for (const task of waiting) task.resolve({ success: false, error: 'Không khởi tạo được trình duyệt cho nick này.' })
          return
        }
        ownsContext = true
        context = session.context
        page = session.page
      }

      let lastActiveItem: { threadKey: string; threadUrl: string; candidateName: string } | null = null
      let lastIncomingSig = ''
      let lastActivityAt = Date.now()
      const HOLD_AFTER_REPLY_MS = 60_000

      while (!this.stopping && page && !page.isClosed()) {
        const queue = this.replyQueues.get(accountId) || []
        const task = queue.shift()

        if (task) {
          const item = this.resolveThreadTarget(task.threadKey)
          if (!item) {
            task.resolve({ success: false, error: 'Không tìm thấy cuộc trò chuyện này.' })
            continue
          }
          const sendRes = await this.typeAndSendReplyOnPage(page, account, item, task.replyText)
          task.resolve(sendRes)
          lastActivityAt = Date.now()
          if (sendRes.success) {
            lastActiveItem = { threadKey: item.threadKey, threadUrl: item.threadUrl, candidateName: item.candidateName }
          }
          continue
        }

        // Nếu đang bật /watch thì không cần tự giữ vòng 60s ở đây vì /watch đã giữ sẵn cửa sổ
        if (!ownsContext) break

        // Giữ trình duyệt mở thêm 1 phút (60s) để: (1) nhận thêm tin Chủ gõ tiếp, (2) nghe khách trả lời lại ngay
        const elapsed = Date.now() - lastActivityAt
        if (elapsed >= HOLD_AFTER_REPLY_MS) break

        await sleep(2500)
        const pendingAfterSleep = this.replyQueues.get(accountId) || []
        if (pendingAfterSleep.length > 0) continue

        // Mỗi ~7.5 giây kiểm tra xem khách ở khung chat đang mở có vừa nhắn lại không
        if (lastActiveItem && Math.floor(elapsed / 2500) % 3 === 0) {
          const panel = await this.readActiveChatPanel(page, lastActiveItem.candidateName)
          const latestMsg = panel.messages[panel.messages.length - 1]
          if (latestMsg && latestMsg.sender === 'them') {
            const incomingSig = `${panel.messages.length}|${latestMsg.text}`
            if (incomingSig !== lastIncomingSig) {
              lastIncomingSig = incomingSig
              lastActivityAt = Date.now() // Reset thêm 1 phút khi khách vừa trả lời lại!
              this.store.upsertAiInboxItem({
                threadKey: lastActiveItem.threadKey,
                threadUrl: lastActiveItem.threadUrl,
                accountId: account.id,
                accountUsername: accountLabel,
                candidateName: panel.candidateName || lastActiveItem.candidateName,
                lastMessage: latestMsg.text,
                status: 'unread',
                updatedAt: Date.now(),
                messages: panel.messages.slice(-25),
              })
              await this.telegramBridge?.syncThreadMessages({
                threadKey: lastActiveItem.threadKey,
                threadUrl: lastActiveItem.threadUrl,
                candidateProfileUrl: panel.profileUrl,
                presenceStatus: panel.presenceStatus,
                accountId: account.id,
                accountLabel,
                candidateName: panel.candidateName || lastActiveItem.candidateName,
                messages: panel.messages.slice(-15),
              })
            }
          }
        }
      }
    } finally {
      if (ownsContext && context) {
        await context.close().catch(() => {})
      } else if (watchEntry) {
        watchEntry.busy = false
      }
      this.activeReplyWorkers.delete(accountId)
      if (!this.stopping && (this.replyQueues.get(accountId)?.length || 0) > 0) {
        void this.processAccountReplyQueue(accountId)
      }
    }
  }

  private async typeAndSendReplyOnPage(
    page: Page,
    account: SocialAccount,
    item: { threadKey: string; threadUrl: string; candidateName: string },
    cleanText: string,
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

      if (!foundBox) {
        if (page.url().includes('/messages/') && threadId) {
          const leftLink = page.locator(`a[href*="/t/${threadId}"]`).first()
          if (await leftLink.isVisible({ timeout: 1200 }).catch(() => false)) {
            await humanClick(leftLink)
            await sleep(2000)
            await this.recoverMessengerHistory(page, account.messengerPin)
            await tryFindComposer(1200)
          }
        }
      }

      if (!foundBox) {
        await page.goto(item.threadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await page.waitForSelector('div[role="main"], div[role="textbox"][contenteditable="true"]', { timeout: 10000 }).catch(() => {})
        await sleep(randomInt(2000, 3000))
        await this.recoverMessengerHistory(page, account.messengerPin)
        await sleep(800)

        if (await this.checkLoginScreen(page)) {
          this.store.updateAccountStatus(account.id, 'CHECKPOINT')
          return { success: false, error: `Nick ${account.username} bị hết phiên đăng nhập (CHECKPOINT).` }
        }
        await tryFindComposer(1200)
      }

      // Nếu vào thẳng URL (nhất là link E2EE) chưa hiện khung chat/ô nhập -> đi từ /messages/t/ rồi bấm thẳng vào người nhận hoặc tìm kiếm theo tên
      if (!foundBox) {
        this.log(`🔎 [${account.displayName || account.username}] Vào /messages/t/ để mở đúng đoạn chat của "${item.candidateName}"...`)
        await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 30000 })
        await sleep(3500)
        await this.recoverMessengerHistory(page, account.messengerPin)

        const clickedLeft = await page.evaluate(({ tid, targetName }: { tid: string; targetName: string }) => {
          if (tid) {
            const byId = document.querySelector(`a[href*="/t/${tid}"]`) as HTMLElement | null
            if (byId && !byId.closest('div[role="main"]')) {
              byId.click()
              return true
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
                target.click()
                return true
              }
            }
          }
          return false
        }, { tid: threadId, targetName: item.candidateName }).catch(() => false)

        if (clickedLeft) {
          await sleep(2500)
          await this.recoverMessengerHistory(page, account.messengerPin)
          await tryFindComposer(1500)
        }

        if (!foundBox && item.candidateName && item.candidateName !== 'Ứng viên') {
          const searchInput = page.locator('input[type="search"], input[placeholder*="Tìm kiếm" i], input[placeholder*="Search" i]').first()
          if (await searchInput.isVisible({ timeout: 2000 }).catch(() => false)) {
            await searchInput.click()
            await sleep(300)
            await searchInput.fill(item.candidateName)
            await sleep(2200)
            const clickedSearch = await page.evaluate((targetName: string) => {
              const cleanTarget = targetName.trim().toLowerCase()
              const options = Array.from(document.querySelectorAll('[role="option"], [role="listbox"] a, [role="listbox"] [role="row"], ul li a')) as HTMLElement[]
              for (const opt of options) {
                const txt = (opt.innerText || '').toLowerCase()
                if (txt.includes(cleanTarget)) {
                  opt.click()
                  return true
                }
              }
              return false
            }, item.candidateName).catch(() => false)
            if (clickedSearch) {
              await sleep(2500)
              await this.recoverMessengerHistory(page, account.messengerPin)
              await tryFindComposer(1500)
            }
          }
        }
      }

      if (!foundBox) {
        await page.waitForSelector('div[role="textbox"][contenteditable="true"], [data-lexical-editor="true"]', { timeout: 4000 }).catch(() => {})
        await tryFindComposer(1000)
      }

      if (!foundBox || !(await humanClick(inputBox))) {
        return { success: false, error: `Không mở được khung chat của "${item.candidateName}" trên nick ${account.displayName || account.username}.` }
      }

      await sleep(randomInt(300, 600))
      await humanType(page, cleanText)
      await sleep(randomInt(350, 750))
      await page.keyboard.press('Enter')
      await sleep(randomInt(1000, 1600))

      this.store.recordAiSentText(item.threadKey, cleanText)
      this.store.appendAiInboxMessage(item.threadKey, { sender: 'me', text: cleanText })
      this.store.pauseAiThread({
        threadKey: item.threadKey,
        threadUrl: item.threadUrl,
        candidateName: item.candidateName,
        reason: 'owner_takeover',
      })
      this.pushEvent('ai:data_updated', {})
      this.log(`📱 [Telegram -> ${account.displayName || account.username}] Chủ vừa nhắn tới "${item.candidateName}": "${cleanText}"`)
      return { success: true }
    } catch (err: any) {
      return { success: false, error: err?.message || 'Lỗi khi gửi tin nhắn qua trình duyệt' }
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

    try {
      this.log(`💬 [${account.displayName || account.username}] Đang kiểm tra tin nhắn Messenger mới đến...`)
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(4000)
      await this.recoverMessengerHistory(page, account.messengerPin)

      if (await this.checkLoginScreen(page)) {
        this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return 0
      }

      // Lấy tên Facebook thật của tài khoản đang đăng nhập để hiển thị thay cho ID FB_...
      let detectedAccountName = account.displayName || ''
      if (!detectedAccountName) {
        detectedAccountName = await page.evaluate(() => {
          const ignore = /^(facebook|messenger|tài khoản|account|trang cá nhân của bạn|your profile|menu|thông báo|notifications)$/i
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
              if (alt && alt.length >= 2 && alt.length <= 60 && !ignore.test(alt)) {
                return alt
              }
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
        }).catch(() => '')

        if (!detectedAccountName) {
          await page.goto('https://www.facebook.com/me', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
          await sleep(2500)
          detectedAccountName = await page.evaluate(() => {
            const h1 = document.querySelector('h1')
            const txt = (h1?.textContent || '').trim()
            if (txt && txt.length >= 2 && txt.length <= 60 && !/facebook/i.test(txt)) return txt
            const title = (document.title || '').replace(/\s*\|\s*facebook.*$/i, '').trim()
            return title && !/facebook/i.test(title) ? title : ''
          }).catch(() => '')
          await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
          await sleep(3000)
        }
      }

      if (detectedAccountName) {
        this.store.updateAccountDisplayName(account.id, detectedAccountName)
      }
      const accountLabel = detectedAccountName || account.displayName || account.username

      // Ưu tiên bấm sang tab "Chưa đọc" / "Unread" ở cột trái Messenger để lấy chính xác toàn bộ tin nhắn chưa đọc
      const switchedToUnreadTab = await page.evaluate(() => {
        const candidates = Array.from(
          document.querySelectorAll('[role="button"], [role="tab"], button, a, span')
        ) as HTMLElement[]
        for (const el of candidates) {
          if (el.closest('div[role="main"]')) continue
          const txt = (el.innerText || el.textContent || '').trim().toLowerCase()
          if (txt !== 'chưa đọc' && txt !== 'unread') continue
          const rect = el.getBoundingClientRect()
          if (rect.width < 20 || rect.height < 16 || rect.left > window.innerWidth * 0.45 || rect.top > 320) continue
          const target = (el.closest('[role="button"], [role="tab"], button, a') as HTMLElement) || el
          target.click()
          return true
        }
        return false
      }).catch(() => false)

      if (switchedToUnreadTab) {
        this.log(`🔎 [${account.username}] Đã chuyển sang tab "Chưa đọc" để kiểm tra tin nhắn mới.`)
        await sleep(2500)
      }

      // Nếu đã ở tab "Chưa đọc", toàn bộ hội thoại ở cột trái đều là chưa đọc; nếu không thấy tab thì fallback check theo badge/bold/dot/top 3
      let unreadThreads = await page.evaluate((inUnreadTab: boolean) => {
        const results: Array<{ href: string; label: string; preview: string }> = []
        const links = Array.from(document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]')) as HTMLAnchorElement[]
        let seenIndex = 0
        for (const a of links) {
          if (a.closest('div[role="main"]')) continue
          const rect = a.getBoundingClientRect()
          if (rect.width < 40 || rect.height < 20 || rect.left > window.innerWidth * 0.45) continue

          const href = (a.href || '').split('?')[0]
          // BẮT BUỘC phải có ID đoạn chat phía sau /messages/t/ hoặc /messages/e2ee/t/, bỏ qua link chung /messages/t/
          if (!href || !/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(href)) continue

          const row = a.closest('[role="row"]') || a
          const rawText = ((row as HTMLElement).innerText || a.innerText || '')
          const ignoreLabel = /^(đoạn chat|chats?|chưa đọc|unread|đang hoạt động|active now|tin nhắn mới|·)$/i
          const lines = rawText
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !ignoreLabel.test(line))
          const avatarAlt = (row.querySelector('img[alt]')?.getAttribute('alt') || '').trim()
          const candidateLabel =
            (lines[0] && !ignoreLabel.test(lines[0]) ? lines[0] : '') ||
            (avatarAlt && !ignoreLabel.test(avatarAlt) ? avatarAlt : '') ||
            'Ứng viên'
          const preview = lines.slice(1, 3).join(' • ') || ''

          if (inUnreadTab) {
            results.push({
              href,
              label: candidateLabel,
              preview: preview || 'Có tin nhắn mới',
            })
            continue
          }

          const aria = (a.getAttribute('aria-label') || row.getAttribute('aria-label') || '').toLowerCase()
          const hasUnreadBadge = Boolean(row.querySelector('[aria-label*="chưa đọc" i], [aria-label*="unread" i]'))

          // Kiểm tra chữ in đậm hoặc chấm xanh (Facebook Web mới thường không gắn aria-label "unread")
          let hasBoldOrDot = false
          const spans = Array.from(row.querySelectorAll('span')) as HTMLElement[]
          for (const sp of spans) {
            const fw = parseInt(window.getComputedStyle(sp).fontWeight || '400', 10)
            if (!Number.isNaN(fw) && fw >= 600 && (sp.innerText || '').trim().length > 0) {
              // Bỏ qua dòng đầu tiên là tên (vốn hay bold), chỉ check dòng tin nhắn xem trước hoặc badge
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
                if (bg && (bg.includes('0, 132, 255') || bg.includes('8, 102, 255') || bg.includes('24, 119, 242') || bg.includes('0, 100, 224'))) {
                  hasBoldOrDot = true
                  break
                }
              }
            }
          }

          const isOutgoingPreview = /^(bạn|you)\s*:/i.test(preview)
          const isTopIncoming = seenIndex < 3 && preview.length > 0 && !isOutgoingPreview
          seenIndex += 1

          const isUnread = aria.includes('chưa đọc') || aria.includes('unread') || hasUnreadBadge || hasBoldOrDot || isTopIncoming
          if (isUnread) {
            results.push({
              href,
              label: candidateLabel,
              preview: preview || 'Có tin nhắn mới',
            })
          }
        }
        const unique = new Map<string, { href: string; label: string; preview: string }>()
        for (const r of results) if (!unique.has(r.href)) unique.set(r.href, r)
        return Array.from(unique.values())
      }, switchedToUnreadTab).catch(() => [] as Array<{ href: string; label: string; preview: string }>)

      // Fallback nếu Facebook dùng click JS trên [role="row"] thay vì gắn URL đầy đủ vào thẻ <a>
      if (switchedToUnreadTab && unreadThreads.length === 0) {
        const rowTexts = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll('[role="row"], [role="listitem"]')) as HTMLElement[]
          const out: Array<{ idx: number; label: string; preview: string }> = []
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i]
            if (r.closest('div[role="main"]')) continue
            const rect = r.getBoundingClientRect()
            if (rect.left > window.innerWidth * 0.45 || rect.top < 110 || rect.height < 44 || rect.width < 120) continue
            const lines = (r.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean)
            if (lines.length === 0) continue
            out.push({ idx: i, label: lines[0] || 'Ứng viên', preview: lines.slice(1, 3).join(' • ') || 'Có tin nhắn mới' })
            if (out.length >= 4) break
          }
          return out
        }).catch(() => [] as Array<{ idx: number; label: string; preview: string }>)

        for (const item of rowTexts) {
          await page.evaluate((idx: number) => {
            const rows = Array.from(document.querySelectorAll('[role="row"], [role="listitem"]')) as HTMLElement[]
            const target = rows[idx]
            if (target) {
              const clickable = (target.querySelector('a, [role="link"], [role="button"]') as HTMLElement) || target
              clickable.click()
            }
          }, item.idx).catch(() => {})
          await sleep(1800)
          const currentUrl = page.url().split('?')[0]
          if (/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(currentUrl)) {
            unreadThreads.push({ href: currentUrl, label: item.label, preview: item.preview })
          }
        }
      }

      if (unreadThreads.length === 0) {
        this.log(`✅ [${accountLabel}] Đã kiểm tra Messenger, hiện chưa có tin nhắn chưa đọc mới.`)
        return 0
      }

      // Đẩy ngay toàn bộ tin chưa đọc lên Bảng Gom Tin Nhắn Tập Trung
      const now = Date.now()
      for (const t of unreadThreads) {
        this.store.upsertAiInboxItem({
          threadKey: this.normalizeThreadKey(t.href),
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
      this.log(`📩 Phát hiện ${unreadThreads.length} tin nhắn chưa đọc trên ${account.username}`)
      const repliedSigs = new Set(this.store.getAiRepliedSignatures())
      const faqItems = this.store.getAiFaqItems()

      for (const thread of threadsToProcess) {
        if ((!this.replyRunning && !forceManualCheck) || page.isClosed()) break
        const threadKey = this.normalizeThreadKey(thread.href)

        await page.goto(thread.href, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await page.waitForSelector('div[role="main"]', { timeout: 8000 }).catch(() => {})
        await sleep(2500)
        await this.recoverMessengerHistory(page, account.messengerPin)
        await page.waitForSelector('div[role="main"] div[role="row"], div[role="textbox"][contenteditable="true"]', { timeout: 6000 }).catch(() => {})
        await sleep(1000)

        const convo = await page.evaluate((fallbackLabel: string) => {
          const invalidNames = /^(đoạn chat|chats?|messenger|facebook|bạn|you|ứng viên|trang cá nhân|profile|đang hoạt động|active now|thông tin về đoạn chat)$/i
          const nameSelectors = [
            'div[role="main"] h1',
            'div[role="main"] h2 span',
            'div[role="main"] h2',
            'div[role="main"] a[role="link"] span',
            'div[role="main"] [role="button"] span',
          ]
          let headerName = ''
          for (const sel of nameSelectors) {
            const nodes = Array.from(document.querySelectorAll(sel)) as HTMLElement[]
            for (const n of nodes) {
              const r = n.getBoundingClientRect()
              if (r.top > 240) continue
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
            if (titleClean && !invalidNames.test(titleClean)) {
              headerName = titleClean
            }
          }
          if (!headerName) headerName = !invalidNames.test(fallbackLabel) ? fallbackLabel : 'Ứng viên'

          let profileUrl = ''
          const profileLinks = Array.from(document.querySelectorAll('div[role="main"] a[href], div[role="complementary"] a[href]')) as HTMLAnchorElement[]
          for (const a of profileLinks) {
            const rawHref = a.getAttribute('href') || a.href || ''
            if (!rawHref) continue
            const full = rawHref.startsWith('http') ? rawHref : `https://www.facebook.com${rawHref.startsWith('/') ? '' : '/'}${rawHref}`
            if (!full.includes('facebook.com/')) continue
            if (/\/(messages|groups|watch|marketplace|help|settings|policies|privacy|l\.php)\b/i.test(full)) continue
            const cleaned = full.split('?')[0].includes('profile.php')
              ? full.replace(/&.*$/, '')
              : full.split('?')[0].replace(/\/+$/, '')
            const rect = a.getBoundingClientRect()
            const linkTxt = (a.innerText || a.getAttribute('aria-label') || '').trim().toLowerCase()
            if (rect.top < 240 || linkTxt.includes('trang cá nhân') || linkTxt.includes('profile') || linkTxt === headerName.toLowerCase()) {
              profileUrl = cleaned
              break
            }
            if (!profileUrl) profileUrl = cleaned
          }

          const msgRows = Array.from(document.querySelectorAll('div[role="main"] div[role="row"]')) as HTMLElement[]
          const messages: Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }> = []
          const mainEl = document.querySelector('div[role="main"]')
          const mainRect = mainEl?.getBoundingClientRect()
          const midX = mainRect ? mainRect.left + mainRect.width / 2 : window.innerWidth * 0.65

          const noisePattern = /^(đã xem|đã gửi|đã nhận|sent|delivered|seen|you sent|bạn đã gửi|đang nhập|\d{1,2}:\d{2}(\s*(am|pm|sa|ch))?|hôm nay|hôm qua|enter)$/i
          const extractRowMessages = (rows: HTMLElement[]) => {
            for (const row of rows.slice(-20)) {
              const dirNodes = Array.from(row.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]
              let pickedText = ''
              let pickedEl: HTMLElement | null = null
              for (const node of dirNodes) {
                const t = (node.innerText || '').trim()
                if (!t || t.length > 800) continue
                if (noisePattern.test(t)) continue
                if (t === headerName) continue
                if (t.length > pickedText.length) {
                  pickedText = t
                  pickedEl = node
                }
              }
              if (pickedText && pickedEl) {
                const rect = pickedEl.getBoundingClientRect()
                const centerX = rect.left + rect.width / 2
                const sender: 'them' | 'me' = centerX > midX ? 'me' : 'them'
                messages.push({ sender, text: pickedText })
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
          }

          extractRowMessages(msgRows)
          if (messages.length === 0) {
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
          return { candidateName: headerName, profileUrl, messages }
        }, thread.label).catch(() => ({ candidateName: thread.label, profileUrl: '', messages: [] as Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }> }))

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
          await this.telegramBridge?.syncThreadMessages({
            threadKey,
            threadUrl: thread.href,
            candidateProfileUrl: convo.profileUrl,
            accountId: account.id,
            accountLabel,
            candidateName: convo.candidateName,
            messages: normalizedMsgs.slice(-15),
          })
        } else {
          await this.telegramBridge?.syncThreadMessages({
            threadKey,
            threadUrl: thread.href,
            candidateProfileUrl: convo.profileUrl,
            accountId: account.id,
            accountLabel,
            candidateName: convo.candidateName || thread.label,
            messages: [{ sender: 'them', text: thread.preview || 'Có tin nhắn mới trên Messenger' }],
          })
        }

        if (!this.replyRunning || !config.autoReplyMessages) {
          continue
        }

        if (this.store.isAiThreadPaused(threadKey)) {
          continue
        }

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
        const lastCandidateSnippet =
          textMessages
            .filter((m) => m.sender === 'them')
            .slice(-2)
            .map((m) => m.text)
            .join(' | ') || lastMsg.text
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
          await this.telegramBridge?.syncThreadMessages({
            threadKey,
            threadUrl: thread.href,
            accountId: account.id,
            accountLabel,
            candidateName: convo.candidateName,
            messages: textMessages.slice(-10),
            extraNote: `❓ Câu hỏi ngoài dữ liệu (${aiReply.reason || 'AI chưa trả lời được'}). Bạn hãy nhắn trực tiếp vào chủ đề này để trả lời ứng viên!`,
          })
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
          })
          this.log(`✅ AI đã trả lời "${convo.candidateName}": "${aiReply.reply}"`)
        }
      }
      return unreadThreads.length
    } finally {
      await context.close().catch(() => {})
    }
  }

  async getUnreadMessageCount(accountId: string): Promise<{ count: number; error?: string }> {
    const account = this.store.getAiAccounts().find((item) => item.id === accountId)
    if (!account) return { count: 0, error: 'Không tìm thấy tài khoản Facebook' }
    if (account.status !== 'ACTIVE') return { count: 0 }
    if (this.watchSessions.has(account.id) || this.isProfileBusy(account.id)) {
      return { count: 0, error: 'Tài khoản đang được một tác vụ khác sử dụng' }
    }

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

  private claimNextNewLead(): ReturnType<StoreService['getLeads']>[number] | null {
    const next = this.store
      .getLeads()
      .filter((l) => l.status === 'new' && !this.claimedLeadIds.has(l.id))
      .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))[0]
    if (!next) return null
    this.claimedLeadIds.add(next.id)
    return next
  }

  private async claimAndVerifyNextLead(
    account: SocialAccount,
    config: AiConfig,
    maxVerifyAttempts = 10,
  ): Promise<
    | { status: 'ready'; lead: ReturnType<StoreService['getLeads']>[number]; message: string; pronoun: string; verdictId: string; rejectedCount: number }
    | { status: 'empty' | 'error' | 'quota_exhausted'; rejectedCount: number }
  > {
    let rejectedCount = 0
    for (let attempt = 0; attempt < maxVerifyAttempts; attempt++) {
      if (!this.outreachRunning) break
      const lead = this.claimNextNewLead()
      if (!lead) {
        return { status: 'empty', rejectedCount }
      }
      const userKey = normalizeFacebookProfileLink(lead.authorUrl)
      try {
        if (this.store.getAiVerdicts().some((v) => v.leadId === lead.id && v.outcome !== 'failed')) {
          this.store.updateLeadStatus(lead.id, 'read')
          this.claimedLeadIds.delete(lead.id)
          rejectedCount++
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
        this.log(`🤖 [${account.username}] AI đang thẩm định ứng viên "${lead.authorName}"...`)
        const verdict = await this.aiService.verifyAndCraftOutreach(lead.content, lead.authorName, config)
        if (!verdict.success) {
          this.claimedLeadIds.delete(lead.id)
          if (userKey) this.claimedUserKeys.delete(userKey)
          if (verdict.quotaExhausted) {
            this.log(`🚫 ${verdict.error || 'Tất cả API Key đã hết quota -> dừng AI Tìm & Nhắn UV!'}`)
            return { status: 'quota_exhausted', rejectedCount }
          }
          this.log(`⚠️ Lỗi AI thẩm định: ${verdict.error}`)
          return { status: 'error', rejectedCount }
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
          this.claimedLeadIds.delete(lead.id)
          if (userKey) this.claimedUserKeys.delete(userKey)
          rejectedCount++
          this.log(`⏭️ AI loại "${lead.authorName}" (${verdict.reason || 'Không phải ứng viên tìm việc'}) -> chuyển sang người tiếp.`)
          continue
        }

        return { status: 'ready', lead, message: verdict.message, pronoun: verdict.pronoun || 'anh/chị', verdictId: verdictRecord.id, rejectedCount }
      } catch (err) {
        this.claimedLeadIds.delete(lead.id)
        if (userKey) this.claimedUserKeys.delete(userKey)
        throw err
      }
    }
    return { status: 'empty', rejectedCount }
  }

  private async runOutreachBatch(): Promise<{ sent: number; rejected: number; idle: boolean; error: number }> {
    const config = this.store.getAiConfig()
    const desiredConcurrency =
      config.outreachAccountId && config.outreachAccountId !== 'rotate'
        ? 1
        : Math.max(1, Math.min(5, Math.floor(config.maxConcurrentOutreach ?? 1)))
    const accounts = this.pickOutreachAccounts(config, desiredConcurrency)
    if (accounts.length === 0) {
      this.log(`⏳ Chưa có nick Facebook chính sẵn sàng (đang bận, đang giãn cách nghỉ giữa các lượt, hết giới hạn ngày hoặc giới hạn 24h).`)
      return { sent: 0, rejected: 0, idle: true, error: 0 }
    }

    const hasLeads = this.store.getLeads().some((l) => l.status === 'new' && !this.claimedLeadIds.has(l.id))
    if (!hasLeads) {
      this.log('ℹ️ Chưa có ứng viên mới từ tab "Săn UV Facebook". Sẽ tự kiểm tra lại...')
      return { sent: 0, rejected: 0, idle: true, error: 0 }
    }

    if (accounts.length > 1) {
      this.log(
        `⚡ Chạy song song ${accounts.length} luồng nick chính (mỗi nick nhắn ${OUTREACH_MESSAGES_PER_ACCOUNT_TURN} người/lượt): ${accounts.map((a) => a.username).join(', ')}`,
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

    // Lấy & thẩm định sẵn ứng viên đầu tiên trước khi mở Chrome để tránh mở trình duyệt khi toàn bài rác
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

    const firstUserKey = normalizeFacebookProfileLink(firstCandidate.lead.authorUrl)
    const releaseFirstCandidate = () => {
      this.claimedLeadIds.delete(firstCandidate.lead.id)
      if (firstUserKey) this.claimedUserKeys.delete(firstUserKey)
    }

    const session = await this.createManagedSession(account.id)
    if (!session) {
      this.finishVerdict(firstCandidate.verdictId, 'failed', 'Đang chờ profile rảnh; lead được giữ lại để thử tiếp')
      releaseFirstCandidate()
      return { sent: 0, rejected, idle: false, error: 1 }
    }

    const { context, page } = session
    try {
      const homeState = await this.warmUpFacebookHome(page, account)
      if (homeState === 'checkpoint') {
        this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        this.finishVerdict(firstCandidate.verdictId, 'failed', 'Tài khoản CHECKPOINT')
        releaseFirstCandidate()
        return { sent: 0, rejected, idle: false, error: 1 }
      }

      let currentCandidate:
        | { lead: ReturnType<StoreService['getLeads']>[number]; message: string; pronoun: string; verdictId: string }
        | null = firstCandidate

      while (currentCandidate && sent < OUTREACH_MESSAGES_PER_ACCOUNT_TURN && this.outreachRunning) {
        const candidate = currentCandidate
        currentCandidate = null

        let outcome: 'sent' | 'rejected' | 'error' | 'stop_account' = 'rejected'
        const candidateUserKey = normalizeFacebookProfileLink(candidate.lead.authorUrl)
        try {
          outcome = await this.executeOutreachOnOpenPage(page, account, candidate.lead, candidate.message, candidate.pronoun, candidate.verdictId, config)
        } finally {
          this.claimedLeadIds.delete(candidate.lead.id)
          if (candidateUserKey) this.claimedUserKeys.delete(candidateUserKey)
        }

        if (outcome === 'sent') {
          sent += 1
          this.accountLastOutreachAt.set(account.id, Date.now())
          const maxPerDay = config.maxOutreachPerDay ?? 10
          const sentToday = this.store.getAccountDailyStats(account.id).outreachToday ?? 0
          if (sent >= OUTREACH_MESSAGES_PER_ACCOUNT_TURN || sentToday >= maxPerDay || !this.outreachRunning) {
            break
          }
          // Lướt dạo giữa người 1 và người 2 rồi lấy tiếp người 2 trong cùng phiên Chrome
          await this.browseLikeHumanAfterChat(page, account.username, config.browseAfterOutreachSeconds ?? 50)
          if (!this.outreachRunning) break

          const nextCandidate = await this.claimAndVerifyNextLead(account, config)
          if (nextCandidate.status === 'ready') {
            rejected += nextCandidate.rejectedCount
            currentCandidate = nextCandidate
            this.log(`🔄 [${account.username}] Tiếp tục nhắn ứng viên thứ ${sent + 1}/${OUTREACH_MESSAGES_PER_ACCOUNT_TURN} trong cùng phiên rồi đổi nick khác...`)
          } else {
            rejected += nextCandidate.rejectedCount
            if (nextCandidate.status === 'quota_exhausted') {
              this.stopOutreach()
              break
            }
            if (nextCandidate.status === 'error') error += 1
            break
          }
        } else if (outcome === 'stop_account') {
          rejected += 1
          break
        } else if (outcome === 'error') {
          error += 1
          break
        } else {
          rejected += 1
          // Nếu người vừa rồi không mở được chat (ẩn nút Nhắn tin...), thử lấy tiếp người khác trong cùng phiên
          const nextCandidate = await this.claimAndVerifyNextLead(account, config)
          if (nextCandidate.status === 'ready') {
            rejected += nextCandidate.rejectedCount
            currentCandidate = nextCandidate
          } else {
            rejected += nextCandidate.rejectedCount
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
      await context.close().catch(() => {})
    }
  }

  private pickOutreachCommentText(config: AiConfig, pronoun: string, fallbackMessage: string): string {
    const pool = (config.outreachCommentTemplates || []).map((t) => t.trim()).filter(Boolean)
    if (pool.length === 0) return fallbackMessage
    const chosen = pool[randomInt(0, pool.length - 1)]
    return chosen.replace(/\{xung_ho\}/gi, pronoun || 'anh/chị')
  }

  private async executeOutreachOnOpenPage(
    page: Page,
    account: SocialAccount,
    lead: ReturnType<StoreService['getLeads']>[number],
    message: string,
    pronoun: string,
    verdictId: string,
    config: AiConfig,
  ): Promise<'sent' | 'rejected' | 'error' | 'stop_account'> {
    const mode = config.outreachMode || 'dm_and_friend'
    let sentVia: 'dm' | 'comment' | null = null

    try {
      let sent = false
      let hitDmLimit = false
      let friendRequested = false

      // Ưu tiên 1: Nếu có link trang cá nhân thật (không ẩn danh) -> đi tuần tự như người thật
      if (lead.authorUrl && lead.authorUrl.includes('facebook.com')) {
        const navState = await this.visitPostAndOpenAuthorProfile(
          page,
          account,
          lead.postUrl,
          lead.authorUrl,
          lead.authorName,
        )
        if (navState === 'checkpoint') {
          this.log(`🚨 Tài khoản ${account.username} hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
          this.store.updateAccountStatus(account.id, 'CHECKPOINT')
          return 'error'
        }

        // Lướt đọc trang cá nhân 8-15 giây rồi kéo lên đầu trang mới thao tác
        await this.readProfileNaturally(page)

        const isAlreadyFriend = await page
          .locator('div[role="button"], a[role="button"]')
          .filter({ hasText: /^Bạn bè$|^Friends$/i })
          .first()
          .isVisible({ timeout: 1500 })
          .catch(() => false)

        const allowSendDm =
          mode === 'dm_and_friend' || (mode === 'dm_friends_only' && isAlreadyFriend)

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

        // Với chế độ cần kết bạn trước (dm_friends_only / friend_and_comment), kết bạn trước và nghỉ 6-10s
        if (mode !== 'dm_and_friend') {
          await trySendFriendRequest()
          if (friendRequested && allowSendDm) {
            await sleep(randomInt(5500, 9500))
          }
        }

        if (allowSendDm) {
          const msgBtn = page
            .locator('div[role="button"], a[role="button"]')
            .filter({ hasText: /^Nhắn tin$|^Message$/i })
            .first()

          if (await humanClick(msgBtn)) {
            await sleep(randomInt(2600, 4200))
            const chatInput = page.locator('div[role="textbox"][contenteditable="true"]').last()
            if (await humanClick(chatInput)) {
              await sleep(randomInt(600, 1200))
              await humanType(page, message)
              await sleep(randomInt(700, 1400))
              await page.keyboard.press('Enter')
              await sleep(randomInt(2000, 3200))
              sent = true
              sentVia = 'dm'
              const currentThreadKey = this.normalizeThreadKey(page.url())
              if (currentThreadKey.includes('/messages/t/')) {
                this.store.recordAiSentText(currentThreadKey, message)
                this.store.upsertAiInboxItem({
                  threadKey: currentThreadKey,
                  threadUrl: page.url().split('?')[0],
                  accountId: account.id,
                  accountUsername: account.username,
                  candidateName: lead.authorName.replace(/^[💬📌]\s*/gu, '').trim(),
                  lastMessage: message,
                  status: 'ai_replied',
                  updatedAt: Date.now(),
                  messages: [{ sender: 'me', text: message }],
                })
                this.pushEvent('ai:data_updated', {})
              }
              this.log(`✉️ [${account.username}] Đã nhắn tin mời việc cho "${lead.authorName}": "${message}"`)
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

        // Với chế độ dm_and_friend: nếu có bật kết bạn, nghỉ tự nhiên 5-9s sau khi nhắn rồi mới bấm Kết bạn
        if (mode === 'dm_and_friend' && sent && !hitDmLimit && config.autoAddFriendBeforeMessage !== false) {
          await sleep(randomInt(5000, 9000))
          await trySendFriendRequest()
        }
      }

      if (hitDmLimit) {
        // Giữ nguyên lead.status === 'new' để nick chính tiếp theo nhắn tiếp cho người này
        this.finishVerdict(
          verdictId,
          'failed',
          `Nick ${account.username} hết lượt Tin nhắn chờ 24h -> đã tạm nghỉ nick này 24h & chuyển sang nick khác`,
        )
        return 'stop_account'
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
          const commentText = this.pickOutreachCommentText(config, pronoun, message)
          await sleep(randomInt(400, 750))
          await humanType(page, commentText)
          await sleep(randomInt(500, 900))
          await page.keyboard.press('Enter')
          await sleep(randomInt(1500, 2300))
          sent = true
          sentVia = 'comment'
          this.log(`💬 [${account.username}] Đã bình luận mời việc bài của "${lead.authorName}": "${commentText}"`)
        }
      }

      if (sent) {
        this.leadFailureCounts.delete(lead.id)
        this.store.updateLeadStatus(lead.id, 'contacted')
        this.store.markFacebookUserContacted(lead.authorUrl)
        this.store.incrementAccountDailyOutreach(account.id)
        this.finishVerdict(verdictId, sentVia === 'comment' ? 'sent_comment' : 'sent_dm')
        return 'sent'
      } else {
        this.store.updateLeadStatus(lead.id, 'read')
        this.log(`⚠️ Không mở được khung chat hoặc bình luận cho "${lead.authorName}", chuyển sang người tiếp.`)
        this.finishVerdict(verdictId, 'failed', 'Không mở được khung chat/bình luận (nút Nhắn tin bị ẩn hoặc bài của HR)')
        return 'rejected'
      }
    } catch (err: any) {
      // Lỗi mạng/proxy khi mở trang: cho thử lại tối đa 2 lần rồi bỏ qua để không kẹt vòng lặp và không tốn token AI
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
