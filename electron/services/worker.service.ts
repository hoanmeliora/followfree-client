import { io, Socket } from 'socket.io-client'
import { execFile } from 'child_process'
import { chromium, BrowserContext, Page } from 'playwright'
import { StoreService, getRestrictionCooldownMs } from './store.service'
import { ScannerService } from './scanner/scanner.service'
import { Ipv6Service } from './ipv6.service'
import { LocalProxyService } from './local-proxy.service'
import { AutomationService } from './automation.service'
import { SelfHealingService } from './self-healing.service'
import { TargetPreviewService } from './target-preview.service'
import { IPlatformExecutor } from './platforms/platform-executor.interface'
import { FacebookExecutor } from './platforms/facebook.executor'
import { TikTokExecutor } from './platforms/tiktok.executor'
import { ThreadsExecutor } from './platforms/threads.executor'
import { NurturingService } from './nurturing/nurturing.service'
import {
  ensureAccountFingerprint,
  parseProxyConfig,
  buildAntiDetectInitScript,
} from './browser-profile.service'



const SERVER_URL = process.env.SERVER_URL || 'https://followfree-server.onrender.com'
const HEARTBEAT_INTERVAL_MS = 30_000
const TASK_COOLDOWN_MS = 10 * 60_000
const MAX_ACTIVE_PROFILES = 4
const MAX_PARALLEL_GROUP_POST_THREADS = 1
const PROFILE_REOPEN_COOLDOWN_MS_WIN = 3500
const PROFILE_REOPEN_COOLDOWN_MS_UNIX = 1000

/**
 * Classifies a Playwright browser launch error WITHOUT being fooled by `--proxy-server=...`
 * appearing inside the `<launching> chrome.exe ...` command-line dump in `Browser logs:`.
 */
export function classifyBrowserLaunchError(rawError: unknown): {
  kind: 'proxy_network' | 'browser_closed' | 'other'
  summary: string
} {
  const full = String(rawError || '').trim()
  const primarySection = full.split(/\bBrowser logs:/i)[0]?.trim() || full
  const summary = primarySection.split(/\r?\n/)[0]?.trim().slice(0, 180) || full.slice(0, 180)

  // Extract genuine Chrome stderr lines (excluding the `<launching> chrome.exe --proxy-server=...` line)
  const stderrLines = full
    .split(/\r?\n/)
    .filter((line) => !/^\s*<launching>/i.test(line) && !/--proxy-server=/i.test(line))
    .join('\n')

  if (
    /ERR_PROXY|ERR_TUNNEL|ERR_CONNECTION|ERR_TIMED_OUT|ECONNREFUSED|ETIMEDOUT|ERR_NAME_NOT_RESOLVED|407\s+Proxy|SOCKS|proxy\s+auth/i.test(
      `${primarySection}\n${stderrLines}`,
    )
  ) {
    return { kind: 'proxy_network', summary }
  }

  if (
    /Target page, context or browser has been closed|Failed to launch|Process exited|lockfile|SingletonLock|browserType\.launchPersistentContext/i.test(
      primarySection,
    )
  ) {
    return { kind: 'browser_closed', summary }
  }

  return { kind: 'other', summary }
}

/** Returns true when a launchPersistentContext error is recoverable by clearing stuck Windows Chrome locks & retrying. */
export function isRecoverableBrowserLaunchError(rawError: unknown): boolean {
  return classifyBrowserLaunchError(rawError).kind === 'browser_closed'
}

function isAutomationWindowOpen(config?: { activeHoursEnabled?: boolean; activeStartHour?: number; activeEndHour?: number }): boolean {
  if (config?.activeHoursEnabled === false) return true
  const startHour = Math.max(0, Math.min(23, Math.floor(config?.activeStartHour ?? 8)))
  const endHour = Math.max(1, Math.min(24, Math.floor(config?.activeEndHour ?? 21)))
  if (startHour === endHour) return true
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date())
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0)
  return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour
}

interface TaskPayload {
  id: string
  campaignId?: string
  doneAccountIds?: string[]
  campaign: {
    id?: string
    platform: string
    actionType: string
    targetUrl: string
  }
}

interface WorkerStatus {
  running: boolean
  connected: boolean
  tasksCompleted: number
  totalPointsEarned: number
  groupPostsTotal: number
  groupPostsToday: number
  currentTask: string | null
  currentAccountName?: string
  accountCount: number
  activeLocalCampaigns?: string[]
}

type PushEvent = (channel: string, data: any) => void

export class WorkerService {
  private socket: Socket | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private taskCooldownTimer: NodeJS.Timeout | null = null
  private running = false
  private currentTask: string | null = null
  private currentCampaignId: string | null = null
  private currentAccountName: string | undefined = undefined
  private taskQueue: TaskPayload[] = []
  private roundRobinIndex: Record<string, number> = {}
  private ipv6Available = false
  private readonly ipv6FailedAccounts = new Set<string>()
  private localTimers: Record<string, NodeJS.Timeout> = {}
  private cancelledCampaignIds: Set<string> = new Set()
  private activeTaskContext: BrowserContext | null = null
  private activeProfileIds: Set<string> = new Set()
  private readonly windowSlotByAccount = new Map<string, number>()
  private readonly lastProfileClosedAt = new Map<string, number>()
  private activePlatformFilter: string | null = null
  private groupPostExecuting = false
  private groupTurnsInFlight = 0
  private groupRosterCursor = 0
  private groupCampaignId: string | null = null
  private groupSeedTask: TaskPayload | null = null
  private groupPumpTimer: NodeJS.Timeout | null = null
  private groupPumpAt = 0
  private readonly accountRestUntil = new Map<string, number>()
  private readonly runningGroupAccountIds = new Set<string>()
  private runningGroupNames: string[] = []
  private readonly activeGroupContexts = new Set<BrowserContext>()
  private groupPool: {
    items: string[]
    readonly size: number
    claim(): string | undefined
    pushFront(batch: string[]): void
  } | null = null

  private readonly ipv6Service = new Ipv6Service()
  private readonly localProxyService = new LocalProxyService()
  private readonly automationService = new AutomationService()
  private readonly selfHealingService = new SelfHealingService(this.automationService)
  private readonly previewService = new TargetPreviewService()

  private readonly executorRegistry: Map<string, IPlatformExecutor> = new Map<string, IPlatformExecutor>([
    ['FACEBOOK', new FacebookExecutor(this.automationService, this.selfHealingService, this.store)],
    ['TIKTOK', new TikTokExecutor(this.automationService, this.selfHealingService)],
    ['THREADS', new ThreadsExecutor(this.automationService, this.selfHealingService, this.store)],
  ])

  private readonly nurturingService: NurturingService
  readonly scanner: ScannerService

  setGroupJoinAnswerer(answerer: (question: string) => Promise<string | null>): void {
    const executor = this.executorRegistry.get('FACEBOOK') as FacebookExecutor | undefined
    executor?.setGroupJoinAnswerer(answerer)
  }

  constructor(
    private readonly store: StoreService,
    private readonly pushEvent: PushEvent,
  ) {
    this.nurturingService = new NurturingService(
      this.store,
      this.ipv6Service,
      this.localProxyService,
      this.executorRegistry,
      (channel, data) => this.pushEvent(channel, data),
      async (accountId, platform, proxyUrl) => {
        const created = await this.createBrowserContext(accountId, proxyUrl)
        const acc = this.store.getAccounts().find(a => a.id === accountId)
        if (acc) {
          const domain = platform === 'TIKTOK' ? '.tiktok.com' : (platform === 'THREADS' ? '.threads.net' : '.facebook.com')
          await this.injectSessionCookies(created.context, acc, domain)
        }
        return created
      }
    )

    this.scanner = new ScannerService(
      this.store,
      this.ipv6Service,
      this.localProxyService,
      async (account, proxyUrl) => {
        const created = await this.createBrowserContext(account.id, proxyUrl)
        await this.injectSessionCookies(created.context, account, '.facebook.com')
        return created
      },
      // Khi đang đăng/bàn giao nhóm thì Scanner không mở nick khác; chính nick đang chạy sẽ quét 3 nhóm trong lượt của nó
      () => this.nurturingService.isRunning() || this.isGroupPostPipelineActive(),
      (channel, data) => this.pushEvent(channel, data),
      (accountId) => this.activeProfileIds.has(accountId),
    )

    // Liên kết Scanner vào FacebookExecutor để kích hoạt chế độ Luân phiên (Đăng bài 🔄 Săn khách)
    const fbExecutor = this.executorRegistry.get('FACEBOOK') as FacebookExecutor;
    if (fbExecutor && fbExecutor.setScannerService) {
      fbExecutor.setScannerService(this.scanner);
    }

    this.store.onAccountsChanged(() => {
      this.reportCapacityUpdate()
    })

    this.store.onPostStatsChanged(() => {
      this.pushEvent('worker:status', this.getStatus())
    })

    this.store.onBlacklistAdded((url) => {
      if (this.socket?.connected) {
        this.socket.emit('report_blacklist', { url })
      }
    })
  }

  async start() {
    if (this.running) {
      // Báo server quét task ngay lập tức để không phải chờ cronjob 10 giây
      if (this.socket?.connected) {
        this.socket.emit('request_tasks_now')
      }
      return
    }
    this.running = true
    this.localProxyService.start(8888)

    const prefix = await this.ipv6Service.getBasePrefix()
    if (prefix) {
      this.ipv6Available = true
      console.log(`[Worker] ✅ IPv6 khả dụng, prefix: ${prefix}`)
    } else {
      this.ipv6Available = false
      console.warn('[Worker] ⚠️ Mạng không có IPv6 – Tính năng tự động sẽ bị hạn chế')
      this.pushEvent('worker:warning', {
        title: 'Mạng không hỗ trợ IPv6',
        message: 'Mạng Wifi/LAN hiện tại chưa có IPv6 ra Internet. Tính năng cày tự động sẽ không chạy để bảo vệ tài khoản.\n\nVui lòng bật IPv6 trên modem/router (cắm dây LAN hoặc Wifi đều được) hoặc phát 4G từ điện thoại rồi bật lại Worker.',
      })
    }

    const session = this.store.getSession()
    if (!session?.token) return
    this.connect(session.token)
    this.pushEvent('worker:status', this.getStatus())

    // Nếu đã có task sẵn trong hàng đợi thì mới xử lý ngay
    if (this.taskQueue.length > 0) {
      setTimeout(() => {
        this.processNextTask();
      }, 1000);
    }
  }

