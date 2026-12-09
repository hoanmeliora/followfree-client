import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import { BrowserContext, Page, chromium } from 'playwright'
import { AiService } from './ai.service'
import { CandidateCareItem, StoreService } from './store.service'

type PushEvent = (channel: string, data: unknown) => void
type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export class AiCareService {
  private running = false

  constructor(
    private readonly store: StoreService,
    private readonly aiService: AiService,
    private readonly createManagedSession: CreateManagedSession,
    private readonly pushEvent: PushEvent,
  ) {}

  isRunning(): boolean {
    return this.running
  }

  private log(message: string): void {
    const time = new Date().toLocaleTimeString('vi-VN')
    console.log(`[AI-Care] ${message}`)
    this.pushEvent('ai:log', { time, message })
  }

  private getZaloProfilePath(): string {
    const profilePath = path.join(app.getPath('userData'), 'profiles', 'zalo_care')
    if (!fs.existsSync(profilePath)) {
      fs.mkdirSync(profilePath, { recursive: true })
    } else {
      for (const lf of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        const lfPath = path.join(profilePath, lf)
        if (fs.existsSync(lfPath)) {
          try {
            fs.unlinkSync(lfPath)
          } catch {}
        }
      }
    }
    return profilePath
  }

  private async launchZaloContext(headless: boolean): Promise<{ context: BrowserContext; page: Page }> {
    const userDataDir = this.getZaloProfilePath()
    const context = await chromium.launchPersistentContext(userDataDir, {
      headless,
      viewport: { width: 1280, height: 820 },
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
    })
    const page = context.pages()[0] || (await context.newPage())
    return { context, page }
  }

  async openZaloQrBrowser(): Promise<{ success: boolean; error?: string }> {
    if (this.running) {
      return { success: false, error: 'Đang chạy gửi tin chăm sóc Zalo, vui lòng đợi xong rồi mở lại.' }
    }
    try {
      const { context, page } = await this.launchZaloContext(false)
      await page.goto('https://chat.zalo.me', { waitUntil: 'domcontentloaded', timeout: 40000 })
      this.log('📱 Đã mở cửa sổ Zalo Web để quét QR. Đăng nhập xong hãy đóng cửa sổ để lưu phiên.')
      await new Promise<void>((resolve) => {
        context.on('close', () => resolve())
        page.on('close', () => {
          if (context.pages().length === 0) resolve()
        })
      })
      await context.close().catch(() => {})
      return { success: true }
    } catch (err: any) {
      return { success: false, error: err?.message || 'Không mở được Zalo Web' }
    }
  }

  private async isZaloLoggedIn(page: Page): Promise<boolean> {
    await sleep(3000)
    return page
      .evaluate(() => {
        const hasQr = Boolean(document.querySelector('img[alt*="QR" i], .qrcode, .login-qr, [class*="qr-code"]'))
        const hasSearch = Boolean(
          document.querySelector('#contact-search-input, input[placeholder*="Tìm kiếm" i], [data-id="txt_Main_Search"]'),
        )
        return hasSearch && !hasQr
      })
      .catch(() => false)
  }

  private async sendOneViaZaloPage(page: Page, candidate: CandidateCareItem, message: string): Promise<{ ok: boolean; error?: string }> {
    const query = (candidate.phone || candidate.name || '').trim()
    if (!query) return { ok: false, error: 'Thiếu SĐT hoặc tên tìm kiếm trên Zalo' }

    const searchInput = page
      .locator('#contact-search-input, input[placeholder*="Tìm kiếm" i], [data-id="txt_Main_Search"]')
      .first()
    if (!(await searchInput.isVisible({ timeout: 5000 }).catch(() => false))) {
      return { ok: false, error: 'Không tìm thấy ô tìm kiếm Zalo Web' }
    }

    await searchInput.click()
    await page.keyboard.press('Control+A').catch(() => {})
    await page.keyboard.press('Meta+A').catch(() => {})
    await page.keyboard.press('Backspace')
    await page.keyboard.type(query, { delay: 30 })
    await sleep(2500)

    const resultItem = page
      .locator('[id^="friend-item-"], [data-id^="div_Search_"], .conv-item, [role="listitem"]')
      .first()
    if (!(await resultItem.isVisible({ timeout: 4000 }).catch(() => false))) {
      await page.keyboard.press('Escape').catch(() => {})
      return { ok: false, error: `Không tìm thấy "${query}" trên Zalo Web (có thể chưa kết bạn hoặc ẩn tìm kiếm SĐT)` }
    }

    await resultItem.click()
    await sleep(2000)

    const chatInput = page
      .locator('#richInput, div#input_line_0, div[contenteditable="true"][data-id="txt_Main_ChatInput"], div[contenteditable="true"]')
      .last()
    if (!(await chatInput.isVisible({ timeout: 4000 }).catch(() => false))) {
      return { ok: false, error: 'Không mở được khung nhập tin nhắn (có thể người này chặn tin nhắn người lạ)' }
    }

    await chatInput.click()
    await sleep(400)
    await page.keyboard.type(message, { delay: 22 })
    await sleep(500)
    await page.keyboard.press('Enter')
    await sleep(1500)
    return { ok: true }
  }

  async runCareBatch(targetIds?: string[]): Promise<{ success: boolean; sentCount: number; failedCount: number; error?: string }> {
    if (this.running) {
      return { success: false, sentCount: 0, failedCount: 0, error: 'Đang chạy gửi chăm sóc ứng viên, vui lòng chờ xong.' }
    }

    this.running = true
    let sentCount = 0
    let failedCount = 0

    try {
      const now = Date.now()
      const all = this.store.getAiCareCandidates()
      const targets = targetIds && targetIds.length > 0
        ? all.filter((c) => targetIds.includes(c.id))
        : all.filter((c) => c.stage !== 'paused' && c.nextFollowUpAt <= now)

      if (targets.length === 0) {
        return { success: true, sentCount: 0, failedCount: 0 }
      }

      const config = this.store.getAiConfig()
      const zaloTargets = targets.filter((c) => c.channel === 'zalo')
      const fbTargets = targets.filter((c) => c.channel === 'messenger')

      // 1. Gửi lượt Zalo Web (mở 1 phiên, gửi mỗi người 1 câu rồi đóng)
      if (zaloTargets.length > 0) {
        const isHeadless = this.store.getSettings()?.runHeadless ?? false
        const { context, page } = await this.launchZaloContext(isHeadless)
        try {
          await page.goto('https://chat.zalo.me', { waitUntil: 'domcontentloaded', timeout: 40000 })
          const loggedIn = await this.isZaloLoggedIn(page)
          if (!loggedIn) {
            const errMsg = 'Zalo Web chưa đăng nhập hoặc hết phiên QR. Hãy bấm "Quét QR Zalo Web" trước!'
            this.log(`🚨 ${errMsg}`)
            for (const c of zaloTargets) {
              this.store.updateAiCareCandidate(c.id, { lastError: errMsg })
              failedCount++
            }
          } else {
            for (let i = 0; i < zaloTargets.length; i++) {
              const cand = zaloTargets[i]
              const crafted = await this.aiService.craftCareMessage(cand, config)
              if (!crafted.success || !crafted.message) {
                this.store.updateAiCareCandidate(cand.id, { lastError: crafted.error || 'AI không tạo được tin nhắn' })
                failedCount++
                continue
              }

              const sentRes = await this.sendOneViaZaloPage(page, cand, crafted.message)
              if (sentRes.ok) {
                const nextCount = cand.followUpCount + 1
                this.store.updateAiCareCandidate(cand.id, {
                  followUpCount: nextCount,
                  lastCareAt: Date.now(),
                  lastMessageSent: crafted.message,
                  lastError: undefined,
                  nextFollowUpAt: StoreService.computeNextFollowUpAt(cand.stage, cand.targetDate, nextCount),
                })
                sentCount++
                this.log(`📱 [Zalo Web] Đã gửi chăm sóc "${cand.name}": "${crafted.message}"`)
              } else {
                this.store.updateAiCareCandidate(cand.id, { lastError: sentRes.error })
                failedCount++
                this.log(`⚠️ [Zalo Web] Lỗi gửi "${cand.name}": ${sentRes.error}`)
              }

              if (i < zaloTargets.length - 1) {
                await sleep(35_000 + Math.floor(Math.random() * 25_000))
              }
            }
          }
        } finally {
          await context.close().catch(() => {})
        }
      }

      // 2. Gửi lượt Facebook Messenger (dùng nick chính trong kho aiAccounts)
      if (fbTargets.length > 0) {
        const aiAccounts = this.store.getAiAccounts().filter((a) => a.status === 'ACTIVE')
        const account = aiAccounts.find((a) => a.id === config.replyAccountId) || aiAccounts[0]
        if (!account) {
          for (const cand of fbTargets) {
            this.store.updateAiCareCandidate(cand.id, { lastError: 'Chưa có nick Facebook chính ACTIVE trong Trợ Lý AI' })
            failedCount++
          }
        } else {
          const session = await this.createManagedSession(account.id)
          if (!session) {
            for (const cand of fbTargets) {
              this.store.updateAiCareCandidate(cand.id, { lastError: 'Nick Facebook chính đang bận tác vụ khác' })
              failedCount++
            }
          } else {
            const { context, page } = session
            try {
              for (let i = 0; i < fbTargets.length; i++) {
                const cand = fbTargets[i]
                if (!cand.facebookUrl) {
                  this.store.updateAiCareCandidate(cand.id, { lastError: 'Thiếu link Facebook/Messenger' })
                  failedCount++
                  continue
                }
                const crafted = await this.aiService.craftCareMessage(cand, config)
                if (!crafted.success || !crafted.message) {
                  this.store.updateAiCareCandidate(cand.id, { lastError: crafted.error || 'AI không tạo được tin nhắn' })
                  failedCount++
                  continue
                }

                await page.goto(cand.facebookUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
                await sleep(3000)
                const msgBtn = page.locator('div[role="button"], a[role="button"]').filter({ hasText: /^Nhắn tin$|^Message$/i }).first()
                if (!cand.facebookUrl.includes('/messages/t/') && (await msgBtn.isVisible({ timeout: 2500 }).catch(() => false))) {
                  await msgBtn.click({ force: true }).catch(() => {})
                  await sleep(2500)
                }

                const inputBox = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
                if (await inputBox.isVisible({ timeout: 4000 }).catch(() => false)) {
                  await inputBox.click()
                  await sleep(500)
                  await page.keyboard.type(crafted.message, { delay: 22 })
                  await sleep(500)
                  await page.keyboard.press('Enter')
                  await sleep(1500)

                  const threadKey = page.url().split('?')[0].split('#')[0].replace(/\/+$/, '')
                  if (threadKey.includes('/messages/t/')) {
                    this.store.recordAiSentText(threadKey, crafted.message)
                  }

                  const nextCount = cand.followUpCount + 1
                  this.store.updateAiCareCandidate(cand.id, {
                    followUpCount: nextCount,
                    lastCareAt: Date.now(),
                    lastMessageSent: crafted.message,
                    lastError: undefined,
                    nextFollowUpAt: StoreService.computeNextFollowUpAt(cand.stage, cand.targetDate, nextCount),
                  })
                  sentCount++
                  this.log(`💬 [Messenger] Đã gửi chăm sóc "${cand.name}": "${crafted.message}"`)
                } else {
                  this.store.updateAiCareCandidate(cand.id, { lastError: 'Không mở được khung chat Messenger' })
                  failedCount++
                }

                if (i < fbTargets.length - 1) {
                  await sleep(25_000 + Math.floor(Math.random() * 20_000))
                }
              }
            } finally {
              await context.close().catch(() => {})
            }
          }
        }
      }

      this.pushEvent('ai:data_updated', {})
      return { success: true, sentCount, failedCount }
    } finally {
      this.running = false
    }
  }
}
