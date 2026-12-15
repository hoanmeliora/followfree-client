import { createHash } from 'crypto'
import type { StoreService } from './store.service'
import type { AiMessengerService } from './ai-messenger.service'

interface TelegramMessage {
  message_id: number
  message_thread_id?: number
  from?: { id: number; is_bot?: boolean; first_name?: string; username?: string }
  chat: { id: number; type: string; title?: string; is_forum?: boolean }
  text?: string
  reply_to_message?: { message_id: number; text?: string }
}

interface TelegramCallbackQuery {
  id: string
  from?: { id: number; is_bot?: boolean; first_name?: string }
  message?: TelegramMessage
  data?: string
}

interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
  callback_query?: TelegramCallbackQuery
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class TelegramBridgeService {
  private running = false
  private abortController: AbortController | null = null
  private pollPromise: Promise<void> | null = null
  private lastError = ''
  private botUsername = ''

  constructor(
    private store: StoreService,
    private aiMessenger: AiMessengerService,
  ) {}

  private getConfig() {
    const cfg = this.store.getAiConfig()
    return {
      enabled: Boolean(cfg.telegramEnabled),
      botToken: (cfg.telegramBotToken || '').trim(),
      defaultGroupId: (cfg.telegramDefaultGroupId || '').trim(),
    }
  }

  private async callApi<T = unknown>(
    token: string,
    method: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; result?: T; description?: string }> {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal,
    })
    return (await res.json()) as { ok: boolean; result?: T; description?: string }
  }

  getInfo() {
    const cfg = this.getConfig()
    return {
      running: this.running,
      enabled: cfg.enabled,
      hasToken: cfg.botToken.length > 10,
      hasDefaultGroup: cfg.defaultGroupId.length > 0,
      botUsername: this.botUsername,
      lastError: this.lastError,
    }
  }

  async testConnection(): Promise<{ success: boolean; botUsername?: string; error?: string }> {
    const { botToken } = this.getConfig()
    if (!botToken) return { success: false, error: 'Chưa nhập Telegram Bot Token.' }
    try {
      const res = await this.callApi<{ username?: string }>(botToken, 'getMe')
      if (!res.ok || !res.result?.username) {
        this.lastError = res.description || 'Token không hợp lệ'
        return { success: false, error: this.lastError }
      }
      this.botUsername = res.result.username
      this.lastError = ''
      return { success: true, botUsername: this.botUsername }
    } catch (err: any) {
      this.lastError = err?.message || 'Lỗi kết nối Telegram API'
      return { success: false, error: this.lastError }
    }
  }

  start(): void {
    const cfg = this.getConfig()
    if (!cfg.enabled || !cfg.botToken) {
      this.stop()
      return
    }
    if (this.running) return
    this.running = true
    this.lastError = ''
    void this.registerBotCommands(cfg.botToken)
    this.pollPromise = this.pollLoop().finally(() => {
      this.running = false
      this.pollPromise = null
    })
  }

  private async registerBotCommands(token: string): Promise<void> {
    await this.callApi(token, 'setMyCommands', {
      commands: [
        { command: 'watch', description: '👁️ Mở / Đóng trực Messenger từng nick' },
        { command: 'unwatch', description: '⏹️ Đóng nhanh nick đang trực' },
        { command: 'check', description: '🔄 Kiểm tra tin nhắn mới ngay' },
        { command: 'hoc', description: '🧠 Reply câu đã gửi + /hoc để dạy AI' },
        { command: 'id', description: '🆔 Lấy Chat ID của nhóm hiện tại' },
        { command: 'help', description: 'ℹ️ Xem hướng dẫn các lệnh' },
      ],
    }).catch(() => {})
  }

  stop(): void {
    this.running = false
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }
  }

  restart(): void {
    this.stop()
    setTimeout(() => this.start(), 300)
  }

  private isAllowedGroup(chatId: string): boolean {
    const { defaultGroupId } = this.getConfig()
    if (defaultGroupId && String(defaultGroupId) === String(chatId)) return true
    const allAccounts = [...this.store.getAccounts(), ...this.store.getAiAccounts()]
    return allAccounts.some((acc) => acc.telegramGroupId && String(acc.telegramGroupId.trim()) === String(chatId))
  }

  private async sendMessageDetailed(
    token: string,
    chatId: string,
    text: string,
    topicId?: number,
    replyToMessageId?: number,
    replyMarkup?: Record<string, unknown>,
  ): Promise<{ ok: boolean; description?: string }> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text: text.slice(0, 4000),
      disable_web_page_preview: true,
    }
    if (topicId && topicId > 0) {
      payload.message_thread_id = topicId
    }
    if (replyToMessageId) {
      payload.reply_to_message_id = replyToMessageId
    }
    if (replyMarkup) {
      payload.reply_markup = replyMarkup
    }
    const res = await this.callApi(token, 'sendMessage', payload).catch((err: any) => ({
      ok: false,
      description: err?.message || 'Network error',
    }))
    return { ok: Boolean(res.ok), description: res.description }
  }

  private async sendMessage(
    token: string,
    chatId: string,
    text: string,
    topicId?: number,
    replyToMessageId?: number,
    replyMarkup?: Record<string, unknown>,
  ): Promise<boolean> {
    const res = await this.sendMessageDetailed(token, chatId, text, topicId, replyToMessageId, replyMarkup)
    return res.ok
  }

  private async createTopicAndIntro(params: {
    token: string
    chatId: string
    topicTitle: string
    threadKey: string
    threadUrl: string
    candidateProfileUrl?: string
    presenceStatus?: string
    accountId: string
    accountLabel: string
    candidateName: string
  }) {
    const createRes = await this.callApi<{ message_thread_id: number }>(params.token, 'createForumTopic', {
      chat_id: params.chatId,
      name: params.topicTitle,
    }).catch((err: any) => ({ ok: false, result: undefined, description: err?.message }))

    const topicId = createRes.ok && createRes.result?.message_thread_id ? createRes.result.message_thread_id : 0
    if (!createRes.ok && createRes.description) {
      this.lastError = `Group ${params.chatId}: ${createRes.description}`
    }
    const binding = {
      threadKey: params.threadKey,
      chatId: params.chatId,
      topicId,
      accountId: params.accountId,
      threadUrl: params.threadUrl,
      candidateName: params.candidateName,
      updatedAt: Date.now(),
    }
    this.store.saveTelegramTopicBinding(binding)

    const statusLine = params.presenceStatus ? `\n📡 Trạng thái: ${params.presenceStatus}` : ''
    const profileLine = params.candidateProfileUrl ? `\n👤 Link Facebook: ${params.candidateProfileUrl}` : ''
    const messengerLine = `\n🔗 Messenger: ${params.threadUrl}`
    const intro =
      topicId > 0
        ? `💬 Hội thoại với ${params.candidateName} (Nick: ${params.accountLabel})${statusLine}${profileLine}${messengerLine}\nTrả lời trực tiếp vào chủ đề này để máy tính gửi sang Messenger.`
        : `💬 [${params.candidateName} · Nick: ${params.accountLabel}]${statusLine}${profileLine}${messengerLine}\n(Hãy bật Topics/Chủ đề trong Group để tách riêng từng người)`
    await this.sendMessageDetailed(params.token, params.chatId, intro, topicId)
    return binding
  }

  /**
   * Đồng bộ tin nhắn của 1 hội thoại Facebook lên đúng Group Telegram & đúng Topic của ứng viên đó.
   */
  async syncThreadMessages(params: {
    threadKey: string
    threadUrl: string
    candidateProfileUrl?: string
    presenceStatus?: string
    accountId: string
    accountLabel: string
    candidateName: string
    messages: Array<{ sender: 'them' | 'me'; text: string }>
    extraNote?: string
  }): Promise<void> {
    const { enabled, botToken, defaultGroupId } = this.getConfig()
    if (!enabled || !botToken) return

    const account = this.store.findAccountById(params.accountId)
    const chatId = (account?.telegramGroupId || defaultGroupId || '').trim()
    if (!chatId) return

    const usingOwnGroup = Boolean(account?.telegramGroupId && account.telegramGroupId.trim() === chatId)
    const rawTopicTitle = usingOwnGroup
      ? params.candidateName || 'Ứng viên'
      : `${params.candidateName || 'Ứng viên'} · ${params.accountLabel}`
    const topicTitle = rawTopicTitle.slice(0, 120)

    let binding = this.store.getTelegramTopicBinding(params.threadKey)
    if (!binding) {
      const tidMatch = params.threadUrl.match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
      const tid = tidMatch?.[1] || ''
      const allBindings = Object.values(this.store.getTelegramTopicBindings())
      const matched = allBindings.find(
        (b) =>
          b.chatId === chatId &&
          b.topicId > 0 &&
          ((tid && b.threadUrl.includes(`/t/${tid}`)) ||
            (params.candidateName && params.candidateName !== 'Ứng viên' && b.accountId === params.accountId && b.candidateName === params.candidateName)),
      )
      if (matched) {
        binding = { ...matched, threadKey: params.threadKey, threadUrl: params.threadUrl, updatedAt: Date.now() }
        this.store.saveTelegramTopicBinding(binding)
      }
    }
    if (!binding || binding.chatId !== chatId) {
      binding = await this.createTopicAndIntro({
        token: botToken,
        chatId,
        topicTitle,
        threadKey: params.threadKey,
        threadUrl: params.threadUrl,
        candidateProfileUrl: params.candidateProfileUrl,
        presenceStatus: params.presenceStatus,
        accountId: params.accountId,
        accountLabel: params.accountLabel,
        candidateName: params.candidateName,
      })
    } else if (
      binding.topicId > 0 &&
      params.candidateName &&
      params.candidateName !== 'Ứng viên' &&
      binding.candidateName !== params.candidateName
    ) {
      const editRes = await this.callApi(botToken, 'editForumTopic', {
        chat_id: chatId,
        message_thread_id: binding.topicId,
        name: topicTitle,
      }).catch((err: any) => ({ ok: false, description: err?.message }))
      if (!editRes.ok && /thread not found|topic.*deleted|topic_id_invalid/i.test(editRes.description || '')) {
        binding = await this.createTopicAndIntro({
          token: botToken,
          chatId,
          topicTitle,
          threadKey: params.threadKey,
          threadUrl: params.threadUrl,
          candidateProfileUrl: params.candidateProfileUrl,
          presenceStatus: params.presenceStatus,
          accountId: params.accountId,
          accountLabel: params.accountLabel,
          candidateName: params.candidateName,
        })
      } else {
        binding.candidateName = params.candidateName
        binding.updatedAt = Date.now()
        this.store.saveTelegramTopicBinding(binding)
      }
    }

    const syncedSet = new Set(this.store.getTelegramSyncedSigs())
    const newSigs: string[] = []
    const recentMsgs = params.messages.slice(-8)

    for (const msg of recentMsgs) {
      const cleanText = msg.text.trim()
      if (!cleanText) continue
      let sig = createHash('sha1')
        .update(`${params.threadKey}|${chatId}|${binding.topicId}|${msg.sender}|${cleanText}`)
        .digest('hex')
        .slice(0, 16)
      if (syncedSet.has(sig)) continue

      const buildLine = (topicIdVal: number) => {
        const prefix =
          topicIdVal > 0
            ? msg.sender === 'me'
              ? `🤖 ${params.accountLabel}:`
              : `👤 ${params.candidateName}:`
            : msg.sender === 'me'
              ? `🤖 [${params.accountLabel} → ${params.candidateName}]:`
              : `👤 [${params.candidateName} → ${params.accountLabel}]:`
        const presenceTag = msg.sender === 'them' && params.presenceStatus ? `\n(${params.presenceStatus})` : ''
        return `${prefix}\n${cleanText}${presenceTag}`
      }

      let sendRes = await this.sendMessageDetailed(botToken, chatId, buildLine(binding.topicId), binding.topicId)
      if (!sendRes.ok && binding.topicId > 0 && /thread not found|topic.*deleted|topic_id_invalid/i.test(sendRes.description || '')) {
        binding = await this.createTopicAndIntro({
          token: botToken,
          chatId,
          topicTitle,
          threadKey: params.threadKey,
          threadUrl: params.threadUrl,
          candidateProfileUrl: params.candidateProfileUrl,
          presenceStatus: params.presenceStatus,
          accountId: params.accountId,
          accountLabel: params.accountLabel,
          candidateName: params.candidateName,
        })
        sig = createHash('sha1')
          .update(`${params.threadKey}|${chatId}|${binding.topicId}|${msg.sender}|${cleanText}`)
          .digest('hex')
          .slice(0, 16)
        sendRes = await this.sendMessageDetailed(botToken, chatId, buildLine(binding.topicId), binding.topicId)
      }

      if (sendRes.ok) {
        syncedSet.add(sig)
        newSigs.push(sig)
      }
    }

    if (params.extraNote) {
      await this.sendMessage(botToken, chatId, params.extraNote, binding.topicId)
    }

    if (newSigs.length > 0) {
      this.store.addTelegramSyncedSigs(newSigs)
    }
  }

  private async pollLoop(): Promise<void> {
    console.log('[TelegramBridge] ✈️ Bắt đầu lắng nghe tin nhắn từ Telegram...')
    while (this.running) {
      const { enabled, botToken } = this.getConfig()
      if (!enabled || !botToken) break

      this.abortController = new AbortController()
      try {
        const offset = this.store.getTelegramLastUpdateId() + 1
        const res = await this.callApi<TelegramUpdate[]>(
          botToken,
          'getUpdates',
          {
            offset,
            timeout: 25,
            allowed_updates: ['message', 'callback_query'],
          },
          this.abortController.signal,
        )

        if (!res.ok) {
          this.lastError = res.description || 'Lỗi đọc tin nhắn Telegram'
          console.warn(`[TelegramBridge] ⚠️ getUpdates lỗi: ${this.lastError}`)
          await sleep(5000)
          continue
        }

        this.lastError = ''
        const updates = Array.isArray(res.result) ? res.result : []
        for (const upd of updates) {
          if (upd.update_id > this.store.getTelegramLastUpdateId()) {
            this.store.setTelegramLastUpdateId(upd.update_id)
          }
          if (upd.message) {
            void this.handleIncomingTelegramMessage(botToken, upd.message).catch((err) =>
              console.warn('[TelegramBridge] handleIncomingTelegramMessage error:', err?.message || err),
            )
          }
          if (upd.callback_query) {
            void this.handleCallbackQuery(botToken, upd.callback_query).catch((err) =>
              console.warn('[TelegramBridge] handleCallbackQuery error:', err?.message || err),
            )
          }
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') break
        this.lastError = err?.message || 'Mất kết nối Telegram, đang thử lại...'
        await sleep(5000)
      } finally {
        this.abortController = null
      }
    }
  }

  private async handleIncomingTelegramMessage(token: string, msg: TelegramMessage): Promise<void> {
    if (msg.from?.is_bot) return
    const text = (msg.text || '').trim()
    if (!text) return
    const chatId = String(msg.chat.id)
    const topicId = msg.message_thread_id || 0

    if (text === '/id' || text.startsWith('/id@')) {
      await this.sendMessage(
        token,
        chatId,
        `🆔 Chat ID của nhóm "${msg.chat.title || 'này'}" là:\n${chatId}\n\nHãy copy số trên (gồm cả dấu trừ nếu có) dán vào ô Telegram Group ID của nick chính tương ứng trong FollowFree.`,
        topicId,
        msg.message_id,
      )
      return
    }

    if (!this.isAllowedGroup(chatId)) {
      if (text === '/check' || text.startsWith('/check@')) {
        await this.sendMessage(
          token,
          chatId,
          `⚠️ Nhóm này (${chatId}) chưa được gắn vào FollowFree. Hãy copy số ${chatId} dán vào ô Group ID mặc định (hoặc ô Telegram Group ID của nick chính) rồi bấm Lưu.`,
          topicId,
          msg.message_id,
        )
      }
      return
    }

    if (text === '/check' || text.startsWith('/check@')) {
      await this.sendMessage(token, chatId, '⏳ Đang mở Messenger kiểm tra các nick chính, đợi vài giây...', topicId, msg.message_id)
      const res = await this.aiMessenger.triggerReplyCheckNow()
      await this.sendMessage(
        token,
        chatId,
        res.success ? `✅ ${res.summary || 'Đã kiểm tra xong!'}` : `⚠️ ${res.error || 'Chưa chạy được.'}`,
        topicId,
        msg.message_id,
      )
      return
    }

    if (text === '/watch' || text.startsWith('/watch@')) {
      const panel = this.buildWatchPanel()
      await this.sendMessage(token, chatId, panel.text, topicId, msg.message_id, panel.replyMarkup)
      return
    }

    if (text === '/unwatch' || text.startsWith('/unwatch@')) {
      const watchedIds = this.aiMessenger.getWatchedAccountIds()
      if (watchedIds.length === 0) {
        await this.sendMessage(token, chatId, 'ℹ️ Hiện không có nick nào đang mở trực Messenger.', topicId, msg.message_id)
        return
      }
      const names: string[] = []
      for (const wid of watchedIds) {
        const res = await this.aiMessenger.stopWatchAccount(wid)
        if (res.accountName) names.push(res.accountName)
      }
      await this.sendMessage(token, chatId, `⚪ Đã đóng trực Messenger cho: ${names.join(', ')}.`, topicId, msg.message_id)
      return
    }

    if (text === '/help' || text.startsWith('/help@')) {
      await this.sendMessage(
        token,
        chatId,
        [
          '📋 Danh sách lệnh FollowFree Bot:',
          '• /watch — Bấm nút Mở / Đóng trực Messenger liên tục cho từng nick',
          '• /unwatch — Đóng nhanh nick đang trực Messenger',
          '• /check — Kiểm tra tin nhắn chưa đọc trên các nick chính ngay lập tức',
          '• /hoc — Vuốt reply vào câu bạn vừa gửi trong Topic và gõ /hoc để dạy AI',
          '• /id — Xem Chat ID của nhóm hiện tại',
          '• Nhắn trực tiếp vào từng Topic ứng viên để trả lời sang Messenger',
        ].join('\n'),
        topicId,
        msg.message_id,
      )
      return
    }

    if (!topicId) {
      return
    }

    const binding = this.store.findTelegramTopicByChatAndId(chatId, topicId)
    if (!binding) {
      await this.sendMessage(
        token,
        chatId,
        '⚠️ Không tìm thấy hội thoại Messenger tương ứng với chủ đề này (có thể là dữ liệu trước khi kết nối Bot).',
        topicId,
        msg.message_id,
      )
      return
    }

    if (text === '/hoc' || text.startsWith('/hoc@') || text === '/learn' || text.startsWith('/learn@')) {
      const targetAnswer = (msg.reply_to_message?.text || '').trim()
      if (!targetAnswer) {
        await this.sendMessage(
          token,
          chatId,
          '💡 Hãy vuốt trả lời (Reply) vào đúng câu bạn vừa nhắn cho ứng viên rồi gõ /hoc để AI học câu đó nhé!',
          topicId,
          msg.message_id,
        )
        return
      }
      const inboxItem = this.store.getAiInboxItems().find((x) => x.threadKey === binding.threadKey)
      const recentCandidateQuestion =
        (inboxItem?.messages || [])
          .filter((m) => m.sender === 'them' && m.text.trim().length > 0 && !m.text.startsWith('['))
          .slice(-2)
          .map((m) => m.text.trim())
          .join(' | ') ||
        inboxItem?.lastMessage ||
        `Câu hỏi từ ${binding.candidateName}`

      this.store.addAiFaqItem({
        question: recentCandidateQuestion.slice(0, 500),
        answer: targetAnswer.slice(0, 1500),
        source: 'learned',
      })
      await this.sendMessage(
        token,
        chatId,
        `🧠 AI đã học vào Kho FAQ!\n• Hỏi: "${recentCandidateQuestion.slice(0, 100)}"\n• Đáp: "${targetAnswer.slice(0, 120)}"`,
        topicId,
        msg.message_id,
      )
      return
    }

    const sendRes = await this.aiMessenger.sendDirectReplyFromMobile(binding.threadKey, text)
    if (sendRes.success) {
      const sig = createHash('sha1')
        .update(`${binding.threadKey}|${chatId}|${topicId}|me|${text}`)
        .digest('hex')
        .slice(0, 16)
      this.store.addTelegramSyncedSigs([sig])

      const reactRes = await this.callApi(token, 'setMessageReaction', {
        chat_id: chatId,
        message_id: msg.message_id,
        reaction: [{ type: 'emoji', emoji: '👍' }],
      }).catch(() => ({ ok: false }))
      if (!reactRes.ok) {
        await this.sendMessage(token, chatId, '👍', topicId, msg.message_id)
      }
    } else {
      await this.sendMessage(token, chatId, `❌ Gửi thất bại: ${sendRes.error || 'Lỗi không xác định'}`, topicId, msg.message_id)
    }
  }

  private async handleCallbackQuery(token: string, query: TelegramCallbackQuery): Promise<void> {
    const data = (query.data || '').trim()
    await this.callApi(token, 'answerCallbackQuery', { callback_query_id: query.id }).catch(() => {})
    if (!query.message) return

    const chatId = String(query.message.chat.id)
    const messageId = query.message.message_id

    if (data.startsWith('learn:')) {
      const learnId = data.slice('learn:'.length)
      const item = this.store.popTelegramPendingLearn(learnId)
      if (!item) {
        await this.callApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: 'ℹ️ Mục này đã được xử lý trước đó.',
        }).catch(() => {})
        return
      }
      this.store.addAiFaqItem({
        question: item.question,
        answer: item.answer,
        source: 'learned',
      })
      await this.callApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: `✅ Đã gửi cho ${item.candidateName} & 🧠 AI đã học vào Kho FAQ!\n• Hỏi: "${item.question.slice(0, 100)}"\n• Đáp: "${item.answer.slice(0, 120)}"`,
      }).catch(() => {})
      return
    }

    if (data.startsWith('skip:')) {
      const learnId = data.slice('skip:'.length)
      const item = this.store.popTelegramPendingLearn(learnId)
      await this.callApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: `✅ Đã gửi cho ${item?.candidateName || 'ứng viên'} (AI không học câu này).`,
      }).catch(() => {})
      return
    }

    if (data.startsWith('w:') || data.startsWith('u:') || data.startsWith('watch:') || data.startsWith('unwatch:')) {
      const isStart = data.startsWith('w:') || data.startsWith('watch:')
      const accId = data.includes(':') ? data.slice(data.indexOf(':') + 1) : ''
      if (!accId) return
      if (isStart) {
        await this.callApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: '⏳ Đang mở trình duyệt trực Messenger...',
        }).catch(() => {})
        const res = await this.aiMessenger.startWatchAccount(accId)
        const panel = this.buildWatchPanel(res.success ? `🟢 Đã mở trực Messenger cho ${res.accountName}!` : `⚠️ ${res.error}`)
        await this.callApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: panel.text,
          reply_markup: panel.replyMarkup,
        }).catch(() => {})
      } else {
        const res = await this.aiMessenger.stopWatchAccount(accId)
        const panel = this.buildWatchPanel(`⚪ Đã đóng trực Messenger của ${res.accountName}.`)
        await this.callApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: panel.text,
          reply_markup: panel.replyMarkup,
        }).catch(() => {})
      }
    }
  }

  private buildWatchPanel(statusBanner?: string): { text: string; replyMarkup?: Record<string, unknown> } {
    const accounts = this.store.getAiAccounts().filter((a) => (a.platform || '').toUpperCase() === 'FACEBOOK' && a.status === 'ACTIVE')
    if (accounts.length === 0) {
      return { text: '⚠️ Chưa có nick Facebook chính nào đang ACTIVE trong mục Trợ lý AI FB.' }
    }
    const watched = new Set(this.aiMessenger.getWatchedAccountIds())
    const keyboard = accounts.map((acc) => {
      const name = acc.displayName || acc.username
      const isOn = watched.has(acc.id)
      return [
        {
          text: isOn ? `🟢 Đang trực: ${name} (Bấm để Đóng)` : `⚪ Mở trực: ${name}`,
          callback_data: `${isOn ? 'u' : 'w'}:${acc.id}`.slice(0, 64),
        },
      ]
    })
    const header = statusBanner ? `${statusBanner}\n\n` : ''
    const text = `${header}👁️ Chọn nick muốn Mở / Đóng trực Messenger liên tục (kiểm tra tin mới mỗi 10 giây, không reload):`
    return {
      text,
      replyMarkup: { inline_keyboard: keyboard },
    }
  }
}