  stop() {
    this.running = false
    this.activePlatformFilter = null
    this.socket?.disconnect()
    this.socket = null
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.taskCooldownTimer) clearTimeout(this.taskCooldownTimer)

    // Dừng toàn bộ lịch trình cục bộ đang hoạt động khi Worker dừng
    for (const campaignId of Object.keys(this.localTimers)) {
      clearInterval(this.localTimers[campaignId])
      delete this.localTimers[campaignId]
      this.cancelledCampaignIds.add(campaignId)
    }
    this.taskQueue = this.taskQueue.filter(t => {
      const cid = t.campaignId || t.campaign?.id
      return !cid || !cid.startsWith('local_')
    })
    if (this.currentCampaignId) {
      this.cancelledCampaignIds.add(this.currentCampaignId)
    }
    if (this.activeTaskContext) {
      void this.activeTaskContext.close().catch(() => { })
    }
    for (const context of this.activeGroupContexts) {
      void context.close().catch(() => { })
    }
    this.activeGroupContexts.clear()
    if (this.groupPool) this.groupPool.items.length = 0
    if (this.groupPumpTimer) clearTimeout(this.groupPumpTimer)

    this.nurturingService.stopNurturing()
    this.currentTask = null
    this.currentCampaignId = null
    this.localProxyService.stop()
    this.pushEvent('worker:status', this.getStatus())
  }

  private getActiveLocalCampaigns(): string[] {
    const active = new Set<string>(Object.keys(this.localTimers))
    for (const task of this.taskQueue) {
      const cid = task.campaignId || task.campaign?.id
      if (cid && cid.startsWith('local_') && !this.cancelledCampaignIds.has(cid)) {
        active.add(cid)
      }
    }
    if (
      this.currentCampaignId &&
      this.currentCampaignId.startsWith('local_') &&
      !this.cancelledCampaignIds.has(this.currentCampaignId)
    ) {
      active.add(this.currentCampaignId)
    }
    return Array.from(active)
  }

  getStatus(): WorkerStatus {
    const stats = this.store.getWorkerStats()
    const postStats = this.store.getPostStats()
    const accounts = this.store.getAccounts()
    return {
      running: this.running,
      connected: this.socket?.connected ?? false,
      tasksCompleted: stats.tasksCompleted,
      totalPointsEarned: stats.totalPointsEarned,
      groupPostsTotal: postStats.total,
      groupPostsToday: postStats.today,
      currentTask: this.currentTask,
      currentAccountName: this.currentAccountName,
      accountCount: accounts.length,
      activeLocalCampaigns: this.getActiveLocalCampaigns(),
    }
  }

  async previewTarget(url: string, actionType: string): Promise<number | null> {
    const allAccounts = this.store.getAccounts().filter((a) => a.status === 'ACTIVE')
    const account = allAccounts.find((a) => a.isManual) || allAccounts[0] || null
    return this.previewService.previewTarget(url, actionType, account)
  }

  private connect(token: string) {
    this.socket = io(`${SERVER_URL}/worker`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 5000,
    })

    this.socket.on('connect', () => {
      console.log('✅ Connected to FollowFree Server')
      this.pushEvent('worker:connected', true)
      this.reportCapacityUpdate()
      // Yêu cầu task ngay lập tức khi vừa kết nối
      this.socket?.emit('request_tasks_now')
    })

    this.socket.on('disconnect', () => {
      console.log('📴 Disconnected from server')
      this.pushEvent('worker:connected', false)
    })

    this.socket.on('new_task', async (task: TaskPayload) => {
      if (this.activePlatformFilter && task.campaign?.platform !== this.activePlatformFilter) {
        console.log(`[Worker] Bỏ qua task ${task.id} (${task.campaign?.platform}) vì đang trong chế độ ưu tiên ${this.activePlatformFilter}`)
        this.reportTaskResult(task.id, '', false, `Worker is in dedicated ${this.activePlatformFilter} mode`)
        return
      }
      this.taskQueue.push(task)
      if (this.nurturingService.isRunning()) {
        await this.nurturingService.stopNurturing()
        // Đợi Chromium nhả file lock hoàn toàn để tránh crash khi mở lại profile
        await new Promise(r => setTimeout(r, 3000))
      }
      this.processNextTask()
    })

    this.socket.on('sync_blacklist', (list: string[]) => {
      const current = this.store.getGroupBlacklist()
      const merged = Array.from(new Set([...current, ...list]))
        ; (this.store as any).store.set('groupBlacklist', merged)
      console.log(`[Worker] Đã đồng bộ Global Blacklist từ Server (${list.length} nhóm cấm)`)
    })

    this.socket.on('add_blacklist', (url: string) => {
      this.store.addToGroupBlacklist(url)
    })
  }

  reportCapacityUpdate() {
    if (!this.socket?.connected) return
    const accounts = this.store.getAccounts()
    const machineId = this.getMachineId()
    const accountIds = accounts.map(a => a.id)
    let supportedPlatforms = [...new Set(accounts.map((a) => a.platform))]
    if (this.activePlatformFilter) {
      supportedPlatforms = [this.activePlatformFilter]
    }

    this.socket.emit('worker_update', {
      machineId,
      platform: process.platform,
      accountCount: accounts.length,
      supportedPlatforms,
      accountIds,
      currentTask: this.currentTask,
      cpuUsage: 0,
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    })
    this.pushEvent('worker:status', this.getStatus())
    this.pushEvent('worker:status', this.getStatus())
  }

  async startLocalCampaign(config: any) {
    if (this.nurturingService.isRunning()) {
      await this.nurturingService.stopNurturing()
      await new Promise(r => setTimeout(r, 2000))
    }

    if (config.platform === 'THREADS') {
      this.activePlatformFilter = 'THREADS'
      // 1. Loại bỏ toàn bộ các task nền tảng khác đang tồn đọng trong hàng đợi
      this.taskQueue = this.taskQueue.filter(t => t.campaign?.platform === 'THREADS')
      // 2. Dừng tính năng Săn Khách Facebook nếu đang chạy ngầm
      if (this.scanner.isRunning()) {
        console.log('[Worker] Tự động tạm dừng Facebook Scanner khi chạy chiến dịch Threads')
        this.scanner.stop().catch(() => { })
      }
      // 3. Huỷ timer auto post Facebook nếu có
      if (this.localTimers['local_autopost']) {
        clearInterval(this.localTimers['local_autopost'])
        delete this.localTimers['local_autopost']
      }
      this.reportCapacityUpdate()
    }

    const campaignId = config.id || (config.platform === 'THREADS' ? 'local_threads' : 'local_autopost')
    this.cancelledCampaignIds.delete(campaignId)
    if (this.localTimers[campaignId]) {
      clearInterval(this.localTimers[campaignId])
    }

    const fireTask = () => {
      if (this.cancelledCampaignIds.has(campaignId)) return
      const alreadyPendingOrRunning =
        this.currentCampaignId === campaignId ||
        this.taskQueue.some(t => (t.campaignId || t.campaign?.id) === campaignId)
      if (alreadyPendingOrRunning) {
        console.log(`[LocalScheduler] Bỏ qua lượt hẹn giờ của ${campaignId} vì vẫn còn tác vụ đang chạy/chờ bàn giao.`)
        return
      }
      this.taskQueue.push({
        id: `task_${Date.now()}`,
        campaignId,
        campaign: {
          id: campaignId,
          platform: config.platform,
          actionType: config.actionType,
          targetUrl: config.targetUrl,
          metadata: config.metadata,
          targetCount: config.targetCount,
        },
        metadata: config.metadata,
        ...config // Gắn luôn config (bao gồm metadata.postData)
      })
      console.log(`[LocalScheduler] Fired task cho ${campaignId} (${config.platform})`)
      this.pushEvent('worker:status', this.getStatus())
      this.processNextTask()
    }

    // Fire lần đầu tiên luôn
    fireTask()

    // Lên lịch lặp lại nếu có
    if (config.metadata?.schedule?.repeat && config.metadata.schedule.interval > 0) {
      const intervalMs = config.metadata.schedule.interval * 60_000
      this.localTimers[campaignId] = setInterval(fireTask, intervalMs)
      console.log(`[LocalScheduler] Lên lịch lặp lại mỗi ${config.metadata.schedule.interval} phút`)
    }
    this.pushEvent('worker:status', this.getStatus())
  }

  stopLocalCampaign(campaignId = 'local_autopost') {
    if (this.localTimers[campaignId]) {
      clearInterval(this.localTimers[campaignId])
      delete this.localTimers[campaignId]
      console.log(`[LocalScheduler] Đã dừng lịch trình lặp lại ${campaignId}`)
    }

    this.cancelledCampaignIds.add(campaignId)
    const beforeLen = this.taskQueue.length
    this.taskQueue = this.taskQueue.filter(t => (t.campaignId || t.campaign?.id) !== campaignId)
    if (beforeLen !== this.taskQueue.length) {
      console.log(`[LocalScheduler] Đã xóa ${beforeLen - this.taskQueue.length} task chờ của ${campaignId}`)
    }

    if (this.currentCampaignId === campaignId && this.activeTaskContext) {
      console.log(`[LocalScheduler] Đang đóng trình duyệt của tác vụ ${campaignId} đang chạy...`)
      void this.activeTaskContext.close().catch(() => { })
    }
    if (this.groupCampaignId === campaignId) {
      if (this.groupPool) this.groupPool.items.length = 0
      if (this.groupPumpTimer) clearTimeout(this.groupPumpTimer)
      for (const context of this.activeGroupContexts) {
        void context.close().catch(() => { })
      }
    }

    this.pushEvent('worker:status', this.getStatus())
  }

  private readPostGroups(task: TaskPayload): string[] {
    const meta = (task as any).metadata || {}
    const campaignMeta = (task as any).campaign?.metadata || {}
    const groups = [
      ...(meta.remainingGroups || meta.groupIds || meta.schedule?.groupIds || campaignMeta.schedule?.groupIds || campaignMeta.groupIds || []),
    ]
    if (groups.length === 0 && meta.groupId) groups.push(meta.groupId)
    return groups.filter((group: unknown) => typeof group === 'string' && group.trim().length > 0)
  }

  private armGroupPool(task: TaskPayload): boolean {
    const items = this.readPostGroups(task)
    if (items.length === 0) {
      console.error('[Worker] Không có nhóm để đăng.')
      return false
    }
    this.groupPool = {
      items,
      get size() { return items.length },
      claim() { return items.shift() },
      pushFront(batch: string[]) { items.unshift(...batch) },
    }
    this.groupSeedTask = task
    this.groupCampaignId = task.campaignId || task.campaign?.id || 'local_autopost'
    this.currentCampaignId = this.groupCampaignId
    this.currentTask = 'POST_GROUP'
    this.groupRosterCursor = 0
    const slots = Math.min(MAX_ACTIVE_PROFILES, items.length)
    console.log(`[Worker] 🚀 ${slots} nick chạy cùng lúc, mỗi nick một việc. Kho còn ${items.length} nhóm.`)
    this.pushEvent('worker:status', this.getStatus())
    return true
  }

  private facebookRoster() {
    return this.store.getAccounts().filter((account) =>
      (account.platform || '').toUpperCase() === 'FACEBOOK' && account.status === 'ACTIVE',
    )
  }

  private pickParallelAccount(): { account: any; slot: number } | null {
    const baseRoster = this.facebookRoster()
    if (baseRoster.length === 0) return null
    const dailyLimit = this.store.getSettings().maxPostsPerAccountPerDay ?? 8
    const now = Date.now()
    const canPickForPost = (account: any): boolean => {
      if (this.runningGroupAccountIds.has(account.id) || this.activeProfileIds.has(account.id)) return false
      const restUntil = Math.max(this.accountRestUntil.get(account.id) || 0, this.store.getAccountRestUntil(account.id))
      if (restUntil > now) return false
      if (dailyLimit > 0 && this.store.getAccountDailyStats(account.id).postsToday >= dailyLimit) return false
      if (!this.ipv6Available && !parseProxyConfig(account.proxy)) {
        if (!this.store.activeIpv4Accounts.has(account.id) && this.store.activeIpv4Accounts.size >= 5) return false
        this.store.activeIpv4Accounts.add(account.id)
      }
      return true
    }

    // Ưu tiên #1: nick vừa quét xong đang xếp hàng chờ đăng bài (FIFO)
    const pendingPostQueue = this.store.getPendingPostQueue()
    for (const queuedId of pendingPostQueue) {
      const queuedIdx = baseRoster.findIndex((a) => a.id === queuedId)
      if (queuedIdx !== -1 && canPickForPost(baseRoster[queuedIdx])) {
        this.store.dequeueAccountForPost(queuedId)
        return { account: baseRoster[queuedIdx], slot: queuedIdx + 1 }
      }
    }

    // Ưu tiên #2: nick ít bài hôm nay -> điểm sức khỏe cao -> nghỉ lâu nhất để 20-50 nick xoay vòng bền bỉ
    const roster = [...baseRoster].sort((a, b) => {
      const sA = this.store.getAccountDailyStats(a.id)
      const sB = this.store.getAccountDailyStats(b.id)
      if (sA.postsToday !== sB.postsToday) return sA.postsToday - sB.postsToday
      const hA = this.store.getAccountHealth(a.id).score
      const hB = this.store.getAccountHealth(b.id).score
      if (hA !== hB) return hB - hA
      return (sA.lastActiveAt ?? 0) - (sB.lastActiveAt ?? 0)
    })
    for (let index = 0; index < roster.length; index++) {
      const account = roster[index]
      if (!canPickForPost(account)) continue
      this.groupRosterCursor = (index + 1) % roster.length
      return { account, slot: index + 1 }
    }
    return null
  }

  private msUntilNextFreeAccount(): number {
    const now = Date.now()
    const waits = [...this.accountRestUntil.values()].map((until) => until - now).filter((wait) => wait > 0)
    if (waits.length === 0) return 15_000
    return Math.min(...waits) + 300
  }

  private scheduleGroupPump(delayMs: number) {
    const fireAt = Date.now() + delayMs
    if (this.groupPumpTimer && this.groupPumpAt <= fireAt) return
    if (this.groupPumpTimer) clearTimeout(this.groupPumpTimer)
    this.groupPumpAt = fireAt
    this.groupPumpTimer = setTimeout(() => {
      this.groupPumpTimer = null
      this.groupPumpAt = 0
      this.pumpGroupTurns()
    }, delayMs)
  }

  private finishGroupWaveIfIdle() {
    if (this.groupTurnsInFlight > 0 || !this.groupPool || this.groupPool.size > 0) return
    console.log('[Worker] ✅ Hết danh sách nhóm. Các nick đang chạy đã xong phần của mình.')
    this.groupPool = null
    this.groupSeedTask = null
    this.groupCampaignId = null
    if (this.currentTask === 'POST_GROUP') this.currentTask = null
    this.currentCampaignId = null
    this.currentAccountName = undefined
    this.runningGroupNames = []
    this.pushEvent('worker:status', this.getStatus())
    if (this.taskQueue.length > 0) {
      setTimeout(() => { void this.processNextTask() }, 1000)
    }
  }

  private pumpGroupTurns() {
    if (!this.running || !this.groupPool || !this.groupSeedTask) return
    if (this.groupCampaignId && this.cancelledCampaignIds.has(this.groupCampaignId)) {
      this.groupPool.items.length = 0
      this.finishGroupWaveIfIdle()
      return
    }
    if (!isAutomationWindowOpen(this.store.getAiConfig())) {
      this.scheduleGroupPump(60_000)
      return
    }

    while (this.groupTurnsInFlight < MAX_PARALLEL_GROUP_POST_THREADS && this.groupPool.size > 0) {
      const picked = this.pickParallelAccount()
      if (!picked) {
        const dailyLimit = this.store.getSettings().maxPostsPerAccountPerDay ?? 8
        const anyoneCanPostLater = this.facebookRoster().some((account) => {
          if (this.runningGroupAccountIds.has(account.id) || this.activeProfileIds.has(account.id)) return true
          if ((this.accountRestUntil.get(account.id) || 0) > Date.now() || this.store.getAccountRestUntil(account.id) > Date.now()) return true
          const postsToday = this.store.getAccountDailyStats(account.id).postsToday
          return dailyLimit <= 0 || postsToday < dailyLimit
        })
        if (!anyoneCanPostLater) {
          console.warn(this.facebookRoster().length === 0
            ? '[Worker] Không còn nick Facebook ACTIVE để đăng.'
            : `[Worker] 🛡️ Các nick đã chạm trần ${dailyLimit} bài/ngày. Dừng để bảo vệ nick.`)
          this.groupPool.items.length = 0
          this.finishGroupWaveIfIdle()
        } else {
          this.scheduleGroupPump(this.msUntilNextFreeAccount())
        }
        break
      }

      this.groupTurnsInFlight++
      this.runningGroupAccountIds.add(picked.account.id)
      const restMs = 120_000 + Math.floor(Math.random() * 60_000)
      void this.runParallelTurn(picked.account, picked.slot).finally(() => {
        this.groupTurnsInFlight--
        this.runningGroupAccountIds.delete(picked.account.id)
        this.runningGroupNames = this.runningGroupNames.filter((name) => name !== picked.account.username)
        this.currentAccountName = this.runningGroupNames.join(', ') || undefined
        const restUntil = Date.now() + restMs
        this.accountRestUntil.set(picked.account.id, Math.max(restUntil, this.store.getAccountRestUntil(picked.account.id)))
        this.store.setAccountRestUntil(picked.account.id, Math.max(restUntil, this.store.getAccountRestUntil(picked.account.id)))
        const mins = Math.floor(restMs / 60_000)
        const secs = Math.round((restMs % 60_000) / 1000)
        console.log(`[Worker] ⏳ ${picked.account.username} nghỉ ${mins} phút ${secs} giây. Slot này chờ hết giờ nghỉ rồi mới gọi nick kế tiếp.`)
        this.pushEvent('worker:status', this.getStatus())
        this.scheduleGroupPump(restMs)
        this.finishGroupWaveIfIdle()
      })
    }
  }

  private async runParallelTurn(account: any, slot: number) {
    const seed = this.groupSeedTask
    if (!seed || !this.groupPool) return
    const turnTask: any = {
      ...seed,
      id: `task_${Date.now()}_${account.id}`,
      metadata: { ...((seed as any).metadata || {}), accountSlot: slot },
    }
    turnTask.__groupPool = this.groupPool
    this.runningGroupNames.push(account.username)
    this.currentAccountName = this.runningGroupNames.join(', ')
    this.currentTask = 'POST_GROUP'
    const scanFirst = slot % 2 === 1
    console.log(`[Worker] 🔢 Nick #${slot} "${account.username}" chạy song song (${scanFirst ? 'quét 3 nhóm rồi đăng 2–5' : 'đăng 2–5 rồi quét 3 nhóm'})`)
    this.pushEvent('worker:status', this.getStatus())

    const executor = this.executorRegistry.get('FACEBOOK')
    if (!executor) return
    this.groupPostExecuting = true
    try {
      const result = await this.executeWithPlaywright(turnTask, account, executor)
      if (result === 'RESTRICTED') {
        console.warn(`[Worker] Tài khoản ${account.username} bị giới hạn/cấm đăng. Cập nhật trạng thái -> RESTRICTED`)
        this.store.updateAccountStatus(account.id, 'RESTRICTED')
        this.reportTaskResult(turnTask.id, account.id, false, 'RESTRICTED')
        const campaignId = this.groupCampaignId || seed.campaignId || seed.campaign?.id || 'local_autopost'
        console.warn(`[Worker] Dừng toàn bộ lượt Auto Post ${campaignId} sau khi phát hiện hạn chế.`)
        this.stopLocalCampaign(campaignId)
      } else if (result === true) {
        this.store.recordAccountSuccess(account.id)
        this.store.enqueueAccountForScan(account.id)
        const stats = this.store.getWorkerStats()
        this.store.updateWorkerStats({
          tasksCompleted: stats.tasksCompleted + 1,
          totalPointsEarned: stats.totalPointsEarned + 1,
          lastRunAt: new Date().toISOString(),
        })
        this.reportTaskResult(turnTask.id, account.id, true)
        this.pushEvent('worker:task_completed', { taskId: turnTask.id, accountName: account.username })
      } else {
        const health = this.store.recordAccountFailure(account.id)
        if (health.consecutiveErrors >= 3) {
          const penaltyUntil = Date.now() + 2 * 60 * 60 * 1000
          this.accountRestUntil.set(account.id, penaltyUntil)
          this.store.setAccountRestUntil(account.id, penaltyUntil)
          console.warn(`[Worker] 🛡️ Nick ${account.username} lỗi ${health.consecutiveErrors} lần liên tiếp -> tự cho nghỉ 2 giờ để bảo vệ nick.`)
        }
        this.reportTaskResult(turnTask.id, account.id, false, result === 'ALREADY_DONE' ? 'ALREADY_DONE' : undefined)
      }
    } catch (err: any) {
      const health = this.store.recordAccountFailure(account.id)
      if (health.consecutiveErrors >= 3) {
        const penaltyUntil = Date.now() + 2 * 60 * 60 * 1000
        this.accountRestUntil.set(account.id, penaltyUntil)
        this.store.setAccountRestUntil(account.id, penaltyUntil)
      }
      console.error('Task execution error:', err)
      if (account.status === 'CHECKPOINT' || /checkpoint|xác minh danh tính/i.test(String(err?.message || ''))) {
        const campaignId = this.groupCampaignId || seed.campaignId || seed.campaign?.id || 'local_autopost'
        console.warn(`[Worker] Dừng toàn bộ lượt Auto Post ${campaignId} do tài khoản ${account.username} gặp checkpoint.`)
        this.stopLocalCampaign(campaignId)
      }
      this.reportTaskResult(turnTask.id, account.id, false, err.message)
    } finally {
      if (this.groupTurnsInFlight <= 1) this.groupPostExecuting = false
    }
  }

  private async processNextTask() {
    if (!this.running) return
    if (!isAutomationWindowOpen()) {
      this.taskCooldownTimer = setTimeout(() => { void this.processNextTask() }, 60_000)
      return
    }

    const head = this.taskQueue[0]
    const headIsFacebookPost = head?.campaign?.actionType === 'POST_GROUP'
      && (head.campaign?.platform || '').toUpperCase() === 'FACEBOOK'
    if (this.groupPool || headIsFacebookPost) {
      if (!this.groupPool && headIsFacebookPost) {
        if (this.currentTask && this.currentTask !== 'POST_GROUP') return
        const task = this.taskQueue.shift()!
        const taskCampaignId = task.campaignId || task.campaign?.id || null
        if (taskCampaignId && this.cancelledCampaignIds.has(taskCampaignId)) {
          return this.processNextTask()
        }
        if (!this.armGroupPool(task)) return
      }
      this.pumpGroupTurns()
      return
    }

    if (this.currentTask || this.groupTurnsInFlight > 0) return
    if (this.taskQueue.length === 0) return
    const task = this.taskQueue.shift()!
    const taskCampaignId = task.campaignId || task.campaign?.id || null
    if (taskCampaignId && this.cancelledCampaignIds.has(taskCampaignId)) {
      console.log(`[Worker] Bỏ qua task ${task.id} vì lịch trình ${taskCampaignId} đã bị dừng`)
      return this.processNextTask()
    }
    if (this.activePlatformFilter && task.campaign?.platform !== this.activePlatformFilter) {
      console.log(`[Worker] Bỏ qua task ${task.id} (${task.campaign?.platform}) vì đang trong chế độ ưu tiên ${this.activePlatformFilter}`)
      return this.processNextTask()
    }

    if (!this.ipv6Available) {
      console.warn('[Worker] 🚨 Mạng không có IPv6 - Bật chế độ giới hạn 5 tài khoản luân phiên trên IPv4')
    }

    const executor = this.executorRegistry.get(task.campaign.platform)
    if (!executor) {
      this.reportTaskResult(task.id, '', false, `Unsupported platform: ${task.campaign.platform}`)
      this.finishTask()
      return
    }

    this.currentTask = task.id
    this.currentCampaignId = taskCampaignId
    this.currentAccountName = undefined
    this.pushEvent('worker:status', this.getStatus())
    console.log(`▶️ Executing task ${task.id}: ${task.campaign.actionType}`)

    try {
      const accounts = this.store.getAccounts()
      const doneIds = new Set(task.doneAccountIds || [])
      let matchingAccounts = accounts.filter((a) => {
        if ((a.platform || '').toUpperCase() !== (task.campaign.platform || '').toUpperCase()) return false;
        if (doneIds.has(a.id)) return false;

        if (a.status === 'ACTIVE') return true;

        if (a.status === 'RESTRICTED') {
          // Thử lại sau cooldown tăng dần (24h -> 3 ngày -> 7 ngày)
          const restrictedAt = a.restrictedAt || 0;
          const cooldownMs = getRestrictionCooldownMs(a.restrictCount || 1);
          if (Date.now() - restrictedAt > cooldownMs) {
            return true; // Cho phép dùng lại để thử
          }
        }
        return false;
      })

      if (!this.ipv6Available) {
        matchingAccounts = matchingAccounts.filter((a) => {
          // Nick đã gắn Proxy riêng thì không bị giới hạn 5 nick IPv4
          if (parseProxyConfig(a.proxy)) return true
          if (this.store.activeIpv4Accounts.has(a.id)) return true
          if (this.store.activeIpv4Accounts.size < 5) {
            this.store.activeIpv4Accounts.add(a.id)
            return true
          }
          return false
        })
      }

      const isGroupPostTask =
        task.campaign.actionType === 'POST_GROUP' || task.campaign.actionType === 'SHARE_GROUP'
      const dailyLimit = this.store.getSettings().maxPostsPerAccountPerDay ?? 8

      if (isGroupPostTask && dailyLimit > 0) {
        const underLimit = matchingAccounts.filter((a) => {
          const stats = this.store.getAccountDailyStats(a.id)
          return stats.postsToday < dailyLimit
        })
        if (underLimit.length === 0 && matchingAccounts.length > 0) {
          console.warn(
            `[Worker] 🛡️ Tất cả ${matchingAccounts.length} tài khoản đã đạt giới hạn an toàn ${dailyLimit} bài/ngày. Tạm dừng để bảo vệ dàn nick!`,
          )
          this.reportTaskResult(task.id, '', false, `Daily safety cap (${dailyLimit} posts/account) reached`)
          this.finishTask()
          return
        }
        matchingAccounts = underLimit
      }

      if (matchingAccounts.length === 0) {
        console.log(`[Worker] 🚨 Task ${task.id} bị từ chối do không có tài khoản phù hợp!`);
        console.log(`[Worker] Danh sách tài khoản hiện có:`, accounts.map((a: any) => ({ platform: a.platform, status: a.status })));
        console.log(`[Worker] Yêu cầu của task: platform=${task.campaign.platform}, doneIds=`, Array.from(doneIds));

        this.reportTaskResult(task.id, '', false, 'All accounts already participated in this campaign')
        this.finishTask()
        return
      }

      const platform = task.campaign.platform
      // Không mở trùng 1 nick đang chạy Scanner/Manual cùng lúc
      const idleMatchingAccounts = matchingAccounts.filter((a) => !this.activeProfileIds.has(a.id))
      if (idleMatchingAccounts.length === 0) {
        console.log('[Worker] ⏳ Tất cả tài khoản phù hợp đang bận quét/chạy tác vụ khác. Hoãn task 15 giây để tránh đụng profile...')
        this.taskQueue.unshift(task)
        this.currentTask = null
        this.currentCampaignId = null
        this.currentAccountName = undefined
        this.pushEvent('worker:status', this.getStatus())
        this.taskCooldownTimer = setTimeout(() => this.processNextTask(), 15_000)
        return
      }

      let account: any
      if (isGroupPostTask) {
        const lastAccountId = (task as any).metadata?.lastAccountId as string | undefined
        // Đi đúng thứ tự danh sách nick: nick 1 xong thì nick 2, không nhảy theo số bài trong ngày
        const roster = this.store.getAccounts().filter((a) =>
          (a.platform || '').toUpperCase() === platform.toUpperCase() && a.status === 'ACTIVE',
        )
        const eligibleIds = roster
          .filter((a) => idleMatchingAccounts.some((idle) => idle.id === a.id))
          .map((a) => a.id)
        let cursor = 0
        if (lastAccountId) {
          const lastIdx = roster.findIndex((a) => a.id === lastAccountId)
          cursor = lastIdx >= 0 ? (lastIdx + 1) % Math.max(roster.length, 1) : 0
        }
        let chosenId = eligibleIds[0]
        if (roster.length > 0 && eligibleIds.length > 0) {
          for (let step = 0; step < roster.length; step++) {
            const candidate = roster[(cursor + step) % roster.length]
            if (eligibleIds.includes(candidate.id)) {
              chosenId = candidate.id
              break
            }
          }
        }
        account = idleMatchingAccounts.find((a) => a.id === chosenId) || idleMatchingAccounts[0]
        const slot = Math.max(1, roster.findIndex((a) => a.id === account.id) + 1)
        const scanFirst = slot % 2 === 1
          ; (task as any).metadata = { ...((task as any).metadata || {}), accountSlot: slot }
        const accStats = this.store.getAccountDailyStats(account.id)
        console.log(
          `[Worker] 🔢 Nick #${slot} "${account.username}" (${scanFirst ? 'lẻ: quét 3 nhóm → đăng 2–5 nhóm' : 'chẵn: đăng 2–5 nhóm → quét 3 nhóm'}) · đã đăng ${accStats.postsToday}/${dailyLimit} bài hôm nay`,
        )
      } else {
        if (this.roundRobinIndex[platform] === undefined) {
          this.roundRobinIndex[platform] = 0
        }
        const index = this.roundRobinIndex[platform] % idleMatchingAccounts.length
        account = idleMatchingAccounts[index]
        this.roundRobinIndex[platform]++
      }

      this.currentAccountName = account.username
      this.pushEvent('worker:status', this.getStatus())

      if (isGroupPostTask) this.groupPostExecuting = true
      const result = await this.executeWithPlaywright(task, account, executor)

      // Nếu nick hiện tại đã hoàn thành lượt random 2-5 bài (hoặc chạm trần ngày) mà vẫn còn nhóm chưa đăng -> giao phần còn lại cho nick kế tiếp trong dàn 4 nick
      const remainingGroups = (task as any).metadata?.remainingGroups
      if (
        isGroupPostTask &&
        Array.isArray(remainingGroups) &&
        remainingGroups.length > 0 &&
        this.running &&
        (!taskCampaignId || !this.cancelledCampaignIds.has(taskCampaignId))
      ) {
        const hasEligibleForNextTurn = accounts.some((a) => {
          if ((a.platform || '').toUpperCase() !== platform.toUpperCase()) return false
          if (a.status !== 'ACTIVE') return false
          if (!this.ipv6Available && !parseProxyConfig(a.proxy) && !this.store.activeIpv4Accounts.has(a.id) && this.store.activeIpv4Accounts.size >= 5) {
            return false
          }
          const postsToday = this.store.getAccountDailyStats(a.id).postsToday
          return dailyLimit <= 0 || postsToday < dailyLimit
        })

        if (hasEligibleForNextTurn) {
          console.log(`[Worker] 🔄 Chuyển ${remainingGroups.length} nhóm còn lại sang lượt tiếp theo (xoay sang nick khác).`)
          this.taskQueue.push({
            ...task,
            id: `task_${Date.now()}_handoff`,
            metadata: {
              ...((task as any).metadata || {}),
              remainingGroups,
              lastAccountId: account.id,
            },
          } as TaskPayload)
        }
      }

      if (result === 'ALREADY_DONE') {
        this.reportTaskResult(task.id, account.id, false, 'ALREADY_DONE')
      } else if (result === 'RESTRICTED') {
        console.warn(`[Worker] Tài khoản ${account.username} bị giới hạn/cấm đăng. Cập nhật trạng thái -> RESTRICTED`);
        this.store.updateAccountStatus(account.id, 'RESTRICTED');
        this.reportTaskResult(task.id, account.id, false, 'RESTRICTED');
      } else {
        const success = result === true;
        if (success && account.status === 'RESTRICTED') {
          console.log(`[Worker] Tài khoản ${account.username} đã hết hạn chế -> ACTIVE`);
          this.store.updateAccountStatus(account.id, 'ACTIVE');
        }
        this.reportTaskResult(task.id, account.id, success)
        if (success) {
          const stats = this.store.getWorkerStats()
          this.store.updateWorkerStats({
            tasksCompleted: stats.tasksCompleted + 1,
            totalPointsEarned: stats.totalPointsEarned + 1,
            lastRunAt: new Date().toISOString(),
          })
          this.pushEvent('worker:task_completed', { taskId: task.id, accountName: account.username })
        }
      }
    } catch (err: any) {
      console.error('Task execution error:', err)
      this.reportTaskResult(task.id, '', false, err.message)
    } finally {
      this.finishTask()
    }
  }

  private isGroupPostPipelineActive(): boolean {
    if (this.groupPostExecuting || this.groupTurnsInFlight > 0) return true
    if (this.groupPool && this.groupPool.size > 0) return true
    return this.taskQueue.some((t) => {
      const action = t.campaign?.actionType
      return action === 'POST_GROUP' || action === 'SHARE_GROUP'
    })
  }

  private finishTask() {
    this.groupPostExecuting = false
    if (this.currentCampaignId && !this.localTimers[this.currentCampaignId]) {
      this.cancelledCampaignIds.delete(this.currentCampaignId)
    }
    this.currentTask = null
    this.currentCampaignId = null
    this.currentAccountName = undefined
    this.pushEvent('worker:status', this.getStatus())
    if (this.taskQueue.length > 0) {
      const nextTask = this.taskQueue[0]
      const isHandoff = nextTask?.id?.endsWith('_handoff')
      // Nick vừa xong lượt thì nghỉ 2–3 phút rồi mới tới nick kế tiếp trong danh sách
      const cooldownMs = isHandoff
        ? (Math.floor(Math.random() * 60_000) + 120_000)
        : TASK_COOLDOWN_MS
      if (isHandoff) {
        const mins = Math.floor(cooldownMs / 60_000)
        const secs = Math.round((cooldownMs % 60_000) / 1000)
        console.log(`[Worker] ⏳ Nick này nghỉ ${mins} phút ${secs} giây rồi tới nick tiếp theo, cho đến khi hết danh sách nhóm...`)
      }
      this.taskCooldownTimer = setTimeout(() => this.processNextTask(), cooldownMs)
    }
  }

  isProfileBusy(accountId: string): boolean {
    return this.activeProfileIds.has(accountId)
  }

  getActiveProfileCount(): number {
    return this.activeProfileIds.size
  }

  /**
   * Creates an isolated Playwright session for a specific Facebook account using its
   * OmniLogin fingerprint, proxy, and cookies. Returns null if the profile is currently busy.
   */
  async createManagedSession(accountId: string): Promise<{ context: BrowserContext; page: Page } | null> {
    const account = this.store.findAccountById(accountId)
    if (!account) return null

    let fallbackProxyUrl: string | undefined
    if (!parseProxyConfig(account.proxy) && !this.ipv6FailedAccounts.has(account.id)) {
      if (!this.ipv6Available) {
        const prefix = await this.ipv6Service.getBasePrefix().catch(() => null)
        if (prefix) {
          this.ipv6Available = true
          console.log(`[Worker] ✅ IPv6 khả dụng cho AI session, prefix: ${prefix}`)
        }
      }
      if (this.ipv6Available) {
        const fixedIp = this.ipv6Service.generateFixedIpv6ForAccount(account.id)
        if (fixedIp && (await this.ipv6Service.bindIpToSystem(fixedIp))) {
          fallbackProxyUrl = await this.localProxyService.ensureProxyForBindIp(fixedIp)
        } else {
          this.ipv6FailedAccounts.add(account.id)
          console.warn(`[Worker] ⚠️ Không gắn được IPv6 riêng cho ${account.username}, chỉ nick này dùng mạng trực tiếp (các nick khác giữ nguyên IPv6).`)
          this.store.emitSystemAlert({
            key: `ipv6:${account.id}`,
            accountId: account.id,
            cooldownMs: 6 * 60 * 60 * 1000,
            text: `🌐 Nick "${account.displayName || account.username}" không gắn được IPv6 riêng nên đang dùng mạng trực tiếp — kiểm tra lại IPv6/Proxy để tránh nhiều nick chung IP.`,
          })
        }
      }
    }

    try {
      const created = await this.createBrowserContext(accountId, fallbackProxyUrl)
      await this.injectSessionCookies(created.context, account, '.facebook.com').catch(() => { })
      return created
    } catch (error: any) {
      this.activeProfileIds.delete(accountId)
      const classified = classifyBrowserLaunchError(error?.message || error)
      if (classified.kind === 'proxy_network') {
        this.store.emitSystemAlert({
          key: `proxy:${account.id}`,
          accountId: account.id,
          cooldownMs: 60 * 60 * 1000,
          text: `🔌 Nick "${account.displayName || account.username}" không mở được trình duyệt do lỗi mạng/proxy: ${classified.summary}`,
        })
      } else if (classified.kind === 'browser_closed') {
        this.store.emitSystemAlert({
          key: `browser-launch:${account.id}`,
          accountId: account.id,
          cooldownMs: 30 * 60 * 1000,
          text: `🖥️ Nick "${account.displayName || account.username}" mở Chrome bị đóng đột ngột sau khi tự thử lại (kẹt tiến trình/profile trên máy) — app sẽ tự thử lại lượt sau: ${classified.summary}`,
        })
      }
      throw error
    }
  }

  /**
   * Opens an isolated Playwright browser profile using the exact same fingerprint,
   * proxy, and persistent profile directory as automated tasks (OmniLogin behavior).
   */
  async openAccountBrowser(accountId: string, targetUrl?: string): Promise<{ success: boolean; error?: string; unreadCount?: number }> {
    const account = this.store.findAccountById(accountId)
    if (!account) return { success: false, error: 'Không tìm thấy tài khoản' }
    if (this.activeProfileIds.has(accountId)) {
      return {
        success: false,
        error: 'Profile của nick này đang chạy tác vụ tự động. Vui lòng đợi xong hoặc dừng trước khi mở thủ công.',
      }
    }
    if (this.activeProfileIds.size >= MAX_ACTIVE_PROFILES) {
      return { success: false, error: `Đã có ${MAX_ACTIVE_PROFILES} profile đang chạy. Tài khoản này sẽ được mở sau khi có profile rảnh.` }
    }

    const platform = (account.platform || 'FACEBOOK').toUpperCase()
    const domainMap: Record<string, { url: string; cookieDomain: string }> = {
      FACEBOOK: { url: 'https://www.facebook.com', cookieDomain: '.facebook.com' },
      TIKTOK: { url: 'https://www.tiktok.com', cookieDomain: '.tiktok.com' },
      THREADS: { url: 'https://www.threads.net', cookieDomain: '.threads.net' },
      YOUTUBE: { url: 'https://www.youtube.com', cookieDomain: '.youtube.com' },
      INSTAGRAM: { url: 'https://www.instagram.com', cookieDomain: '.instagram.com' },
      X: { url: 'https://x.com', cookieDomain: '.x.com' },
      TWITTER: { url: 'https://x.com', cookieDomain: '.x.com' },
    }
    const target = domainMap[platform] || domainMap.FACEBOOK

    let fallbackProxyUrl: string | undefined
    if (!parseProxyConfig(account.proxy) && !this.ipv6FailedAccounts.has(account.id)) {
      if (!this.ipv6Available) {
        const prefix = await this.ipv6Service.getBasePrefix().catch(() => null)
        if (prefix) {
          this.ipv6Available = true
          console.log(`[Worker] ✅ IPv6 khả dụng cho AI session, prefix: ${prefix}`)
        }
      }
      if (this.ipv6Available) {
        const fixedIp = this.ipv6Service.generateFixedIpv6ForAccount(account.id)
        if (fixedIp && (await this.ipv6Service.bindIpToSystem(fixedIp))) {
          fallbackProxyUrl = await this.localProxyService.ensureProxyForBindIp(fixedIp)
        } else {
          this.ipv6FailedAccounts.add(account.id)
          console.warn(`[Worker] ⚠️ Không gắn được IPv6 riêng cho ${account.username}, chỉ nick này dùng mạng trực tiếp (các nick khác giữ nguyên IPv6).`)
        }
      }
    }

    const { context, page } = await this.createBrowserContext(accountId, fallbackProxyUrl, { forceHeadless: false })
    await this.injectSessionCookies(context, account, target.cookieDomain).catch(() => { })

    let latestCookies: any[] = []
    let syncTimer: NodeJS.Timeout | null = null

    const captureCookies = async () => {
      try {
        const cookies = await context.cookies()
        if (cookies && cookies.length > 0) {
          latestCookies = cookies
        }
      } catch { }
    }

    syncTimer = setInterval(() => {
      void captureCookies()
    }, 3000)

    context.on('close', () => {
      if (syncTimer) {
        clearInterval(syncTimer)
        syncTimer = null
      }
      if (latestCookies.length > 0) {
        const hasLoginCookie = latestCookies.some(
          c => c.name === 'c_user' || c.name === 'sessionid' || c.name === 'ds_user_id',
        )
        // Only overwrite stored cookies when a real authenticated session exists
        if (hasLoginCookie) {
          this.store.updateAccountCookie(accountId, JSON.stringify(latestCookies))
          this.store.updateAccountStatus(accountId, 'ACTIVE')
          this.reportCapacityUpdate()
          console.log(`[OmniProfile] Đã lưu ${latestCookies.length} cookies cho ${account.username} sau khi đóng trình duyệt.`)
        } else {
          console.warn(`[OmniProfile] Phiên đóng cho ${account.username} chưa có cookie đăng nhập -> giữ nguyên cookie đã lưu.`)
        }
      }
    })

    const destination = targetUrl || target.url
    if (!/^https:\/\/(?:www\.)?facebook\.com(?:\/|$)/i.test(destination) && platform === 'FACEBOOK') {
      await context.close().catch(() => { })
      return { success: false, error: 'Link Facebook không hợp lệ' }
    }
    try {
      await page.goto(destination, { waitUntil: 'domcontentloaded', timeout: 35000 })
      if (/facebook\.com\/messages\//i.test(destination)) {
        await this.fillMessengerRecoveryPin(page, account.messengerPin)
      }
    } catch (error: any) {
      console.error(`[OmniProfile] Không mở được trang ${destination}:`, error?.message || error)
      return { success: false, error: `Không tải được trang tài khoản: ${error?.message || 'lỗi điều hướng'}` }
    }
    void captureCookies()
    if (/facebook\.com\/messages\//i.test(destination)) {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const unreadCount = await page.evaluate(() => {
        const blueDots = new Set<Element>()
        for (const el of Array.from(document.querySelectorAll('*'))) {
          const text = `${el.getAttribute('aria-label') || ''} ${(el as HTMLElement).innerText || ''}`.toLowerCase()
          const style = window.getComputedStyle(el as HTMLElement)
          const rect = (el as HTMLElement).getBoundingClientRect()
          const match = style.backgroundColor.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
          if (match && Number(match[3]) > Number(match[1]) * 1.4 && Number(match[3]) > Number(match[2]) * 1.25 && rect.width >= 5 && rect.width <= 20 && rect.height >= 5 && rect.height <= 20) blueDots.add(el)
        }
        if (blueDots.size > 0) return blueDots.size
        return Array.from(document.querySelectorAll('[aria-label*="chưa đọc" i], [aria-label*="unread" i]')).length
      }).catch(() => 0)
      return { success: true, unreadCount }
    }
    return { success: true }
  }

  private async fillMessengerRecoveryPin(page: Page, pin?: string): Promise<void> {
    if (!pin?.trim()) return
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const dialog = page.locator('[role="dialog"]:visible').last()
      if (await dialog.count().catch(() => 0) === 0) continue
      const dialogText = await dialog.innerText().catch(() => '')
      if (!/(nhập mã PIN để khôi phục|enter your PIN to restore|mã PIN)/i.test(dialogText)) continue
      const inputs = dialog.locator('input:visible')
      const count = await inputs.count().catch(() => 0)
      if (count >= 6) {
        for (let i = 0; i < 6; i += 1) await inputs.nth(i).fill('1').catch(() => { })
      } else {
        if (count > 0) {
          await inputs.first().click().catch(() => { })
          await page.keyboard.type(pin.trim(), { delay: 80 }).catch(() => { })
        }
      }
      const confirmButton = dialog.getByRole('button', { name: /tiếp tục|khôi phục|xác nhận|continue|restore|confirm|done/i }).last()
      if (await confirmButton.isVisible().catch(() => false)) await confirmButton.click().catch(() => { })
      else await page.keyboard.press('Enter').catch(() => { })
      await new Promise((resolve) => setTimeout(resolve, 4000))
      return
    }
  }

  /** Removes stale Chrome/Edge lock files (including Windows `lockfile` & `DevToolsActivePort`). */
  private clearProfileLockFiles(profilePath: string): void {
    const path = require('path')
    const fs = require('fs')
    const lockFiles = ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']
    for (const lf of lockFiles) {
      const lfPath = path.join(profilePath, lf)
      if (fs.existsSync(lfPath)) {
        try { fs.unlinkSync(lfPath) } catch { }
      }
    }
  }

  /**
   * On Windows, kills any orphaned chrome.exe / msedge.exe processes still holding this exact
   * `profilePath` (strictly boundary-matched so personal Chrome and other profiles are never touched).
   */
  private async cleanupOrphanBrowserForProfile(profilePath: string): Promise<void> {
    if (process.platform !== 'win32' || !profilePath) return
    const psScript = [
      '$target = $env:FOLLOWFREE_TARGET_PROFILE',
      'if ($target) {',
      '  $escaped = [Regex]::Escape($target)',
      '  $pattern = "$escaped($|[\\s\\"\'\\\\/])"',
      '  Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\' OR Name=\'msedge.exe\'" -ErrorAction SilentlyContinue |',
      '    Where-Object { $_.CommandLine -and ($_.CommandLine -imatch $pattern) } |',
      '    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      '}',
    ].join('\n')

    await new Promise<void>((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          timeout: 6000,
          windowsHide: true,
          env: { ...process.env, FOLLOWFREE_TARGET_PROFILE: profilePath },
        },
        () => resolve(),
      )
    })
  }

  private async createBrowserContext(
    accountId: string,
    proxyUrl?: string,
    options?: { forceHeadless?: boolean },
  ): Promise<{ context: BrowserContext; page: Page }> {
    // Shared FIFO-style slot gate for scanner, AI, worker and manual profiles.
    // One profile ID can only own one live context.
    while (this.activeProfileIds.has(accountId) || this.activeProfileIds.size >= MAX_ACTIVE_PROFILES) {
      await new Promise((resolve) => setTimeout(resolve, 750))
    }
    this.activeProfileIds.add(accountId)
    const usedSlots = new Set(this.windowSlotByAccount.values())
    let slot = 0
    while (usedSlots.has(slot)) slot += 1
    this.windowSlotByAccount.set(accountId, slot)

    // Wait briefly if this exact profile just closed so Windows chrome.exe finishes releasing `lockfile`
    const reopenCooldownMs =
      process.platform === 'win32' ? PROFILE_REOPEN_COOLDOWN_MS_WIN : PROFILE_REOPEN_COOLDOWN_MS_UNIX
    const lastClosedAt = this.lastProfileClosedAt.get(accountId) ?? 0
    const elapsedSinceClose = Date.now() - lastClosedAt
    if (lastClosedAt > 0 && elapsedSinceClose < reopenCooldownMs) {
      await new Promise((resolve) => setTimeout(resolve, reopenCooldownMs - elapsedSinceClose))
    }

    const { app, screen } = require('electron')
    const path = require('path')
    const fs = require('fs')

    const profilePath = path.join(app.getPath('userData'), 'profiles', accountId)

    // Đảm bảo thư mục profile tồn tại và xoá lock file sót lại nếu crash (cả lockfile của Windows)
    if (!fs.existsSync(profilePath)) {
      fs.mkdirSync(profilePath, { recursive: true })
    } else {
      this.clearProfileLockFiles(profilePath)
    }

    const account = accountId ? this.store.findAccountById(accountId) : undefined
    const { fingerprint, changed } = ensureAccountFingerprint(
      accountId || 'default',
      account?.userAgent,
      account?.fingerprint,
    )
    if (changed && account) {
      this.store.updateAccountFingerprint(account.id, fingerprint)
    }

    const settings = this.store.getSettings()
    const isHeadless = options?.forceHeadless === false ? false : (settings?.runHeadless ?? false)

    // Ưu tiên Proxy riêng gắn trên nick, sau đó mới tới fallback IPv6 local proxy
    const accountProxy = parseProxyConfig(account?.proxy)
    const effectiveProxy = accountProxy
      ? {
        server: accountProxy.server,
        ...(accountProxy.username ? { username: accountProxy.username } : {}),
        ...(accountProxy.password ? { password: accountProxy.password } : {}),
      }
      : proxyUrl
        ? { server: proxyUrl }
        : undefined

    const launchArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--test-type',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--disk-cache-size=20000000',
      '--js-flags=--max-old-space-size=1024',
      '--disable-features=PreloadMediaEngagementData,MediaEngagementBypassAutoplayPolicies,RendererCodeIntegrity',
      '--autoplay-policy=user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      ...(process.platform === 'win32' ? ['--disable-gpu-sandbox'] : []),
    ]

    if (effectiveProxy) {
      // Chặn rò rỉ IP thật qua WebRTC khi chạy qua Proxy
      launchArgs.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
    }

    if (!isHeadless) {
      try {
        const workArea = screen.getPrimaryDisplay().workArea
        const cols = 3
        const colW = Math.max(360, Math.floor(workArea.width / cols))
        const colIdx = slot % cols
        const rowOffset = slot >= cols ? 36 : 0
        const winX = workArea.x + colIdx * colW
        const winY = workArea.y + rowOffset
        const winW = colIdx === cols - 1 ? Math.max(360, workArea.width - colW * (cols - 1)) : colW
        const winH = Math.max(520, workArea.height - rowOffset)
        launchArgs.push(`--window-position=${winX},${winY}`, `--window-size=${winW},${winH}`)
      } catch {
        // Fallback to default window sizing if Electron screen is unavailable
      }
    }

    const contextOptions: any = {
      headless: isHeadless,
      colorScheme: 'light',
      ...(isHeadless
        ? { viewport: fingerprint.viewport, deviceScaleFactor: fingerprint.deviceScaleFactor }
        : { viewport: null }),
      locale: 'vi-VN',
      timezoneId: fingerprint.timezoneId,
      userAgent: fingerprint.userAgent,
      executablePath: (() => {
        if (process.platform === 'win32') {
          const paths = [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          ]
          for (const p of paths) if (fs.existsSync(p)) return p
        } else if (process.platform === 'darwin') {
          const paths = [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
          for (const p of paths) if (fs.existsSync(p)) return p
        }
        return undefined
      })(),
      args: launchArgs,
    }

    if (effectiveProxy) {
      contextOptions.proxy = effectiveProxy
    }

    console.log(
      `[OmniProfile] Mở profile "${account?.username || accountId}" | OS=${fingerprint.osName} | GPU=${fingerprint.webglVendor} | VP=${fingerprint.viewport.width}x${fingerprint.viewport.height} | Proxy=${effectiveProxy ? (accountProxy?.display || effectiveProxy.server) : 'Direct'}`,
    )

    try {
      let context: BrowserContext
      try {
        context = await chromium.launchPersistentContext(profilePath, contextOptions)
      } catch (firstErr) {
        if (!isRecoverableBrowserLaunchError(firstErr)) {
          throw firstErr
        }
        console.warn(
          `[OmniProfile] ⚠️ Chrome đóng đột ngột khi mở "${account?.username || accountId}" -> dọn tiến trình & lockfile kẹt rồi tự mở lại...`,
        )
        await this.cleanupOrphanBrowserForProfile(profilePath)
        this.clearProfileLockFiles(profilePath)
        await new Promise((resolve) => setTimeout(resolve, 2500))
        const retryOptions = {
          ...contextOptions,
          args: contextOptions.args.includes('--disable-gpu')
            ? contextOptions.args
            : [...contextOptions.args, '--disable-gpu'],
        }
        context = await chromium.launchPersistentContext(profilePath, retryOptions)
      }

      context.on('close', () => {
        this.lastProfileClosedAt.set(accountId, Date.now())
        this.activeProfileIds.delete(accountId)
        this.windowSlotByAccount.delete(accountId)
      })

      // Inject lớp Anti-Detect (Canvas, WebGL, Audio, ClientHints, Screen) đồng bộ theo Profile ID
      await context.addInitScript(buildAntiDetectInitScript(fingerprint))

      // Lấy trang đầu tiên có sẵn trong context và đóng tất cả tab thừa từ phiên trước
      const pages = context.pages()
      const page = pages.length > 0 ? pages[0] : await context.newPage()
      if (pages.length > 1) {
        for (let i = 1; i < pages.length; i++) {
          await pages[i].close().catch(() => { })
        }
      }
      await page.bringToFront().catch(() => { })

      return { context, page }
    } catch (err) {
      this.lastProfileClosedAt.set(accountId, Date.now())
      this.activeProfileIds.delete(accountId)
      this.windowSlotByAccount.delete(accountId)
      throw err
    }
  }

  /** Loads the stored login cookies into the browser profile when it has no active session yet. */
  private async injectSessionCookies(context: BrowserContext, account: { cookieData?: string }, fallbackDomain: string): Promise<void> {
    const existingCookies = await context.cookies().catch(() => [])
    const isFb = fallbackDomain.includes('facebook.com')
    const hasSession = isFb
      ? existingCookies.some(c => c.name === 'c_user') && existingCookies.some(c => c.name === 'xs')
      : existingCookies.some(c => c.name === 'c_user' || c.name === 'sessionid' || c.name === 'ds_user_id')
    if (hasSession || !account.cookieData) return

    let rawCookies: any[] = []
    try {
      rawCookies = JSON.parse(account.cookieData)
    } catch {
      const mobileUiCookies = new Set(['wd', 'm_pixel_ratio', 'vpd', 'wl_cbv'])
      rawCookies = account.cookieData
        .split(';')
        .map((pair: string) => {
          const trimmed = pair.trim()
          if (!trimmed || !trimmed.includes('=')) return null
          const [name, ...rest] = trimmed.split('=')
          const cleanName = name.trim()
          const cleanVal = rest.join('=').trim()
          if (!cleanName || !cleanVal || (isFb && mobileUiCookies.has(cleanName))) return null
          return { name: cleanName, value: cleanVal, domain: fallbackDomain, path: '/' }
        })
        .filter(Boolean) as any[]
    }

    if (!Array.isArray(rawCookies) || rawCookies.length === 0) return

    const defaultExpires = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60
    const sanitizedCookies: any[] = []
    for (const c of rawCookies) {
      if (!c || !c.name || typeof c.name !== 'string') continue
      const cookieObj: any = {
        name: c.name.trim(),
        value: String(c.value ?? ''),
        path: c.path || '/',
        domain: c.domain || fallbackDomain,
        secure: typeof c.secure === 'boolean' ? c.secure : true,
        httpOnly: typeof c.httpOnly === 'boolean' ? c.httpOnly : false,
      }
      if (c.sameSite) {
        const s = String(c.sameSite).toLowerCase()
        if (s === 'strict') cookieObj.sameSite = 'Strict'
        else if (s === 'lax') cookieObj.sameSite = 'Lax'
        else if (s === 'none') cookieObj.sameSite = 'None'
      } else if (isFb && cookieObj.secure) {
        cookieObj.sameSite = 'None'
      }
      if (c.expirationDate && typeof c.expirationDate === 'number') {
        cookieObj.expires = Math.floor(c.expirationDate)
      } else if (c.expires && typeof c.expires === 'number') {
        cookieObj.expires = Math.floor(c.expires)
      } else {
        cookieObj.expires = defaultExpires
      }
      sanitizedCookies.push(cookieObj)
    }

    try {
      await context.addCookies(sanitizedCookies)
      console.log(`[Worker] Đã inject thành công ${sanitizedCookies.length} cookies cho ${fallbackDomain}`)
    } catch (err: any) {
      console.warn('[Worker] Thử inject từng cookie do lỗi batch:', err.message)
      for (const sc of sanitizedCookies) {
        try {
          await context.addCookies([sc])
        } catch { }
      }
    }
  }

  private async executeWithPlaywright(
    task: TaskPayload,
    account: any,
    executor: IPlatformExecutor,
  ): Promise<boolean | string> {
    let proxyUrl: string | undefined
    try {
      if (this.ipv6Available && !parseProxyConfig(account.proxy)) {
        const fixedIp = this.ipv6Service.generateFixedIpv6ForAccount(account.id)
        if (fixedIp && await this.ipv6Service.bindIpToSystem(fixedIp)) {
          proxyUrl = await this.localProxyService.ensureProxyForBindIp(fixedIp)
        }
      }
    } catch (e: any) {
      console.warn('[Worker] Không gắn được IPv6 riêng cho nick này:', e?.message || e)
    }
    const taskCampaignId = task.campaignId || task.campaign?.id
    const shouldStop = () => !this.running || (Boolean(taskCampaignId) && this.cancelledCampaignIds.has(taskCampaignId!))
    const { context, page } = await this.createBrowserContext(account.id, proxyUrl)
    this.activeTaskContext = context
    this.activeGroupContexts.add(context)

    try {
      if (shouldStop()) {
        return false
      }
      const platformDomain = task.campaign.platform === 'TIKTOK'
        ? '.tiktok.com'
        : (task.campaign.platform === 'THREADS' ? '.threads.net' : '.facebook.com')

      try {
        await this.injectSessionCookies(context, account, platformDomain)
      } catch (cookieErr: any) {
        console.warn('[Worker] Lỗi nạp cookie phiên, tiếp tục điều hướng:', cookieErr.message)
      }

      // Với SHARE_GROUP và POST_GROUP, không nên vào targetUrl trước vì kịch bản sẽ tự xử lý.
      const initialUrl = (task.campaign.actionType === 'SHARE_GROUP' || task.campaign.actionType === 'POST_GROUP')
        ? 'https://www.facebook.com'
        : (task.campaign.targetUrl || (task.campaign.platform === 'THREADS' ? 'https://www.threads.net' : 'https://www.facebook.com'));

      console.log(`[Worker] Đang điều hướng đến: ${initialUrl}...`)
      try {
        await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
        console.log(`[Worker] Điều hướng thành công! URL hiện tại: ${page.url()}`)
      } catch (err: any) {
        console.warn(`[Worker] Cảnh báo điều hướng lần 1:`, err.message)
        try {
          await page.goto(initialUrl, { waitUntil: 'commit', timeout: 20000 });
          console.log(`[Worker] Điều hướng lần 2 (commit) thành công!`)
        } catch (e2: any) {
          console.error(`[Worker] Lỗi điều hướng sau 2 lần thử:`, e2.message);
          throw e2;
        }
      }
      await page.waitForTimeout(4000)

      let isLoginScreen = false
      if (task.campaign.platform === 'THREADS') {
        isLoginScreen = await page.evaluate(() => {
          const path = window.location.pathname.toLowerCase()
          return path.startsWith('/login')
        }).catch(() => false)
      } else {
        isLoginScreen = await page.evaluate(() => {
          const hasLoginInputs = !!document.querySelector('input[name="email"], input[name="pass"]')
          const isLoginUrl = window.location.href.includes('login') || window.location.href.includes('checkpoint')

          const textContent = document.body?.textContent?.toLowerCase() || ''
          const hasCheckpointModal = textContent.includes('confirm your identity') ||
            textContent.includes('certain actions have been restricted') ||
            textContent.includes('xác nhận danh tính')

          return hasLoginInputs || isLoginUrl || hasCheckpointModal
        }).catch(() => false)
      }

      if (isLoginScreen) {
        if (shouldStop()) {
          return false
        }
        console.error('❌ Session cookie hết hạn! Cập nhật status → CHECKPOINT')
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return false
      }

      try {
        const cookies = await context.cookies()
        if (cookies.length > 0) {
          this.store.updateAccountCookie(account.id, JSON.stringify(cookies))
        }
      } catch { }

      const result = await (executor as any).performAction(page, task, account, shouldStop)
      if (!shouldStop()) {
        await page.waitForTimeout(5000).catch(() => { })
      }

      return result
    } finally {
      this.activeGroupContexts.delete(context)
      if (this.activeTaskContext === context) {
        this.activeTaskContext = null
      }
      // FIX #2: Với launchPersistentContext, context IS the browser → phải dùng context.close()
      // context.browser()?.close() sẽ trả về null và browser không bao giờ đóng gây memory leak
      await context.close().catch(() => { })
    }
  }

  private reportTaskResult(taskId: string, accountId: string, success: boolean, errorMessage?: string) {
    this.socket?.emit('task_result', { taskId, accountId, success, errorMessage })
  }

  private getMachineId(): string {
    const os = require('os')
    const crypto = require('crypto')
    const raw = `${os.hostname()}-${os.platform()}-${os.arch()}`
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)
  }

  async fetchAccountJoinedGroups(accountId: string): Promise<{ success: boolean; groups: string[]; error?: string }> {
    const account = this.store.findAccountById(accountId)
    if (!account) return { success: false, groups: [], error: 'Không tìm thấy tài khoản' }
    if ((account.platform || 'FACEBOOK').toUpperCase() !== 'FACEBOOK') {
      return { success: false, groups: [], error: 'Chỉ hỗ trợ lấy danh sách nhóm cho tài khoản Facebook' }
    }
    if (this.activeProfileIds.has(accountId)) {
      return { success: false, groups: [], error: 'Tài khoản này đang chạy tác vụ khác, vui lòng đợi xong rồi thử lại!' }
    }

    const session = await this.createManagedSession(accountId)
    if (!session) return { success: false, groups: [], error: 'Không khởi tạo được trình duyệt cho tài khoản này' }

    const { context, page } = session
    try {
      await page.goto('https://www.facebook.com/groups/joins/?nav_source=tab', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await new Promise((r) => setTimeout(r, 4000))

      const isLoginOrCheckpoint = await page
        .evaluate(() => !!document.querySelector('input[name="email"], input[name="pass"]') || /login|checkpoint/i.test(location.href))
        .catch(() => false)
      if (isLoginOrCheckpoint) {
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return { success: false, groups: [], error: `Tài khoản ${account.username} bị hết phiên / Checkpoint` }
      }

      const reservedSegments = new Set(['joins', 'discover', 'feed', 'create', 'notifications', 'requests', 'search', 'category', 'you'])
      const joinedGroups = new Set<string>()
      let noNewCount = 0

      for (let s = 0; s < 40 && noNewCount < 3; s++) {
        if (page.isClosed()) break
        const hrefs = await page
          .evaluate(() => Array.from(document.querySelectorAll('a[href*="/groups/"]')).map((a) => (a as HTMLAnchorElement).href))
          .catch(() => [] as string[])
        const before = joinedGroups.size
        for (const href of hrefs) {
          const match = href.match(/^https:\/\/(?:www|web|m)\.facebook\.com\/groups\/([^/?#]+)/i)
          if (!match || reservedSegments.has(match[1].toLowerCase())) continue
          joinedGroups.add(`https://www.facebook.com/groups/${match[1]}`)
        }
        noNewCount = joinedGroups.size === before ? noNewCount + 1 : 0
        await page.mouse.wheel(0, 1500).catch(() => { })
        await new Promise((r) => setTimeout(r, 1500 + Math.random() * 900))
      }

      return { success: true, groups: Array.from(joinedGroups) }
    } catch (err: any) {
      return { success: false, groups: [], error: err?.message || 'Lỗi khi quét danh sách nhóm đã tham gia' }
    } finally {
      await context.close().catch(() => { })
    }
  }

  async cleanProfilesCache(): Promise<{ success: boolean; cleanedProfiles: number; freedMB: number }> {
    const { app } = require('electron')
    const fs = require('fs')
    const path = require('path')

    const profilesRoot = path.join(app.getPath('userData'), 'profiles')
    if (!fs.existsSync(profilesRoot)) {
      this.store.updateSettings({ lastCacheCleanAt: Date.now() })
      return { success: true, cleanedProfiles: 0, freedMB: 0 }
    }

    const cacheRelativeDirs = [
      path.join('Default', 'Cache'),
      path.join('Default', 'Code Cache'),
      path.join('Default', 'GPUCache'),
      path.join('Default', 'Media Cache'),
      path.join('Default', 'Service Worker', 'CacheStorage'),
      path.join('Default', 'Service Worker', 'ScriptCache'),
      'GrShaderCache',
      'ShaderCache',
    ]
    const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket']

    const getDirSizeBytes = (dirPath: string): number => {
      let total = 0
      try {
        for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
          const full = path.join(dirPath, entry.name)
          if (entry.isDirectory()) total += getDirSizeBytes(full)
          else if (entry.isFile()) total += fs.statSync(full).size
        }
      } catch {
        // Ignore unreadable transient files
      }
      return total
    }

    let cleanedProfiles = 0
    let freedBytes = 0

    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (this.activeProfileIds.has(entry.name)) continue
      const profileDir = path.join(profilesRoot, entry.name)
      let touched = false

      for (const rel of cacheRelativeDirs) {
        const target = path.join(profileDir, rel)
        if (!fs.existsSync(target)) continue
        try {
          freedBytes += getDirSizeBytes(target)
          fs.rmSync(target, { recursive: true, force: true })
          touched = true
        } catch {
          // Skip locked files
        }
      }

      for (const lf of lockFiles) {
        const lfPath = path.join(profileDir, lf)
        if (fs.existsSync(lfPath)) {
          try {
            fs.unlinkSync(lfPath)
            touched = true
          } catch { }
        }
      }

      if (touched) cleanedProfiles++
    }

    this.store.updateSettings({ lastCacheCleanAt: Date.now() })
    const freedMB = Math.round((freedBytes / (1024 * 1024)) * 10) / 10
    console.log(`[CacheClean] 🧹 Đã dọn rác ${cleanedProfiles} profile, giải phóng ${freedMB} MB (giữ nguyên toàn bộ cookie & đăng nhập).`)
    return { success: true, cleanedProfiles, freedMB }
  }

  async cleanupOnShutdown(): Promise<void> {
    this.stop()
    this.localProxyService.stop()
    await this.ipv6Service.cleanupAllBoundIps().catch(() => { })
  }
}