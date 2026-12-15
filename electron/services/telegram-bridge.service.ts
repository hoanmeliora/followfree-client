import { createHash } from 'crypto'
import type { StoreService } from './store.service'
import type { AiMessengerService } from './ai-messenger.service'

interface TelegramMessage {
  message_id: number
  message_thread_id?: number
  from?: { id: number; is_bot?: boolean; first_name?: string; username?: string }
  chat: { id: number; type: string; title?: string; is_forum?: boolean }
  text?: string
}

interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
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
    this.pollPromise = this.pollLoop().finally(() => {
      this.running = false
      this.pollPromise = null
    })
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

  private async sendMessage(
    token: string,
    chatId: string,
    text: string,
    topicId?: number,
    replyToMessageId?: number,
  ): Promise<boolean> {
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
    const res = await this.callApi(token, 'sendMessage', payload).catch(() => ({ ok: false }))
    return Boolean(res.ok)
  }

  /**
   * Đồng bộ tin nhắn của 1 hội thoại Facebook lên đúng Group Telegram & đúng Topic của ứng viên đó.
   */
  async syncThreadMessages(params: {
    threadKey: string
    threadUrl: string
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

    let binding = this.store.getTelegramTopicBinding(params.threadKey)
    if (!binding || binding.chatId !== chatId) {
      const usingOwnGroup = Boolean(account?.telegramGroupId && account.telegramGroupId.trim() === chatId)
      const rawTopicTitle = usingOwnGroup
        ? params.candidateName || 'Ứng viên'
        : `${params.candidateName || 'Ứng viên'} · ${params.accountLabel}`
      const topicTitle = rawTopicTitle.slice(0, 120)
      const createRes = await this.callApi<{ message_thread_id: number }>(botToken, 'createForumTopic', {
        chat_id: chatId,
        name: topicTitle,
      }).catch((err: any) => ({ ok: false, result: undefined, description: err?.message }))

      const topicId = createRes.ok && createRes.result?.message_thread_id ? createRes.result.message_thread_id : 0
      if (!createRes.ok && createRes.description) {
        this.lastError = `Group ${chatId}: ${createRes.description}`
      }
      binding = {
        threadKey: params.threadKey,
        chatId,
        topicId,
        accountId: params.accountId,
        threadUrl: params.threadUrl,
        candidateName: params.candidateName,
        updatedAt: Date.now(),
      }
      this.store.saveTelegramTopicBinding(binding)

      const intro =
        topicId > 0
          ? `💬 Hội thoại với ${params.candidateName} (Nick: ${params.accountLabel})\nTrả lời trực tiếp vào chủ đề này để máy tính gửi sang Messenger.`
          : `💬 [${params.candidateName} · Nick: ${params.accountLabel}] (Hãy bật Topics/Chủ đề trong Group để tách riêng từng người)`
      await this.sendMessage(botToken, chatId, intro, topicId)
    }

    const syncedSet = new Set(this.store.getTelegramSyncedSigs())
    const newSigs: string[] = []
    const recentMsgs = params.messages.slice(-8)

    for (const msg of recentMsgs) {
      const cleanText = msg.text.trim()
      if (!cleanText) continue
      const sig = createHash('sha1')
        .update(`${params.threadKey}|${chatId}|${msg.sender}|${cleanText}`)
        .digest('hex')
        .slice(0, 16)
      if (syncedSet.has(sig)) continue

      const prefix =
        binding.topicId > 0
          ? msg.sender === 'me'
            ? `🤖 ${params.accountLabel}:`
            : `👤 ${params.candidateName}:`
          : msg.sender === 'me'
            ? `🤖 [${params.accountLabel} → ${params.candidateName}]:`
            : `👤 [${params.candidateName} → ${params.accountLabel}]:`

      const ok = await this.sendMessage(botToken, chatId, `${prefix}\n${cleanText}`, binding.topicId)
      if (ok) {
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
            allowed_updates: ['message'],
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
            await this.handleIncomingTelegramMessage(botToken, upd.message)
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
      const res = await this.aiMessenger.triggerReplyCheckNow()
      await this.sendMessage(
        token,
        chatId,
        res.success ? '🔄 Đã kích hoạt kiểm tra tin nhắn mới trên các nick chính!' : `⚠️ ${res.error || 'Chưa chạy được.'}`,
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

    const sendRes = await this.aiMessenger.sendDirectReplyFromMobile(binding.threadKey, text)
    if (sendRes.success) {
      const sig = createHash('sha1')
        .update(`${binding.threadKey}|${chatId}|me|${text}`)
        .digest('hex')
        .slice(0, 16)
      this.store.addTelegramSyncedSigs([sig])
      await this.sendMessage(token, chatId, `✅ Đã gửi sang Messenger cho ${binding.candidateName}.`, topicId, msg.message_id)
    } else {
      await this.sendMessage(token, chatId, `❌ Gửi thất bại: ${sendRes.error || 'Lỗi không xác định'}`, topicId, msg.message_id)
    }
  }
}
