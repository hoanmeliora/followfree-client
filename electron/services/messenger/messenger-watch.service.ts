import type { BrowserContext, Page } from 'playwright'
import type { StoreService } from '../store.service'
import type { TelegramBridgeService } from '../telegram-bridge.service'
import { humanClick, normalizeThreadKey, randomInt, sleep } from './human-browser.utils'
import {
  checkLoginScreen,
  detectOwnFacebookName,
  isOutgoingPreviewText,
  readActiveChatPanel,
  recoverMessengerHistory,
  scanUnreadSidebarThreads,
  switchToUnreadTab,
  typeAndSendReplyOnPage,
} from './messenger-dom.helpers'

type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>
type PushEvent = (channel: string, data: unknown) => void

interface WatchEntry {
  context: BrowserContext
  page: Page
  timer: NodeJS.Timeout | null
  busy: boolean
  lastPreviews: Map<string, string>
}

interface QueuedReplyTask {
  threadKey: string
  replyText: string
  resolve: (res: { success: boolean; error?: string }) => void
}

export class MessengerWatchService {
  private readonly watchSessions = new Map<string, WatchEntry>()
  private readonly replyQueues = new Map<string, QueuedReplyTask[]>()
  private readonly activeReplyWorkers = new Set<string>()
  private telegramBridge: TelegramBridgeService | null = null
  private stopping = false

  constructor(
    private readonly store: StoreService,
    private readonly createManagedSession: CreateManagedSession,
    private readonly isProfileBusy: (accountId: string) => boolean,
    private readonly pushEvent: PushEvent,
    private readonly log: (message: string) => void,
  ) {}

  setTelegramBridge(bridge: TelegramBridgeService): void {
    this.telegramBridge = bridge
  }

  isWatching(accountId: string): boolean {
    return this.watchSessions.has(accountId)
  }

  getWatchedAccountIds(): string[] {
    return Array.from(this.watchSessions.keys())
  }

  shutdown(): void {
    this.stopping = true
    this.stopAllWatchAccounts()
    for (const [, tasks] of this.replyQueues.entries()) {
      for (const task of tasks) {
        task.resolve({ success: false, error: 'Ứng dụng đang đóng lại.' })
      }
    }
    this.replyQueues.clear()
  }

  async startWatchAccount(
    accountId: string,
  ): Promise<{ success: boolean; error?: string; accountName?: string; alreadyWatching?: boolean }> {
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
      await sleep(randomInt(2800, 4200))
      await recoverMessengerHistory(page, account.messengerPin)

      if (await checkLoginScreen(page)) {
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        await context.close().catch(() => {})
        return { success: false, error: `Nick ${label} hết phiên đăng nhập (CHECKPOINT).` }
      }

      const detectedName = await detectOwnFacebookName(page, account, this.store, false)
      const finalLabel = detectedName || account.displayName || account.username

      const watchEntry: WatchEntry = {
        context,
        page,
        timer: null,
        busy: false,
        lastPreviews: new Map<string, string>(),
      }
      this.watchSessions.set(accountId, watchEntry)
      context.on('close', () => {
        const entry = this.watchSessions.get(accountId)
        if (entry?.timer) clearTimeout(entry.timer)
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

  async stopWatchAccount(
    accountId: string,
    skipCookieSave = false,
  ): Promise<{ success: boolean; accountName?: string }> {
    const entry = this.watchSessions.get(accountId)
    const account = this.store.findAccountById(accountId)
    const label = account?.displayName || account?.username || accountId
    if (!entry) return { success: true, accountName: label }
    if (entry.timer) clearTimeout(entry.timer)
    this.watchSessions.delete(accountId)
    if (!skipCookieSave && !entry.page.isClosed()) {
      const latestCookies = await Promise.race([
        entry.context.cookies().catch(() => []),
        sleep(1500).then(() => []),
      ])
      if (latestCookies.length > 0) {
        this.store.updateAccountCookie(accountId, JSON.stringify(latestCookies))
      }
    }
    await Promise.race([entry.context.close().catch(() => {}), sleep(3000)])
    this.log(`⏹️ [${label}] Đã đóng chế độ trực Messenger.`)
    return { success: true, accountName: label }
  }

  private stopAllWatchAccounts(): void {
    for (const id of Array.from(this.watchSessions.keys())) {
      void this.stopWatchAccount(id)
    }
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
        await sleep(randomInt(2000, 3200))
      }

      if (await checkLoginScreen(page)) {
        const label = account.displayName || account.username
        this.log(`🚨 [${label}] Hết phiên đăng nhập giữa lúc đang trực /watch -> đánh dấu CHECKPOINT & đóng trực!`)
        this.store.updateAccountStatus(account.id, 'CHECKPOINT')
        await this.stopWatchAccount(accountId, true)
        return
      }

      const inUnreadTab = await switchToUnreadTab(page, true)
      const unreadList = await scanUnreadSidebarThreads(page, inUnreadTab, false)
      const accountLabel = account.displayName || account.username

      // Nếu đang đứng sẵn trong 1 đoạn chat mở ở cột phải, kiểm tra luôn tin nhắn mới tại chỗ
      const currentTidMatch = page.url().match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
      if (currentTidMatch?.[1]) {
        const activePanel = await readActiveChatPanel(page, '', false)
        const textMsgs = activePanel.messages.filter((m) => m.text.length > 0).map(({ sender, text }) => ({ sender, text }))
        if (textMsgs.length > 0) {
          const activeThreadUrl = page.url().split('?')[0]
          const activeThreadKey = normalizeThreadKey(activeThreadUrl)
          const latestMsg = textMsgs[textMsgs.length - 1]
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
              messages: textMsgs.slice(-25),
            })
            await this.telegramBridge?.syncThreadMessages({
              threadKey: activeThreadKey,
              threadUrl: activeThreadUrl,
              candidateProfileUrl: activePanel.profileUrl,
              presenceStatus: activePanel.presenceStatus,
              accountId: account.id,
              accountLabel,
              candidateName: activePanel.candidateName,
              messages: textMsgs.slice(-15),
            })
          }
        }
      }

