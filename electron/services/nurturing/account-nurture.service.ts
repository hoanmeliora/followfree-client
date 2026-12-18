import type { BrowserContext, Page } from 'playwright'
import type { AccountNurtureRecord, SocialAccount, StoreService } from '../store.service'
import {
  humanClick,
  humanClickPoint,
  humanMoveTo,
  isWithinConfiguredHours,
  randomInt,
  sleep,
} from '../messenger/human-browser.utils'
import { checkLoginScreen } from '../messenger/messenger-dom.helpers'

type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>

export interface NurtureCandidateAccount {
  account: SocialAccount
  pool: 'main' | 'clone'
}

export interface NurtureStatusSummary {
  enabled: boolean
  running: boolean
  busy: boolean
  currentAccountName?: string
  totalEligibleAccounts: number
  nurturedAccountsToday: number
  totalSessionsToday: number
}

const MAX_NURTURE_SESSIONS_PER_DAY = 2
const MIN_NURTURE_COOLDOWN_MS = 7 * 60 * 60 * 1000
const MAX_ACTIVE_PROFILES_BEFORE_NURTURE = 2

export function getVietnamDayKey(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(now))
}

/**
 * Pure selection logic for picking the next Facebook account to warm up (both AI main
 * accounts and Worker/Scanner clone accounts). Prioritizes accounts that have not been
 * nurtured today or are currently resting from a 24h DM limit, then rotates fairly by
 * oldest `lastNurturedAt`.
 */
export function pickNextAccountToNurture(params: {
  mainAccounts: SocialAccount[]
  cloneAccounts: SocialAccount[]
  stats: Record<string, AccountNurtureRecord>
  isBusy: (accountId: string) => boolean
  now?: number
  cooldownMs?: number
  maxSessionsPerDay?: number
}): NurtureCandidateAccount | null {
  const now = params.now ?? Date.now()
  const cooldownMs = params.cooldownMs ?? MIN_NURTURE_COOLDOWN_MS
  const maxSessions = params.maxSessionsPerDay ?? MAX_NURTURE_SESSIONS_PER_DAY
  const todayKey = getVietnamDayKey(now)

  const merged = new Map<string, NurtureCandidateAccount>()
  for (const acc of params.mainAccounts) {
    if ((acc.platform || 'FACEBOOK').toUpperCase() === 'FACEBOOK' && acc.status === 'ACTIVE') {
      merged.set(acc.id, { account: acc, pool: 'main' })
    }
  }
  for (const acc of params.cloneAccounts) {
    if ((acc.platform || 'FACEBOOK').toUpperCase() === 'FACEBOOK' && acc.status === 'ACTIVE' && !merged.has(acc.id)) {
      merged.set(acc.id, { account: acc, pool: 'clone' })
    }
  }

  const eligible: Array<{
    item: NurtureCandidateAccount
    countToday: number
    lastNurturedAt: number
    dmResting: boolean
  }> = []

  for (const item of merged.values()) {
    const id = item.account.id
    if (params.isBusy(id)) continue
    const rec = params.stats[id]
    const countToday = rec && rec.dayKey === todayKey ? rec.countToday : 0
    const lastNurturedAt = rec?.lastNurturedAt ?? 0
    if (countToday >= maxSessions) continue
    if (lastNurturedAt > 0 && now - lastNurturedAt < cooldownMs) continue
    const dmResting = Boolean(item.account.dmLimitedUntil && item.account.dmLimitedUntil > now)
    eligible.push({ item, countToday, lastNurturedAt, dmResting })
  }

  if (eligible.length === 0) return null

  eligible.sort((a, b) => {
    if (a.countToday !== b.countToday) return a.countToday - b.countToday
    if (a.dmResting !== b.dmResting) return a.dmResting ? -1 : 1
    return a.lastNurturedAt - b.lastNurturedAt
  })

  return eligible[0].item
}

