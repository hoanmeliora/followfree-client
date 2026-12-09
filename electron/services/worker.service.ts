import { io, Socket } from 'socket.io-client'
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
  private ipv6BindBlocked = false
  private localTimers: Record<string, NodeJS.Timeout> = {}
  private cancelledCampaignIds: Set<string> = new Set()
  private activeTaskContext: BrowserContext | null = null
  private activeProfileIds: Set<string> = new Set()
  private activePlatformFilter: string | null = null

  private readonly ipv6Service = new Ipv6Service()
  private readonly localProxyService = new LocalProxyService()
  private readonly automationService = new AutomationService()
  private readonly selfHealingService = new SelfHealingService(this.automationService)
  private readonly previewService = new TargetPreviewService()

  private readonly executorRegistry: Map<string, IPlatformExecutor> = new Map<string, IPlatformExecutor>([
    ['FACEBOOK', new FacebookExecutor(this.automationService, this.selfHealingService, this.store)],
    ['TIKTOK',   new TikTokExecutor(this.automationService, this.selfHealingService)],
    ['THREADS',  new ThreadsExecutor(this.automationService, this.selfHealingService, this.store)],
  ])

  private readonly nurturingService: NurturingService
  readonly scanner: ScannerService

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
      // Chỉ chặn Scanner toàn cục khi Nurturing đang chạy; khi Worker đăng bài thì Scanner vẫn được chạy song song bằng nick khác đang rảnh!
      () => this.nurturingService.isRunning(),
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
        message: 'Mạng Wifi hiện tại chưa bật IPv6. Tính năng cày tự động sẽ không chạy để bảo vệ tài khoản.\n\nVui lòng kết nối Wifi khác hoặc phát 4G từ điện thoại rồi bật lại Worker.',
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
      void this.activeTaskContext.close().catch(() => {})
    }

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
      ;(this.store as any).store.set('groupBlacklist', merged)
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
        this.scanner.stop().catch(() => {})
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
      void this.activeTaskContext.close().catch(() => {})
    }

    this.pushEvent('worker:status', this.getStatus())
  }

  private async processNextTask() {
    if (!this.running || this.currentTask) return
    if (this.taskQueue.length === 0) {
      // Hàng đợi rỗng, không tự ý chiếm quyền trình duyệt
      return
    }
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
        // Ưu tiên nick đăng ít bài nhất trong ngày, không trùng nick vừa chạy lượt trước (nếu có nick khác), và nghỉ lâu nhất
        const sorted = [...idleMatchingAccounts].sort((a, b) => {
          if (lastAccountId && idleMatchingAccounts.length > 1) {
            const isLastA = a.id === lastAccountId ? 1 : 0
            const isLastB = b.id === lastAccountId ? 1 : 0
            if (isLastA !== isLastB) return isLastA - isLastB
          }
          const statA = this.store.getAccountDailyStats(a.id)
          const statB = this.store.getAccountDailyStats(b.id)
          if (statA.postsToday !== statB.postsToday) return statA.postsToday - statB.postsToday
          return (statA.lastActiveAt || 0) - (statB.lastActiveAt || 0)
        })
        account = sorted[0]
        const accStats = this.store.getAccountDailyStats(account.id)
        console.log(`[Worker] 🔄 Xoay vòng chọn nick "${account.username}" (đã đăng ${accStats.postsToday}/${dailyLimit} bài hôm nay)`)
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

  private finishTask() {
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
      // Khi bàn giao nhóm còn lại sang nick khác: nghỉ ngẫu nhiên 3-6 phút để đỡ giống bot và giảm tải mỗi lượt
      const cooldownMs = isHandoff
        ? (Math.floor(Math.random() * 180_000) + 180_000)
        : TASK_COOLDOWN_MS
      if (isHandoff) {
        console.log(`[Worker] ⏳ Chờ ${Math.round(cooldownMs / 60_000)} phút rồi xoay sang nick tiếp theo đăng phần nhóm còn lại...`)
      }
      this.taskCooldownTimer = setTimeout(() => this.processNextTask(), cooldownMs)
    }
  }

  isProfileBusy(accountId: string): boolean {
    return this.activeProfileIds.has(accountId)
  }

  /**
   * Creates an isolated Playwright session for a specific Facebook account using its
   * OmniLogin fingerprint, proxy, and cookies. Returns null if the profile is currently busy.
   */
  async createManagedSession(accountId: string): Promise<{ context: BrowserContext; page: Page } | null> {
    if (this.activeProfileIds.has(accountId)) return null
    const account = this.store.findAccountById(accountId)
    if (!account) return null

    let fallbackProxyUrl: string | undefined
    if (!parseProxyConfig(account.proxy) && !this.ipv6BindBlocked) {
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
          this.localProxyService.start(8888)
          this.localProxyService.setBindIp(fixedIp)
          fallbackProxyUrl = 'http://127.0.0.1:8888'
        } else {
          this.ipv6BindBlocked = true
          this.localProxyService.setBindIp(null)
        }
      }
    }

    const created = await this.createBrowserContext(accountId, fallbackProxyUrl)
    await this.injectSessionCookies(created.context, account, '.facebook.com').catch(() => {})
    return created
  }

  /**
   * Opens an isolated Playwright browser profile using the exact same fingerprint,
   * proxy, and persistent profile directory as automated tasks (OmniLogin behavior).
   */
  async openAccountBrowser(accountId: string): Promise<{ success: boolean; error?: string }> {
    const account = this.store.findAccountById(accountId)
    if (!account) return { success: false, error: 'Không tìm thấy tài khoản' }
    if (this.activeProfileIds.has(accountId)) {
      return {
        success: false,
        error: 'Profile của nick này đang chạy tác vụ tự động. Vui lòng đợi xong hoặc dừng trước khi mở thủ công.',
      }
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
    if (!parseProxyConfig(account.proxy) && !this.ipv6BindBlocked) {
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
          this.localProxyService.start(8888)
          this.localProxyService.setBindIp(fixedIp)
          fallbackProxyUrl = 'http://127.0.0.1:8888'
        } else {
          this.ipv6BindBlocked = true
          this.localProxyService.setBindIp(null)
        }
      }
    }

    const { context, page } = await this.createBrowserContext(accountId, fallbackProxyUrl, { forceHeadless: false })
    await this.injectSessionCookies(context, account, target.cookieDomain).catch(() => {})

    let latestCookies: any[] = []
    let syncTimer: NodeJS.Timeout | null = null

    const captureCookies = async () => {
      try {
        const cookies = await context.cookies()
        if (cookies && cookies.length > 0) {
          latestCookies = cookies
        }
      } catch {}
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
        const newCookieStr = JSON.stringify(latestCookies)
        this.store.updateAccountCookie(accountId, newCookieStr)
        const hasLoginCookie = latestCookies.some(
          c => c.name === 'c_user' || c.name === 'sessionid' || c.name === 'ds_user_id',
        )
        if (hasLoginCookie) {
          this.store.updateAccountStatus(accountId, 'ACTIVE')
        }
        this.reportCapacityUpdate()
        console.log(`[OmniProfile] Đã lưu ${latestCookies.length} cookies cho ${account.username} sau khi đóng trình duyệt.`)
      }
    })

    void page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {})
    void captureCookies()
    return { success: true }
  }

  private async createBrowserContext(
    accountId: string,
    proxyUrl?: string,
    options?: { forceHeadless?: boolean },
  ): Promise<{ context: BrowserContext; page: Page }> {
    const { app } = require('electron')
    const path = require('path')
    const fs = require('fs')

    const profilePath = path.join(app.getPath('userData'), 'profiles', accountId)

    // Đảm bảo thư mục profile tồn tại và xoá lock file sót lại nếu crash
    if (!fs.existsSync(profilePath)) {
      fs.mkdirSync(profilePath, { recursive: true })
    } else {
      const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket']
      for (const lf of lockFiles) {
        const lfPath = path.join(profilePath, lf)
        if (fs.existsSync(lfPath)) {
          try { fs.unlinkSync(lfPath) } catch {}
        }
      }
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
      '--disable-web-security',
      '--disable-blink-features=AutomationControlled',
      '--disk-cache-size=20000000',
      '--js-flags=--max-old-space-size=2048',
      '--disable-features=PreloadMediaEngagementData,MediaEngagementBypassAutoplayPolicies',
      '--autoplay-policy=user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
    ]

    if (effectiveProxy) {
      // Chặn rò rỉ IP thật qua WebRTC khi chạy qua Proxy
      launchArgs.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
    }

    const contextOptions: any = {
      headless: isHeadless,
      colorScheme: 'light',
      viewport: fingerprint.viewport,
      deviceScaleFactor: fingerprint.deviceScaleFactor,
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

    this.activeProfileIds.add(accountId)
    try {
      const context = await chromium.launchPersistentContext(profilePath, contextOptions)
      context.on('close', () => {
        this.activeProfileIds.delete(accountId)
      })

      // Inject lớp Anti-Detect (Canvas, WebGL, Audio, ClientHints, Screen) đồng bộ theo Profile ID
      await context.addInitScript(buildAntiDetectInitScript(fingerprint))

      // Lấy trang đầu tiên có sẵn trong context và đóng tất cả tab thừa từ phiên trước
      const pages = context.pages()
      const page = pages.length > 0 ? pages[0] : await context.newPage()
      if (pages.length > 1) {
        for (let i = 1; i < pages.length; i++) {
          await pages[i].close().catch(() => {})
        }
      }
      await page.bringToFront().catch(() => {})

      return { context, page }
    } catch (err) {
      this.activeProfileIds.delete(accountId)
      throw err
    }
  }

  /** Loads the stored login cookies into the browser profile when it has no active session yet. */
  private async injectSessionCookies(context: BrowserContext, account: { cookieData?: string }, fallbackDomain: string): Promise<void> {
    const existingCookies = await context.cookies().catch(() => [])
    const hasSession = existingCookies.some(c => c.name === 'c_user' || c.name === 'sessionid')
    if (hasSession || !account.cookieData) return

    let rawCookies: any[] = []
    try {
      rawCookies = JSON.parse(account.cookieData)
    } catch {
      rawCookies = account.cookieData.split(';').map((pair: string) => {
        const [name, ...rest] = pair.trim().split('=')
        return { name, value: rest.join('='), domain: fallbackDomain, path: '/' }
      })
    }

    if (!Array.isArray(rawCookies)) return

    const sanitizedCookies: any[] = []
    for (const c of rawCookies) {
      if (!c || !c.name || typeof c.name !== 'string') continue
      const cookieObj: any = {
        name: c.name,
        value: c.value || '',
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
      }
      if (c.expirationDate && typeof c.expirationDate === 'number') {
        cookieObj.expires = Math.floor(c.expirationDate)
      } else if (c.expires && typeof c.expires === 'number') {
        cookieObj.expires = Math.floor(c.expires)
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
        } catch {}
      }
    }
  }

  private async executeWithPlaywright(
    task: TaskPayload,
    account: any,
    executor: IPlatformExecutor,
  ): Promise<boolean | string> {
    let bound = false
    try {
      if (this.ipv6Available) {
        const fixedIp = this.ipv6Service.generateFixedIpv6ForAccount(account.id)
        if (fixedIp) {
          bound = await this.ipv6Service.bindIpToSystem(fixedIp)
          if (bound) {
            this.localProxyService.setBindIp(fixedIp)
            await new Promise(r => setTimeout(r, 3000))
          } else {
            this.localProxyService.setBindIp(null)
          }
        }
      } else {
        this.localProxyService.setBindIp(null)
      }
    } catch (e: any) {
      this.localProxyService.setBindIp(null)
    }

    const proxyUrl = bound ? 'http://127.0.0.1:8888' : undefined
    const taskCampaignId = task.campaignId || task.campaign?.id
    const shouldStop = () => !this.running || (Boolean(taskCampaignId) && this.cancelledCampaignIds.has(taskCampaignId!))
    const { context, page } = await this.createBrowserContext(account.id, proxyUrl)
    this.activeTaskContext = context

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
      } catch {}

      const result = await (executor as any).performAction(page, task, account, shouldStop)
      if (!shouldStop()) {
        await page.waitForTimeout(5000).catch(() => {})
      }

      return result
    } finally {
      if (this.activeTaskContext === context) {
        this.activeTaskContext = null
      }
      // FIX #2: Với launchPersistentContext, context IS the browser → phải dùng context.close()
      // context.browser()?.close() sẽ trả về null và browser không bao giờ đóng gây memory leak
      await context.close().catch(() => {})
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
}