      const changed = unreadList.filter((t) => {
        const key = normalizeThreadKey(t.href)
        const sig = `${t.label}|${t.preview}`
        return entry.lastPreviews.get(key) !== sig
      })
      if (changed.length === 0) return

      for (const thread of changed.slice(0, 3)) {
        if (!this.watchSessions.has(accountId) || page.isClosed()) break
        const threadKey = normalizeThreadKey(thread.href)
        entry.lastPreviews.set(threadKey, `${thread.label}|${thread.preview}`)
        if (entry.lastPreviews.size > 500) {
          const oldestKey = entry.lastPreviews.keys().next().value
          if (oldestKey) entry.lastPreviews.delete(oldestKey)
        }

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
        await recoverMessengerHistory(page, account.messengerPin)

        const convo = await readActiveChatPanel(page, thread.label, false)
        const textMsgs = convo.messages.filter((m) => m.text.length > 0).map(({ sender, text }) => ({ sender, text }))
        if (textMsgs.length > 0) {
          const latestMsg = textMsgs[textMsgs.length - 1]
          if (latestMsg?.sender !== 'them') continue
        } else if (isOutgoingPreviewText(thread.preview)) {
          continue
        }
        const finalMsgs = textMsgs.length > 0 ? textMsgs : [{ sender: 'them' as const, text: thread.preview }]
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

  async sendDirectReply(threadKey: string, replyText: string): Promise<{ success: boolean; error?: string }> {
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
            task.resolve({
              success: false,
              error: `Nick ${accountLabel} đang bận tác vụ khác, vui lòng thử lại sau 10–20 giây!`,
            })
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
          const sendRes = await typeAndSendReplyOnPage(page, account, item, task.replyText, {
            store: this.store,
            pushEvent: this.pushEvent,
            log: this.log,
          })
          task.resolve(sendRes)
          lastActivityAt = Date.now()
          if (sendRes.success) {
            lastActiveItem = { threadKey: item.threadKey, threadUrl: item.threadUrl, candidateName: item.candidateName }
          }
          continue
        }

        if (!ownsContext) break

        const elapsed = Date.now() - lastActivityAt
        if (elapsed >= HOLD_AFTER_REPLY_MS) break

        await sleep(2500)
        if ((this.replyQueues.get(accountId) || []).length > 0) continue

        // Mỗi ~7.5 giây kiểm tra xem khách ở khung chat đang mở có vừa nhắn lại không
        if (lastActiveItem && Math.floor(elapsed / 2500) % 3 === 0) {
          const panel = await readActiveChatPanel(page, lastActiveItem.candidateName, false)
          const textMsgs = panel.messages.filter((m) => m.text.length > 0).map(({ sender, text }) => ({ sender, text }))
          const latestMsg = textMsgs[textMsgs.length - 1]
          if (latestMsg && latestMsg.sender === 'them') {
            const incomingSig = `${textMsgs.length}|${latestMsg.text}`
            if (incomingSig !== lastIncomingSig) {
              lastIncomingSig = incomingSig
              lastActivityAt = Date.now()
              this.store.upsertAiInboxItem({
                threadKey: lastActiveItem.threadKey,
                threadUrl: lastActiveItem.threadUrl,
                accountId: account.id,
                accountUsername: accountLabel,
                candidateName: panel.candidateName || lastActiveItem.candidateName,
                lastMessage: latestMsg.text,
                status: 'unread',
                updatedAt: Date.now(),
                messages: textMsgs.slice(-25),
              })
              await this.telegramBridge?.syncThreadMessages({
                threadKey: lastActiveItem.threadKey,
                threadUrl: lastActiveItem.threadUrl,
                candidateProfileUrl: panel.profileUrl,
                presenceStatus: panel.presenceStatus,
                accountId: account.id,
                accountLabel,
                candidateName: panel.candidateName || lastActiveItem.candidateName,
                messages: textMsgs.slice(-15),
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
}