/**
 * Background human-like Facebook account nurturing service covering BOTH main AI accounts
 * and Worker/Scanner clone accounts. Runs at most 1 lightweight session at a time, only
 * within configured hours, and yields browser slots to active outreach/reply/watch tasks.
 */
export class AccountNurtureService {
  private running = false
  private busy = false
  private timer: NodeJS.Timeout | null = null
  private currentContext: BrowserContext | null = null
  private currentAccountName = ''
  private offHoursLogged = false

  constructor(
    private readonly store: StoreService,
    private readonly createManagedSession: CreateManagedSession,
    private readonly isProfileBusy: (accountId: string) => boolean,
    private readonly isAccountWatching: (accountId: string) => boolean,
    private readonly getActiveProfileCount: () => number,
    private readonly log: (message: string) => void,
    private readonly isMessagingPriorityActive: () => boolean = () => false,
    private readonly isAccountHotForMessaging: (accountId: string) => boolean = () => false,
  ) {}

  private listAllActiveFacebookAccounts(): SocialAccount[] {
    const map = new Map<string, SocialAccount>()
    for (const acc of [...this.store.getAiAccounts(), ...this.store.getAccounts()]) {
      if ((acc.platform || 'FACEBOOK').toUpperCase() === 'FACEBOOK' && acc.status === 'ACTIVE' && !map.has(acc.id)) {
        map.set(acc.id, acc)
      }
    }
    return Array.from(map.values())
  }

  getStatus(): NurtureStatusSummary {
    const cfg = this.store.getAiConfig()
    const allActive = this.listAllActiveFacebookAccounts()
    const stats = this.store.getAccountNurtureStats()
    const todayKey = getVietnamDayKey()
    let nurturedAccountsToday = 0
    let totalSessionsToday = 0
    for (const acc of allActive) {
      const rec = stats[acc.id]
      if (rec && rec.dayKey === todayKey && rec.countToday > 0) {
        nurturedAccountsToday += 1
        totalSessionsToday += rec.countToday
      }
    }
    return {
      enabled: cfg.autoNurtureAccounts !== false,
      running: this.running,
      busy: this.busy,
      currentAccountName: this.busy ? this.currentAccountName : undefined,
      totalEligibleAccounts: allActive.length,
      nurturedAccountsToday,
      totalSessionsToday,
    }
  }

  start(): void {
    const cfg = this.store.getAiConfig()
    if (cfg.autoNurtureAccounts === false) return
    if (this.running) return
    this.running = true
    this.offHoursLogged = false
    this.log('🌱 Đã bật Tự Nuôi Nick Facebook nền (nuôi toàn bộ nick Chính & Clone theo nhịp người thật).')
    // Đợi 2–4 phút sau khi khởi động app để không tranh chấp khi mới mở
    this.scheduleNext(randomInt(120_000, 240_000))
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.currentContext) {
      const ctx = this.currentContext
      this.currentContext = null
      void ctx.close().catch(() => {})
    }
  }

  setEnabled(enabled: boolean): NurtureStatusSummary {
    this.store.updateAiConfig({ autoNurtureAccounts: enabled })
    if (enabled) {
      this.start()
    } else {
      this.stop()
      this.log('⚪ Đã TẮT chế độ Tự Nuôi Nick Facebook nền.')
    }
    return this.getStatus()
  }

  /** Triggers one immediate nurture session (used by Telegram /nuoinick "Nuôi thử 1 nick ngay"). */
  async runOneNow(): Promise<{ success: boolean; message: string }> {
    if (this.busy) {
      return { success: false, message: `Đang nuôi nick "${this.currentAccountName || 'khác'}", vui lòng đợi xong lượt này!` }
    }
    if (this.getActiveProfileCount() > MAX_ACTIVE_PROFILES_BEFORE_NURTURE) {
      return { success: false, message: 'Hiện đang có nhiều trình duyệt chạy tác vụ chính, thử lại sau ít phút nhé!' }
    }
    const candidate = pickNextAccountToNurture({
      mainAccounts: this.store.getAiAccounts(),
      cloneAccounts: this.store.getAccounts(),
      stats: this.store.getAccountNurtureStats(),
      isBusy: (id) =>
        this.isProfileBusy(id) || this.isAccountWatching(id) || this.isAccountHotForMessaging(id),
      cooldownMs: 30 * 60 * 1000, // Cho phép nuôi test nếu cách lần gần nhất > 30 phút
      maxSessionsPerDay: 4,
    })
    if (!candidate) {
      return { success: false, message: 'Chưa có nick Facebook ACTIVE nào rảnh để nuôi lúc này.' }
    }
    const ok = await this.nurtureAccount(candidate, true)
    const label = candidate.account.displayName || candidate.account.username
    return ok
      ? { success: true, message: `🌱 Đã hoàn tất 1 phiên nuôi tự nhiên cho nick "${label}" (${candidate.pool === 'main' ? 'Nick chính' : 'Nick clone'})!` }
      : { success: false, message: `⚠️ Chưa hoàn tất phiên nuôi cho nick "${label}" (xem nhật ký AI để biết chi tiết).` }
  }

  private scheduleNext(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer)
    if (!this.running) return
    this.timer = setTimeout(() => {
      void this.tick()
    }, delayMs)
  }

  private async tick(): Promise<void> {
    if (!this.running) return
    const cfg = this.store.getAiConfig()
    if (cfg.autoNurtureAccounts === false) {
      this.stop()
      return
    }
    if (!isWithinConfiguredHours(cfg)) {
      if (!this.offHoursLogged) {
        this.log('🌙 Ngoài khung giờ hoạt động, Tự Nuôi Nick tạm nghỉ cho giống nhịp sinh hoạt thật...')
        this.offHoursLogged = true
      }
      this.scheduleNext(5 * 60_000)
      return
    }
    this.offHoursLogged = false

    if (
      this.busy ||
      this.isMessagingPriorityActive() ||
      this.getActiveProfileCount() > MAX_ACTIVE_PROFILES_BEFORE_NURTURE
    ) {
      // Nhường quyền ưu tiên tuyệt đối khi AI đang trực Messenger / nhắn khách hoặc máy đang bận
      this.scheduleNext(randomInt(90_000, 180_000))
      return
    }

    const candidate = pickNextAccountToNurture({
      mainAccounts: this.store.getAiAccounts(),
      cloneAccounts: this.store.getAccounts(),
      stats: this.store.getAccountNurtureStats(),
      isBusy: (id) =>
        this.isProfileBusy(id) || this.isAccountWatching(id) || this.isAccountHotForMessaging(id),
    })

    if (!candidate) {
      // Tất cả nick đã được nuôi đủ lượt gần đây -> kiểm tra lại sau 20-35 phút
      this.scheduleNext(randomInt(20 * 60_000, 35 * 60_000))
      return
    }

    await this.nurtureAccount(candidate, false)

    if (this.running) {
      // Nghỉ 12-22 phút trước khi nuôi nick tiếp theo để nhẹ máy & tự nhiên
      this.scheduleNext(randomInt(12 * 60_000, 22 * 60_000))
    }
  }

  private async nurtureAccount(candidate: NurtureCandidateAccount, forceRun: boolean): Promise<boolean> {
    const { account, pool } = candidate
    const label = account.displayName || account.username
    const poolTag = pool === 'main' ? 'Nick chính' : 'Nick clone'
    const shouldContinue = () =>
      (forceRun || (this.running && !this.isMessagingPriorityActive())) && Boolean(this.currentContext)

    this.busy = true
    this.currentAccountName = label
    try {
      const session = await this.createManagedSession(account.id).catch((err: any) => {
        this.log(`⚠️ [Nuôi nick] Không mở được trình duyệt cho "${label}": ${err?.message || err}`)
        return null
      })
      if (!session) return false

      const { context, page } = session
      this.currentContext = context
      let browserClosedExternally = false
      let stoppedByUs = false
      context.on('close', () => {
        if (!stoppedByUs) browserClosedExternally = true
      })
      try {
        this.log(`🌱 [Nuôi nick · ${poolTag}] Bắt đầu phiên làm ấm tự nhiên cho "${label}"...`)
        await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 35000 })
        await sleep(randomInt(3000, 4800))

        if (await checkLoginScreen(page)) {
          this.log(`🚨 [Nuôi nick] "${label}" hết phiên đăng nhập -> đánh dấu CHECKPOINT`)
          this.store.updateAccountStatus(account.id, 'CHECKPOINT')
          return false
        }

        // 1. Lướt News Feed đọc bài + thi thoảng bấm "Xem thêm" + thả 0-2 Like ngẫu nhiên
        const scrollRounds = randomInt(4, 7)
        const targetLikes = Math.random() < 0.2 ? 0 : randomInt(1, 2)
        let likesDone = 0
        let seeMoreDone = 0

        for (let i = 0; i < scrollRounds; i++) {
          if (!shouldContinue() || page.isClosed() || browserClosedExternally) break
          await this.scrollFeedNaturally(page, randomInt(360, 760))
          await sleep(randomInt(1300, 2500))

          if (Math.random() < 0.45) {
            await humanMoveTo(page, randomInt(260, 820), randomInt(180, 560)).catch(() => {})
          }

          if (seeMoreDone < 2 && Math.random() < 0.35) {
            const expanded = await this.tryExpandSeeMore(page)
            if (expanded) {
              seeMoreDone += 1
              await sleep(randomInt(2600, 5200))
            }
          }

          if (likesDone < targetLikes && i >= 1 && Math.random() < 0.45) {
            const liked = await this.tryLikeVisiblePost(page)
            if (liked) {
              likesDone += 1
              await sleep(randomInt(1200, 2500))
            }
          }

          await sleep(randomInt(2400, 6200))

          if (Math.random() < 0.28) {
            await this.scrollFeedNaturally(page, -randomInt(100, 240))
            await sleep(randomInt(1100, 2200))
          }
        }

        // 2. Mở lướt chuông Thông báo nhẹ (50% phiên)
        if (shouldContinue() && !page.isClosed() && !browserClosedExternally && Math.random() < 0.5) {
          await this.peekNotifications(page)
        }

        // 3. Xem Facebook Watch / Video ngắn (70% phiên)
        if (shouldContinue() && !page.isClosed() && !browserClosedExternally && Math.random() < 0.7) {
          await this.watchShortVideos(page, () => shouldContinue() && !browserClosedExternally)
        }

        if (browserClosedExternally || page.isClosed() || !shouldContinue()) {
          this.log(`⏹️ [Nuôi nick · ${poolTag}] Phiên nuôi "${label}" bị dừng giữa chừng, chưa tính vào lượt hôm nay.`)
          return false
        }

        await sleep(randomInt(1500, 3000))

        // Lưu lại cookie mới nhất Facebook vừa làm mới sau phiên nuôi
        const latestCookies = await context.cookies().catch(() => [])
        if (latestCookies.length > 0) {
          this.store.updateAccountCookie(account.id, JSON.stringify(latestCookies))
        }

        const updated = this.store.recordAccountNurtured(account.id)
        this.log(
          `✅ [Nuôi nick · ${poolTag}] Xong phiên cho "${label}" (lướt ${scrollRounds} nhịp, thả ${likesDone} like · hôm nay ${updated.countToday} phiên).`,
        )
        return true
      } finally {
        stoppedByUs = true
        this.currentContext = null
        await context.close().catch(() => {})
      }
    } catch (err: any) {
      this.log(`⚠️ [Nuôi nick] Lỗi nhẹ khi nuôi "${label}": ${err?.message || err}`)
      return false
    } finally {
      this.busy = false
      this.currentAccountName = ''
    }
  }

  private async tryExpandSeeMore(page: Page): Promise<boolean> {
    const point = await page
      .evaluate(() => {
        const candidates = Array.from(document.querySelectorAll('div[role="button"], span[role="button"]')) as HTMLElement[]
        for (const el of candidates) {
          const txt = (el.innerText || '').trim().toLowerCase()
          if (txt !== 'xem thêm' && txt !== 'see more') continue
          const r = el.getBoundingClientRect()
          if (r.top < 140 || r.bottom > window.innerHeight - 100 || r.width < 25 || r.height < 12) continue
          return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 }
        }
        return null
      })
      .catch(() => null)
    if (!point) return false
    await humanClickPoint(page, point.x, point.y)
    return true
  }

  private async tryLikeVisiblePost(page: Page): Promise<boolean> {
    const point = await page
      .evaluate(() => {
        const buttons = Array.from(
          document.querySelectorAll('div[role="button"][aria-label="Thích"], div[role="button"][aria-label="Like"]'),
        ) as HTMLElement[]
        for (const btn of buttons) {
          if (btn.getAttribute('aria-pressed') === 'true') continue
          const r = btn.getBoundingClientRect()
          if (r.top < 150 || r.bottom > window.innerHeight - 110 || r.width < 30 || r.height < 18) continue
          if (r.left < 120 || r.right > window.innerWidth - 120) continue
          return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 }
        }
        return null
      })
      .catch(() => null)
    if (!point) return false
    await humanClickPoint(page, point.x, point.y)
    return true
  }

  private async peekNotifications(page: Page): Promise<void> {
    const bell = page
      .locator('div[role="button"][aria-label*="Thông báo" i], div[role="button"][aria-label*="Notifications" i]')
      .first()
    if (await humanClick(bell)) {
      await sleep(randomInt(2800, 5200))
      await page.keyboard.press('Escape').catch(() => {})
      await sleep(randomInt(900, 1700))
    }
  }

  private async scrollFeedNaturally(page: Page, totalDeltaY: number): Promise<void> {
    if (page.isClosed()) return
    const sign = totalDeltaY < 0 ? -1 : 1
    let remaining = Math.abs(totalDeltaY)
    const bursts = remaining >= 350 ? randomInt(3, 5) : randomInt(2, 3)
    for (let i = 0; i < bursts && remaining > 0; i++) {
      if (page.isClosed()) break
      const isLast = i === bursts - 1
      const ideal = Math.round(remaining / (bursts - i))
      const step = isLast
        ? remaining
        : Math.max(45, Math.min(remaining, Math.round(ideal * (0.7 + Math.random() * 0.6))))
      remaining -= step
      await page.mouse.wheel(0, sign * step).catch(() => {})
      await sleep(randomInt(55, 135))
    }
  }

  private async watchShortVideos(page: Page, shouldContinue: () => boolean): Promise<void> {
    await page.goto('https://www.facebook.com/watch', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
    await sleep(randomInt(2800, 4400))
    const videoCount = randomInt(1, 2)
    for (let v = 0; v < videoCount; v++) {
      if (!shouldContinue() || page.isClosed()) break
      const watchMs = randomInt(14_000, 28_000)
      const endAt = Date.now() + watchMs
      while (Date.now() < endAt && shouldContinue() && !page.isClosed()) {
        await sleep(Math.min(endAt - Date.now(), randomInt(4000, 7500)))
        if (Math.random() < 0.35 && shouldContinue() && !page.isClosed()) {
          await humanMoveTo(page, randomInt(280, 840), randomInt(200, 520)).catch(() => {})
        }
      }
      if (v < videoCount - 1 && shouldContinue() && !page.isClosed()) {
        await this.scrollFeedNaturally(page, randomInt(520, 860))
        await sleep(randomInt(1800, 3200))
      }
    }
  }
}
