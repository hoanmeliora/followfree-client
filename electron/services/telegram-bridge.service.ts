import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  normalizeJobMediaKey,
  type StoreService,
  type CandidatePipelineStatus,
  type TelegramTopicBinding,
  type SystemAlert,
} from './store.service'
import type { AiMessengerService } from './ai-messenger.service'
import { extractVietnamesePhones, type AiService } from './ai.service'

const PIPELINE_LABELS: Record<CandidatePipelineStatus, { emoji: string; label: string; code: string }> = {
  new: { emoji: '🆕', label: 'Mới', code: 'n' },
  consulting: { emoji: '💬', label: 'Đang tư vấn', code: 'c' },
  interview: { emoji: '📅', label: 'Hẹn PV', code: 'i' },
  hired: { emoji: '✅', label: 'Đã đi làm', code: 'h' },
  rejected: { emoji: '❌', label: 'Từ chối', code: 'r' },
}

const CLOSED_PIPELINE_STATUSES = new Set<CandidatePipelineStatus>(['hired', 'rejected'])

function composeTopicTitle(baseTitle: string, status?: CandidatePipelineStatus): string {
  const meta = PIPELINE_LABELS[status ?? 'new']
  return `${meta.emoji} ${baseTitle}`.slice(0, 120)
}

function pipelineStatusFromCode(code: string): CandidatePipelineStatus | null {
  const found = (Object.keys(PIPELINE_LABELS) as CandidatePipelineStatus[]).find((s) => PIPELINE_LABELS[s].code === code)
  return found ?? null
}

interface TelegramPhotoSize {
  file_id: string
  width?: number
  height?: number
  file_size?: number
}

interface TelegramDocument {
  file_id: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

interface TelegramMessage {
  message_id: number
  message_thread_id?: number
  from?: { id: number; is_bot?: boolean; first_name?: string; username?: string }
  chat: { id: number; type: string; title?: string; is_forum?: boolean }
  text?: string
  caption?: string
  photo?: TelegramPhotoSize[]
  document?: TelegramDocument
  reply_to_message?: {
    message_id: number
    text?: string
    caption?: string
    photo?: TelegramPhotoSize[]
    document?: TelegramDocument
  }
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

export interface TelegramImagePayload {
  mimeType: string
  base64: string
  hash: string
}

/**
 * Formats upcoming interview schedules grouped by Today / Tomorrow / Later
 * for the `/lichpv` command and evening DM daily recap.
 */
export function formatInterviewScheduleReport(params: {
  schedules: ReadonlyArray<{
    threadKey: string
    candidateName: string
    company?: string
    interviewDateKey: string
    accountId: string
    preReminderSentAt?: number
  }>
  todayKey: string
  tomorrowKey: string
  getPhone?: (candidateName: string, threadKey: string) => string | undefined
  getAccountName?: (accountId: string) => string | undefined
  getTopicLink?: (threadKey: string) => string | undefined
  onlyTomorrow?: boolean
}): string {
  const active = params.schedules
    .filter((s) => s.interviewDateKey >= params.todayKey)
    .sort((a, b) => a.interviewDateKey.localeCompare(b.interviewDateKey))

  const formatLine = (s: (typeof active)[number], idx: number) => {
    const phone = params.getPhone?.(s.candidateName, s.threadKey)
    const accName = params.getAccountName?.(s.accountId)
    const link = params.getTopicLink?.(s.threadKey)
    const parts = [
      `${idx + 1}. ${s.candidateName}`,
      ...(phone ? [`📞 ${phone}`] : []),
      ...(s.company ? [`🏢 ${s.company}`] : []),
      ...(accName ? [`(nick: ${accName})`] : []),
      ...(s.preReminderSentAt ? ['✅ đã nhắc'] : []),
    ]
    return link ? `${parts.join(' · ')}\n   🔗 ${link}` : parts.join(' · ')
  }

  const formatVnDate = (key: string) => {
    const m = key.match(/^(\d{4})-(\d{2})-(\d{2})$/)
    return m ? `${m[3]}/${m[2]}/${m[1]}` : key
  }

  const todayList = active.filter((s) => s.interviewDateKey === params.todayKey)
  const tomorrowList = active.filter((s) => s.interviewDateKey === params.tomorrowKey)
  const laterList = active.filter((s) => s.interviewDateKey > params.tomorrowKey)

  if (params.onlyTomorrow) {
    if (tomorrowList.length === 0) {
      return `📅 Lịch phỏng vấn ngày mai (${formatVnDate(params.tomorrowKey)}): chưa có ứng viên nào chốt lịch.`
    }
    return [
      `📅 DANH SÁCH HẸN PHỎNG VẤN NGÀY MAI (${formatVnDate(params.tomorrowKey)} — ${tomorrowList.length} người):`,
      ...tomorrowList.map(formatLine),
    ].join('\n')
  }

  if (active.length === 0) {
    return '📅 Hiện chưa có ứng viên nào có lịch hẹn phỏng vấn sắp tới.\n(Khi AI hoặc bạn chốt ngày PV qua chat / lệnh /bao, app sẽ tự lưu lịch tại đây & tự nhắn nhắc chống bom hẹn!)'
  }

  const sections: string[] = [`📅 LỊCH HẸN PHỎNG VẤN (${active.length} ứng viên):`]
  if (todayList.length > 0) {
    sections.push('', `🔥 HÔM NAY (${formatVnDate(params.todayKey)} — ${todayList.length} người):`, ...todayList.map(formatLine))
  }
  if (tomorrowList.length > 0) {
    sections.push('', `📌 NGÀY MAI (${formatVnDate(params.tomorrowKey)} — ${tomorrowList.length} người):`, ...tomorrowList.map(formatLine))
  }
  if (laterList.length > 0) {
    sections.push(
      '',
      `🗓️ SẮP TỚI (${laterList.length} người):`,
      ...laterList.map((s, i) => `[${formatVnDate(s.interviewDateKey)}] ${formatLine(s, i)}`),
    )
  }
  return sections.join('\n')
}

export class TelegramBridgeService {
  private running = false
  private abortController: AbortController | null = null
  private pollPromise: Promise<void> | null = null
  private lastError = ''
  private botUsername = ''
  private readonly lastAlertAt = new Map<string, number>()
  private readonly reflectedOutcomes = new Set<string>()
  private readonly announcedPhones = new Set<string>()
  private readonly hardQuestionReminders = new Map<string, NodeJS.Timeout>()
  private readonly ownerQuestionMessages = new Map<
    string,
    { threadKey: string; candidateName: string; reason: string; createdAt: number }
  >()
  private reportTimer: NodeJS.Timeout | null = null

  constructor(
    private store: StoreService,
    private aiMessenger: AiMessengerService,
    private aiService?: AiService,
  ) {
    this.store.onSystemAlert((alert) => {
      void this.handleSystemAlert(alert).catch((err) =>
        console.warn('[TelegramBridge] handleSystemAlert error:', err?.message || err),
      )
    })
  }

  private getConfig() {
    const cfg = this.store.getAiConfig()
    return {
      enabled: Boolean(cfg.telegramEnabled),
      botToken: (cfg.telegramBotToken || '').trim(),
      defaultGroupId: (cfg.telegramDefaultGroupId || '').trim(),
      autoCheck: Boolean(cfg.telegramAutoCheck),
    }
  }

  private async sendPhotoDetailed(
    token: string,
    chatId: string,
    image: { mimeType: string; base64: string },
    caption?: string,
    topicId?: number,
  ): Promise<{ ok: boolean; messageId?: number; description?: string }> {
    try {
      const form = new FormData()
      form.append('chat_id', chatId)
      if (topicId && topicId > 0) form.append('message_thread_id', String(topicId))
      if (caption?.trim()) form.append('caption', caption.trim().slice(0, 1000))
      const buf = Buffer.from(image.base64, 'base64')
      const ext = image.mimeType.includes('png') ? 'png' : 'jpg'
      form.append('photo', new Blob([buf], { type: image.mimeType || 'image/jpeg' }), `candidate.${ext}`)
      const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: 'POST',
        body: form,
      })
      const json = (await res.json()) as { ok: boolean; result?: { message_id?: number }; description?: string }
      return { ok: Boolean(json.ok), messageId: json.result?.message_id, description: json.description }
    } catch (err: any) {
      return { ok: false, description: err?.message || 'Lỗi gửi ảnh Telegram' }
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
    this.startReportTimer()
    if (cfg.autoCheck) {
      this.aiMessenger.startNotifyOnlyCheck()
    }
    this.pollPromise = this.pollLoop().finally(() => {
      this.running = false
      this.pollPromise = null
    })
  }

  private async registerBotCommands(token: string): Promise<void> {
    if (!this.botUsername) {
      const meRes = await this.callApi<{ username?: string }>(token, 'getMe').catch(() => ({
        ok: false,
        result: undefined,
      }))
      if (meRes.ok && meRes.result?.username) {
        this.botUsername = meRes.result.username
      }
    }
    await this.callApi(token, 'setMyCommands', {
      commands: [
        { command: 'watch', description: '👁️ Mở / Đóng trực Messenger từng nick' },
        { command: 'unwatch', description: '⏹️ Đóng nhanh nick đang trực' },
        { command: 'check', description: '🔄 Kiểm tra tin nhắn mới ngay' },
        { command: 'aireply', description: '🤖 Bật / tắt AI tự động trả lời tin nhắn Messenger' },
        { command: 'nuoinick', description: '🌱 Bật / tắt & xem tiến độ tự nuôi toàn bộ nick Facebook' },
        { command: 'autocheck', description: '🔔 Bật/tắt tự báo tin mỗi ~30p (không tự rep)' },
        { command: 'tuhoc', description: '🧬 Xem / xóa chiến thuật AI đã tự rút kinh nghiệm' },
        { command: 'bao', description: '🗣️ Báo nhanh còn tuyển/giờ PV để AI tự hẹn khách' },
        { command: 'lichpv', description: '📅 Xem danh sách ứng viên hẹn phỏng vấn hôm nay & ngày mai' },
        { command: 'anh', description: '🖼️ Quản lý ảnh bảng thưởng cty để AI gửi UV (Qisda/WNC...)' },
        { command: 'chu', description: '👤 Đăng ký tài khoản Chủ nhận inbox riêng khi AI cần hỏi' },
        { command: 'stats', description: '📊 Báo cáo nhanh hôm nay' },
        { command: 'trangthai', description: '🏷️ Đổi trạng thái ứng viên (trong Topic)' },
        { command: 'hoc', description: '🧠 Reply câu đã gửi + /hoc để dạy AI' },
        { command: 'id', description: '🆔 Lấy Chat ID của nhóm hiện tại' },
        { command: 'help', description: 'ℹ️ Xem hướng dẫn các lệnh' },
      ],
    }).catch(() => { })
  }

  /** Chọn Group Telegram để đổ cảnh báo / báo cáo (ưu tiên Group riêng của nick, rồi Group mặc định). */
  private resolveBroadcastChatId(accountId?: string): string {
    const { defaultGroupId } = this.getConfig()
    if (accountId) {
      const own = this.store.findAccountById(accountId)?.telegramGroupId?.trim()
      if (own) return own
    }
    if (defaultGroupId) return defaultGroupId
    const anyAccountGroup = this.store.getAiAccounts().find((a) => a.telegramGroupId?.trim())
    return anyAccountGroup?.telegramGroupId?.trim() || ''
  }

  private async handleSystemAlert(alert: SystemAlert): Promise<void> {
    const { enabled, botToken } = this.getConfig()
    if (!enabled || !botToken) return
    const now = Date.now()
    const cooldownMs = alert.cooldownMs ?? 30 * 60_000
    if (now - (this.lastAlertAt.get(alert.key) ?? 0) < cooldownMs) return
    const chatId = this.resolveBroadcastChatId(alert.accountId)
    if (!chatId) return
    this.lastAlertAt.set(alert.key, now)
    await this.sendMessage(botToken, chatId, alert.text)
  }

  private startReportTimer(): void {
    if (this.reportTimer) clearInterval(this.reportTimer)
    this.reportTimer = setInterval(() => {
      void this.maybeSendDailyReport().catch((err) =>
        console.warn('[TelegramBridge] daily report error:', err?.message || err),
      )
    }, 5 * 60_000)
  }

  private static getVietnamNow(): {
    dayKey: string
    tomorrowKey: string
    hour: number
    minute: number
    dayStartMs: number
    displayDate: string
  } {
    const now = new Date()
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now)
    const y = parts.find((p) => p.type === 'year')?.value || '2026'
    const m = parts.find((p) => p.type === 'month')?.value || '01'
    const d = parts.find((p) => p.type === 'day')?.value || '01'
    const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24
    const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0)
    const dayKey = `${y}-${m}-${d}`
    const dayStartMs = new Date(`${dayKey}T00:00:00+07:00`).getTime()
    const tomorrowParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(dayStartMs + 36 * 60 * 60 * 1000))
    const ty = tomorrowParts.find((p) => p.type === 'year')?.value || y
    const tm = tomorrowParts.find((p) => p.type === 'month')?.value || m
    const td = tomorrowParts.find((p) => p.type === 'day')?.value || d
    return { dayKey, tomorrowKey: `${ty}-${tm}-${td}`, hour, minute, dayStartMs, displayDate: `${d}/${m}/${y}` }
  }

  private buildInterviewScheduleMessage(onlyTomorrow = false): string {
    const vn = TelegramBridgeService.getVietnamNow()
    const schedules = this.store.getAiInterviewSchedules()
    const careList = this.store.getAiCareCandidates()
    const inboxList = this.store.getAiInboxItems()
    const bindings = this.store.getTelegramTopicBindings()
    return formatInterviewScheduleReport({
      schedules,
      todayKey: vn.dayKey,
      tomorrowKey: vn.tomorrowKey,
      onlyTomorrow,
      getPhone: (candidateName, threadKey) => {
        const fromCare = careList.find(
          (c) => c.phone && c.name.trim().toLowerCase() === candidateName.trim().toLowerCase(),
        )?.phone
        if (fromCare) return fromCare
        const inbox = inboxList.find((x) => x.threadKey === threadKey)
        const textPool = (inbox?.messages || [])
          .filter((m) => m.sender === 'them')
          .map((m) => m.text)
          .join('\n')
        const extracted = extractVietnamesePhones(textPool)
        return extracted[extracted.length - 1]
      },
      getAccountName: (accountId) => {
        const acc = this.store.findAccountById(accountId)
        return acc?.displayName || acc?.username
      },
      getTopicLink: (threadKey) => {
        const b = bindings[threadKey]
        return b ? TelegramBridgeService.buildTopicDeepLink(b.chatId, b.topicId) : undefined
      },
    })
  }

  private async maybeSendDailyReport(): Promise<void> {
    const { enabled, botToken } = this.getConfig()
    if (!enabled || !botToken) return
    const cfg = this.store.getAiConfig()
    const reportHour = Math.min(23, Math.max(0, Math.floor(cfg.activeEndHour ?? 21)))
    const vn = TelegramBridgeService.getVietnamNow()
    const reachedEveningRecap = vn.hour > 20 || (vn.hour === 20 && vn.minute >= 30) || vn.hour >= reportHour
    if (!reachedEveningRecap) return
    if (this.store.getTelegramLastReportDay() === vn.dayKey) return
    const ownerChatId = (cfg.telegramOwnerChatId || '').trim()
    const chatId = ownerChatId || this.resolveBroadcastChatId()
    if (!chatId) return
    this.store.setTelegramLastReportDay(vn.dayKey)
    const recapText = `${this.buildStatsReport('🌙 Báo cáo cuối ngày')}\n\n${this.buildInterviewScheduleMessage(true)}`
    await this.sendMessage(botToken, chatId, recapText)
  }

  private buildStatsReport(title: string): string {
    const now = Date.now()
    const vn = TelegramBridgeService.getVietnamNow()
    const startMs = vn.dayStartMs

    const accounts = this.store.getAiAccounts().filter((a) => (a.platform || '').toUpperCase() === 'FACEBOOK')
    const daily = this.store.getAllAccountDailyStats()
    const outreachToday = accounts.reduce((sum, a) => sum + (daily[a.id]?.outreachToday ?? 0), 0)

    const problemLines: string[] = []
    let healthyCount = 0
    for (const acc of accounts) {
      const name = acc.displayName || acc.username
      if (acc.status !== 'ACTIVE') {
        problemLines.push(`• ${name}: ${acc.status}`)
      } else if (acc.dmLimitedUntil && acc.dmLimitedUntil > now) {
        const hoursLeft = Math.ceil((acc.dmLimitedUntil - now) / 3_600_000)
        problemLines.push(`• ${name}: nghỉ nhắn tin còn ~${hoursLeft}h (giới hạn tin nhắn chờ)`)
      } else {
        healthyCount += 1
      }
    }

    const inboxItems = this.store.getAiInboxItems()
    const repliedToday = inboxItems.filter(
      (i) => i.updatedAt >= startMs && (i.messages || []).some((m) => m.sender === 'them'),
    ).length
    const aiRepliedToday = inboxItems.filter((i) => i.status === 'ai_replied' && i.updatedAt >= startMs).length
    const replyRateText =
      outreachToday > 0 ? ` (≈ ${Math.min(100, Math.round((repliedToday / outreachToday) * 100))}%, ước tính)` : ''

    const uniqueBindings = new Map<string, TelegramTopicBinding>()
    for (const b of Object.values(this.store.getTelegramTopicBindings())) {
      uniqueBindings.set(`${b.chatId}:${b.topicId}`, b)
    }
    const pipelineCount: Record<CandidatePipelineStatus, number> = { new: 0, consulting: 0, interview: 0, hired: 0, rejected: 0 }
    const pipelineChangedToday: Record<CandidatePipelineStatus, number> = { new: 0, consulting: 0, interview: 0, hired: 0, rejected: 0 }
    for (const b of uniqueBindings.values()) {
      const status = b.pipelineStatus ?? 'new'
      pipelineCount[status] += 1
      if ((b.pipelineUpdatedAt ?? 0) >= startMs) pipelineChangedToday[status] += 1
    }

    const faqItems = this.store.getAiFaqItems()
    const learnedTotal = faqItems.filter((f) => f.source === 'learned').length
    const learnedToday = faqItems.filter((f) => f.source === 'learned' && f.createdAt >= startMs).length
    const pendingQuestions = this.store.getAiPendingQuestions().filter((q) => q.status === 'pending').length
    const watchedNames = this.aiMessenger
      .getWatchedAccountIds()
      .map((id) => this.store.findAccountById(id))
      .map((a) => a?.displayName || a?.username || '')
      .filter(Boolean)

    const lines: string[] = [
      `${title} — ${vn.displayDate}`,
      '',
      `👥 Nick chính: ${healthyCount}/${accounts.length} đang khỏe`,
      ...(problemLines.length > 0 ? ['⚠️ Cần chú ý:', ...problemLines] : []),
      '',
      `📤 Đã nhắn ứng viên mới hôm nay: ${outreachToday}`,
      `📥 Hội thoại có phản hồi hôm nay: ${repliedToday}${replyRateText}`,
      `🤖 AI đã tự trả lời hôm nay: ${aiRepliedToday}`,
      '',
      '🏷️ Phễu ứng viên (tổng):',
      `${PIPELINE_LABELS.new.emoji} Mới ${pipelineCount.new} · ${PIPELINE_LABELS.consulting.emoji} Đang tư vấn ${pipelineCount.consulting} · ${PIPELINE_LABELS.interview.emoji} Hẹn PV ${pipelineCount.interview}`,
      `${PIPELINE_LABELS.hired.emoji} Đã đi làm ${pipelineCount.hired} · ${PIPELINE_LABELS.rejected.emoji} Từ chối ${pipelineCount.rejected}`,
      `📈 Hôm nay: +${pipelineChangedToday.interview} hẹn PV, +${pipelineChangedToday.hired} đi làm, +${pipelineChangedToday.rejected} từ chối`,
      '',
      `🧠 AI đã học: ${learnedTotal} câu (hôm nay +${learnedToday}) · ❓ Chờ Chủ trả lời: ${pendingQuestions}`,
      `🤖 AI tự trả lời Messenger: ${this.aiMessenger.getStatus().replyRunning && this.aiMessenger.getStatus().autoReplyMessages ? '🟢 Đang bật' : this.aiMessenger.getStatus().replyRunning ? '👀 Chỉ trực báo tin (tắt tự rep)' : '⚪ Đang tắt'}`,
      `🌱 Tự nuôi nick (Chính & Clone): ${this.aiMessenger.getNurtureStatus().enabled ? `🟢 Đang bật (hôm nay ${this.aiMessenger.getNurtureStatus().nurturedAccountsToday}/${this.aiMessenger.getNurtureStatus().totalEligibleAccounts} nick)` : '⚪ Đang tắt'}`,
      `👁️ Đang trực Messenger: ${watchedNames.length > 0 ? watchedNames.join(', ') : 'không có'}`,
    ]
    return lines.join('\n')
  }

  private buildPipelineKeyboard(topicId: number, current: CandidatePipelineStatus): Record<string, unknown> {
    const makeButton = (status: CandidatePipelineStatus) => ({
      text: `${status === current ? '● ' : ''}${PIPELINE_LABELS[status].emoji} ${PIPELINE_LABELS[status].label}`,
      callback_data: `st:${PIPELINE_LABELS[status].code}:${topicId}`,
    })
    return {
      inline_keyboard: [
        (['new', 'consulting', 'interview'] as CandidatePipelineStatus[]).map(makeButton),
        (['hired', 'rejected'] as CandidatePipelineStatus[]).map(makeButton),
      ],
    }
  }

  /** Đổi trạng thái ứng viên: lưu lại, đổi tên Topic theo emoji, đóng Topic khi xong (đi làm / từ chối), mở lại khi quay lại xử lý. */
  private async applyPipelineStatus(
    token: string,
    binding: TelegramTopicBinding,
    status: CandidatePipelineStatus,
    closingNote?: string,
  ): Promise<TelegramTopicBinding> {
    const prevStatus = binding.pipelineStatus
    const wasClosed = prevStatus ? CLOSED_PIPELINE_STATUSES.has(prevStatus) : false
    const updated: TelegramTopicBinding = { ...binding, pipelineStatus: status, pipelineUpdatedAt: Date.now() }
    for (const b of Object.values(this.store.getTelegramTopicBindings())) {
      if (b.chatId === binding.chatId && b.topicId === binding.topicId) {
        this.store.saveTelegramTopicBinding({ ...b, pipelineStatus: status, pipelineUpdatedAt: updated.pipelineUpdatedAt })
      }
    }
    this.store.saveTelegramTopicBinding(updated)

    if (updated.topicId > 0) {
      const baseTitle = updated.baseTitle || updated.candidateName || 'Ứng viên'
      if (wasClosed && !CLOSED_PIPELINE_STATUSES.has(status)) {
        await this.callApi(token, 'reopenForumTopic', { chat_id: updated.chatId, message_thread_id: updated.topicId }).catch(() => { })
      }
      await this.callApi(token, 'editForumTopic', {
        chat_id: updated.chatId,
        message_thread_id: updated.topicId,
        name: composeTopicTitle(baseTitle, status),
      }).catch(() => { })
      if (CLOSED_PIPELINE_STATUSES.has(status)) {
        if (closingNote) {
          await this.sendMessage(token, updated.chatId, closingNote, updated.topicId)
        }
        await this.callApi(token, 'closeForumTopic', { chat_id: updated.chatId, message_thread_id: updated.topicId }).catch(() => { })
      }
    }
    if (
      prevStatus !== status &&
      (status === 'interview' || status === 'hired' || status === 'rejected')
    ) {
      void this.triggerOutcomeReflection(token, updated, status).catch((err) =>
        console.warn('[TelegramBridge] Outcome reflection error:', err?.message || err),
      )
    }
    return updated
  }

  private async triggerOutcomeReflection(
    token: string,
    binding: TelegramTopicBinding,
    outcome: 'interview' | 'hired' | 'rejected',
  ): Promise<void> {
    if (!this.aiService) return
    const dedupKey = `${binding.threadKey}|${outcome}`
    if (this.reflectedOutcomes.has(dedupKey)) return
    const config = this.store.getAiConfig()
    const provider = config.provider || 'gemini'
    const hasCreds = provider === 'custom' ? Boolean(config.customBaseUrl?.trim()) : Boolean(config.apiKey?.trim())
    if (!hasCreds) return

    const inbox = this.store.getAiInboxItems().find((x) => x.threadKey === binding.threadKey)
    const messages = (inbox?.messages || [])
      .filter((m) => m.text && m.text.trim().length > 0 && !m.text.startsWith('['))
      .map((m) => ({ sender: m.sender, text: m.text.trim() }))
    if (messages.length < 3) return

    this.reflectedOutcomes.add(dedupKey)
    if (this.reflectedOutcomes.size > 400) {
      const oldest = this.reflectedOutcomes.values().next().value
      if (oldest) this.reflectedOutcomes.delete(oldest)
    }

    const existingRules = this.store.getAiLearnedInsights().map((i) => i.rule)
    const reflection = await this.aiService.reflectAndLearnFromConversation(
      outcome,
      binding.candidateName,
      messages,
      existingRules,
      config,
    )
    if (!reflection.success || !reflection.shouldLearn || !reflection.rule || !reflection.kind) return

    const saved = this.store.addAiLearnedInsight({
      kind: reflection.kind,
      rule: reflection.rule,
      sourceCandidate: binding.candidateName,
    })
    if (!saved) return

    const chatId = this.resolveBroadcastChatId(binding.accountId) || binding.chatId
    const badge = PIPELINE_LABELS[outcome]
    await this.sendMessage(
      token,
      chatId,
      `🧬 AI vừa tự rút kinh nghiệm từ ca ${binding.candidateName} (${badge.emoji} ${badge.label}):\n"${saved.rule}"\n(Gõ /tuhoc để xem hoặc xóa bài học AI)`,
    )
  }

  clearHardQuestionReminder(threadKey: string): void {
    const timer = this.hardQuestionReminders.get(threadKey)
    if (timer) {
      clearTimeout(timer)
      this.hardQuestionReminders.delete(threadKey)
    }
  }

  private rememberOwnerQuestionMessage(
    chatId: string,
    messageId: number | undefined,
    meta: { threadKey: string; candidateName: string; reason: string },
  ): void {
    if (!chatId || !messageId) return
    const key = `${chatId}:${messageId}`
    const createdAt = Date.now()
    this.ownerQuestionMessages.set(key, {
      threadKey: meta.threadKey,
      candidateName: meta.candidateName,
      reason: meta.reason,
      createdAt,
    })
    if (this.ownerQuestionMessages.size > 300) {
      const oldestKey = this.ownerQuestionMessages.keys().next().value
      if (oldestKey) this.ownerQuestionMessages.delete(oldestKey)
    }
    this.store.saveTelegramOwnerQuestionRef({
      key,
      threadKey: meta.threadKey,
      candidateName: meta.candidateName,
      reason: meta.reason,
      createdAt,
    })
  }

  private resolveBindingByThreadKey(threadKey: string): TelegramTopicBinding | null {
    const existing = this.store.getTelegramTopicBinding(threadKey)
    if (existing) return existing
    const inbox = this.store.getAiInboxItems().find((x) => x.threadKey === threadKey)
    const pending = this.store.getAiPendingQuestions().find((q) => q.threadKey === threadKey)
    if (!inbox && !pending) return null
    return {
      threadKey,
      chatId: '',
      topicId: 0,
      accountId: inbox?.accountId || pending?.accountId || '',
      threadUrl: inbox?.threadUrl || pending?.threadUrl || '',
      candidateName: inbox?.candidateName || pending?.candidateName || 'Ứng viên',
      updatedAt: Date.now(),
    }
  }

  private static buildTopicDeepLink(chatId?: string, topicId?: number): string {
    const rawChat = (chatId || '').trim()
    if (!rawChat.startsWith('-100') || !topicId || topicId <= 0) return ''
    const internalId = rawChat.slice(4)
    if (!/^\d+$/.test(internalId)) return ''
    return `https://t.me/c/${internalId}/${topicId}`
  }

  private getOwnerMentionPrefix(): string {
    const raw = (this.store.getAiConfig().telegramOwnerUsername || '').trim().replace(/^@+/, '')
    return raw ? `@${raw} ` : ''
  }

  private async notifyOwnerHardQuestionOnTelegram(params: {
    token: string
    binding: TelegramTopicBinding
    candidateName: string
    accountLabel?: string
    reason: string
    lastQuestion?: string
    incomingImages?: TelegramImagePayload[]
    silentImageEscalation?: boolean
  }): Promise<void> {
    const { token, binding, candidateName, accountLabel, reason, lastQuestion, incomingImages, silentImageEscalation } = params
    const cleanReason = reason.trim() || 'Ngoài dữ liệu công việc & FAQ'
    const ownerChatId = (this.store.getAiConfig().telegramOwnerChatId || '').trim()
    const accountSuffix = accountLabel ? ` (nick: ${accountLabel})` : ''
    const questionLine = lastQuestion?.trim()
      ? `\n• Khách hỏi: "${lastQuestion.trim().slice(0, 180)}"`
      : ''
    const topicLink = TelegramBridgeService.buildTopicDeepLink(binding.chatId, binding.topicId)
    const topicLine = topicLink ? `\n• Mở Topic: ${topicLink}` : ''
    const imagesToForward = (incomingImages || []).slice(0, 2)

    let dmSent = false
    if (ownerChatId) {
      // Nếu ứng viên gửi ảnh -> chuyển thẳng ảnh gốc vào DM riêng của Chủ trước khi gửi tin báo
      for (let i = 0; i < imagesToForward.length; i++) {
        const photoCaption =
          i === 0
            ? `📸 Ảnh ứng viên ${candidateName}${accountSuffix} vừa gửi${imagesToForward.length > 1 ? ` (1/${imagesToForward.length})` : ''}`
            : `📸 Ảnh ${i + 1}/${imagesToForward.length} từ ${candidateName}`
        const photoRes = await this.sendPhotoDetailed(token, ownerChatId, imagesToForward[i], photoCaption)
        if (photoRes.ok && photoRes.messageId) {
          this.rememberOwnerQuestionMessage(ownerChatId, photoRes.messageId, {
            threadKey: binding.threadKey,
            candidateName,
            reason: cleanReason,
          })
        }
      }

      const dmText = silentImageEscalation
        ? `📸 Khách ${candidateName}${accountSuffix} vừa gửi ảnh nhưng AI không xem được (AI đã IM LẶNG chưa trả lời khách):${questionLine}\n• Lý do: ${cleanReason}${topicLine}\n👉 Chủ xem ảnh phía trên rồi vào Topic nhắn trực tiếp cho khách, hoặc vuốt Reply tin này để AI trả lời thay nhé!`
        : `❓ AI cần hỏi Chủ về ứng viên ${candidateName}${accountSuffix}:${questionLine}\n• AI cần xác nhận: ${cleanReason}${topicLine}\n👉 Vuốt Reply trực tiếp vào tin này để báo AI (vd: "còn tuyển, sáng mai 8h30 PV") -> AI sẽ tự trả lời & hẹn khách sang Messenger!`
      const dmRes = await this.sendMessageDetailed(token, ownerChatId, dmText)
      if (dmRes.ok) {
        dmSent = true
        this.rememberOwnerQuestionMessage(ownerChatId, dmRes.messageId, {
          threadKey: binding.threadKey,
          candidateName,
          reason: cleanReason,
        })
      }
    }
    if (!dmSent && binding.chatId) {
      const mention = this.getOwnerMentionPrefix()
      const botHint = this.botUsername ? `@${this.botUsername}` : 'bot này'
      const fallbackText = silentImageEscalation
        ? `📸 ${mention}Khách ${candidateName} vừa gửi ảnh nhưng AI không xem được (AI đã IM LẶNG chưa trả lời khách):${questionLine}\n• Lý do: ${cleanReason}\n👉 Chủ xem ảnh trong Topic này rồi nhắn trực tiếp cho khách nhé!\n⚠️ ${ownerChatId ? 'Bot không gửi được vào chat riêng của Chủ' : 'Bạn chưa mở chat riêng với bot'} — mở chat riêng với ${botHint} bấm /start để từ sau nhận riêng.`
        : `❓ ${mention}AI cần hỏi Chủ về ứng viên ${candidateName}:${questionLine}\n• AI cần xác nhận: ${cleanReason}\n👉 Vuốt Reply vào tin này (hoặc gõ /bao <nội dung>) để báo AI.\n⚠️ ${ownerChatId ? 'Bot không gửi được vào chat riêng của Chủ' : 'Bạn chưa mở chat riêng với bot'} nên bot tạm báo ở đây. Hãy mở chat riêng với ${botHint} rồi bấm /start để từ sau AI chỉ inbox riêng cho Chủ, không nhắn vào nhóm!`
      const groupRes = await this.sendMessageDetailed(token, binding.chatId, fallbackText, binding.topicId)
      this.rememberOwnerQuestionMessage(binding.chatId, groupRes.messageId, {
        threadKey: binding.threadKey,
        candidateName,
        reason: cleanReason,
      })
    }

    this.clearHardQuestionReminder(binding.threadKey)
    const reminderTimer = setTimeout(() => {
      this.hardQuestionReminders.delete(binding.threadKey)
      if (!this.running) return
      const cfg = this.getConfig()
      if (!cfg.enabled || !cfg.botToken) return
      void (async () => {
        const latestOwnerChatId = (this.store.getAiConfig().telegramOwnerChatId || '').trim()
        let remDmSent = false
        if (latestOwnerChatId) {
          const remRes = await this.sendMessageDetailed(
            cfg.botToken,
            latestOwnerChatId,
            `⏰ Nhắc lại: Ứng viên ${candidateName}${accountSuffix} vẫn đang chờ Chủ xác nhận (${cleanReason}).${topicLine}\n👉 Vuốt Reply vào tin này hoặc tin ❓ ở trên để AI tự trả lời khách nhé!`,
          )
          if (remRes.ok) {
            remDmSent = true
            this.rememberOwnerQuestionMessage(latestOwnerChatId, remRes.messageId, {
              threadKey: binding.threadKey,
              candidateName,
              reason: cleanReason,
            })
          }
        }
        if (!remDmSent && binding.chatId) {
          const latestMention = this.getOwnerMentionPrefix()
          const remRes = await this.sendMessageDetailed(
            cfg.botToken,
            binding.chatId,
            `⏰ ${latestMention}Nhắc lại: Ứng viên ${candidateName} vẫn đang chờ bạn trả lời câu hỏi khó (${cleanReason})!`,
            binding.topicId,
          )
          this.rememberOwnerQuestionMessage(binding.chatId, remRes.messageId, {
            threadKey: binding.threadKey,
            candidateName,
            reason: cleanReason,
          })
        }
      })()
    }, 15 * 60_000)
    this.hardQuestionReminders.set(binding.threadKey, reminderTimer)
  }

  private async handleOwnerGuidanceForAi(
    token: string,
    binding: TelegramTopicBinding,
    ownerGuidance: string,
    replyToMsgId: number,
    replyTarget?: { chatId: string; topicId: number },
  ): Promise<void> {
    const targetChatId = replyTarget?.chatId ?? binding.chatId
    const targetTopicId = replyTarget?.topicId ?? binding.topicId
    if (!targetChatId) return

    if (!this.aiService) {
      await this.sendMessage(
        token,
        targetChatId,
        '⚠️ Dịch vụ AI chưa sẵn sàng, bạn vào Topic ứng viên nhắn trực tiếp nhé!',
        targetTopicId,
        replyToMsgId,
      )
      return
    }

    const config = this.store.getAiConfig()
    const provider = config.provider || 'gemini'
    const hasCreds = provider === 'custom' ? Boolean(config.customBaseUrl?.trim()) : Boolean(config.apiKey?.trim())
    if (!hasCreds) {
      await this.sendMessage(
        token,
        targetChatId,
        '⚠️ Chưa cấu hình API Key AI nên AI chưa tự soạn được câu trả lời.',
        targetTopicId,
        replyToMsgId,
      )
      return
    }

    const inbox = this.store.getAiInboxItems().find((x) => x.threadKey === binding.threadKey)
    const recentMsgs = (inbox?.messages || [])
      .filter((m) => m.text && m.text.trim().length > 0)
      .map((m) => ({ sender: m.sender, text: m.text.trim() }))
    const faqItems = this.store.getAiFaqItems()
    const learnedInsights = this.store.getAiLearnedInsights()

    const crafted = await this.aiService.craftReplyWithOwnerGuidance(
      binding.candidateName,
      recentMsgs,
      ownerGuidance,
      config,
      faqItems,
      learnedInsights,
    )
    if (!crafted.success || !crafted.reply) {
      await this.sendMessage(
        token,
        targetChatId,
        `⚠️ AI chưa soạn được câu trả lời (${crafted.error || 'lỗi xử lý'}), bạn nhắn trực tiếp vào Topic ứng viên nhé!`,
        targetTopicId,
        replyToMsgId,
      )
      return
    }

    const sendRes = await this.aiMessenger.sendDirectReplyFromMobile(binding.threadKey, crafted.reply)
    if (sendRes.success) {
      this.clearHardQuestionReminder(binding.threadKey)
      for (const q of this.store.getAiPendingQuestions()) {
        if (q.status === 'pending' && q.threadKey === binding.threadKey) {
          this.store.resolveAiPendingQuestion(q.id, 'answered')
        }
      }
      // Mở lại AI sau khi typeAndSendReplyOnPage chạy xong (vì hàm đó mặc định gắn owner_takeover)
      this.store.resumeAiThread(binding.threadKey)
      if (binding.chatId) {
        const sig = createHash('sha1')
          .update(`${binding.threadKey}|${binding.chatId}|${binding.topicId}|me|${crafted.reply}`)
          .digest('hex')
          .slice(0, 16)
        this.store.addTelegramSyncedSigs([sig])
      }
      if (targetChatId !== binding.chatId && binding.chatId && binding.topicId > 0) {
        const acc = this.store.findAccountById(binding.accountId)
        const accountLabel = acc?.displayName || acc?.username || 'HR'
        await this.sendMessage(token, binding.chatId, `🤖 ${accountLabel}:\n${crafted.reply}`, binding.topicId)
      }
      if (crafted.interviewDate) {
        this.store.upsertAiInterviewSchedule({
          threadKey: binding.threadKey,
          threadUrl: binding.threadUrl,
          accountId: binding.accountId,
          candidateName: binding.candidateName,
          company: crafted.interviewCompany,
          interviewDateKey: crafted.interviewDate,
        })
      }
      if (binding.chatId && binding.topicId > 0) {
        if (
          crafted.suggestedStage === 'interview' &&
          (!binding.pipelineStatus || binding.pipelineStatus === 'new' || binding.pipelineStatus === 'consulting')
        ) {
          await this.applyPipelineStatus(token, binding, 'interview')
        } else if (!binding.pipelineStatus || binding.pipelineStatus === 'new') {
          await this.applyPipelineStatus(token, binding, 'consulting')
        }
      }
      const scheduleNote = crafted.interviewDate
        ? `\n📅 Đã tự lưu lịch nhắc chống bom PV ngày ${crafted.interviewDate}${crafted.interviewCompany ? ` (${crafted.interviewCompany})` : ''}.`
        : ''
      await this.sendMessage(
        token,
        targetChatId,
        `✅ AI đã trả lời & hẹn khách ${binding.candidateName} theo xác nhận của Chủ:\n${crafted.reply}${scheduleNote}`,
        targetTopicId,
        replyToMsgId,
      )
      return
    }

    await this.sendMessage(
      token,
      targetChatId,
      `❌ Chưa gửi được sang Messenger (${sendRes.error || 'Lỗi không xác định'}). Bạn thử reply/báo lại sau vài giây hoặc copy gửi trực tiếp:\n\n${crafted.reply}`,
      targetTopicId,
      replyToMsgId,
    )
  }

  stop(): void {
    this.running = false
    this.aiMessenger.stopNotifyOnlyCheck()
    for (const timer of this.hardQuestionReminders.values()) {
      clearTimeout(timer)
    }
    this.hardQuestionReminders.clear()
    if (this.reportTimer) {
      clearInterval(this.reportTimer)
      this.reportTimer = null
    }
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
  ): Promise<{ ok: boolean; messageId?: number; description?: string }> {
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
    const res = await this.callApi<{ message_id?: number }>(token, 'sendMessage', payload).catch((err: any) => ({
      ok: false,
      result: undefined,
      description: err?.message || 'Network error',
    }))
    return { ok: Boolean(res.ok), messageId: res.result?.message_id, description: res.description }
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
      name: composeTopicTitle(params.topicTitle, 'new'),
    }).catch((err: any) => ({ ok: false, result: undefined, description: err?.message }))

    const topicId = createRes.ok && createRes.result?.message_thread_id ? createRes.result.message_thread_id : 0
    if (!createRes.ok && createRes.description) {
      this.lastError = `Group ${params.chatId}: ${createRes.description}`
    }
    const binding: TelegramTopicBinding = {
      threadKey: params.threadKey,
      chatId: params.chatId,
      topicId,
      accountId: params.accountId,
      threadUrl: params.threadUrl,
      candidateName: params.candidateName,
      updatedAt: Date.now(),
      baseTitle: params.topicTitle,
      pipelineStatus: 'new',
      pipelineUpdatedAt: Date.now(),
    }
    this.store.saveTelegramTopicBinding(binding)

    const statusLine = params.presenceStatus ? `\n📡 Trạng thái: ${params.presenceStatus}` : ''
    const profileLine = params.candidateProfileUrl ? `\n👤 Link Facebook: ${params.candidateProfileUrl}` : ''
    const messengerLine = `\n🔗 Messenger: ${params.threadUrl}`
    const intro =
      topicId > 0
        ? `💬 Hội thoại với ${params.candidateName} (Nick: ${params.accountLabel})${statusLine}${profileLine}${messengerLine}\nTrả lời trực tiếp vào chủ đề này để máy tính gửi sang Messenger.`
        : `💬 [${params.candidateName} · Nick: ${params.accountLabel}]${statusLine}${profileLine}${messengerLine}\n(Hãy bật Topics/Chủ đề trong Group để tách riêng từng người)`
    await this.sendMessageDetailed(
      params.token,
      params.chatId,
      intro,
      topicId,
      undefined,
      topicId > 0 ? this.buildPipelineKeyboard(topicId, 'new') : undefined,
    )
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
    hardQuestionReason?: string
    isRejectedSpam?: boolean
    suggestedStage?: 'consulting' | 'interview' | 'rejected'
    incomingImages?: TelegramImagePayload[]
    silentImageEscalation?: boolean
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
        name: composeTopicTitle(topicTitle, binding.pipelineStatus),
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
        binding.baseTitle = topicTitle
        binding.updatedAt = Date.now()
        this.store.saveTelegramTopicBinding(binding)
      }
    }

    const syncedSet = new Set(this.store.getTelegramSyncedSigs())
    const newSigs: string[] = []
    const recentMsgs = params.messages.slice(-8)
    const makeSig = (topicIdVal: number, sender: 'them' | 'me', text: string) =>
      createHash('sha1')
        .update(`${params.threadKey}|${chatId}|${topicIdVal}|${sender}|${text}`)
        .digest('hex')
        .slice(0, 16)

    // Ứng viên đã đóng hồ sơ (đi làm / từ chối) mà nhắn lại -> mở lại Topic và đưa về trạng thái Mới
    if (binding.topicId > 0 && binding.pipelineStatus && CLOSED_PIPELINE_STATUSES.has(binding.pipelineStatus)) {
      const hasNewIncoming = recentMsgs.some((m) => {
        const t = m.text.trim()
        return m.sender === 'them' && t.length > 0 && !syncedSet.has(makeSig(binding!.topicId, m.sender, t))
      })
      if (hasNewIncoming) {
        binding = await this.applyPipelineStatus(botToken, binding, 'new')
      }
    }

    const newIncomingTexts: string[] = []
    for (const msg of recentMsgs) {
      const cleanText = msg.text.trim()
      if (!cleanText) continue
      let sig = makeSig(binding.topicId, msg.sender, cleanText)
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
        sig = makeSig(binding.topicId, msg.sender, cleanText)
        sendRes = await this.sendMessageDetailed(botToken, chatId, buildLine(binding.topicId), binding.topicId)
      }

      if (sendRes.ok) {
        syncedSet.add(sig)
        newSigs.push(sig)
        if (msg.sender === 'them') {
          newIncomingTexts.push(cleanText)
        }
      }
    }

    if (params.incomingImages && params.incomingImages.length > 0) {
      for (const img of params.incomingImages.slice(0, 2)) {
        const imgSig = createHash('sha1')
          .update(`${params.threadKey}|${chatId}|${binding.topicId}|img|${img.hash}`)
          .digest('hex')
          .slice(0, 16)
        if (syncedSet.has(imgSig)) continue
        const photoRes = await this.sendPhotoDetailed(
          botToken,
          chatId,
          img,
          `📸 ${params.candidateName || binding.candidateName} vừa gửi ảnh`,
          binding.topicId,
        )
        if (photoRes.ok) {
          syncedSet.add(imgSig)
          newSigs.push(imgSig)
        }
      }
    }

    if (params.extraNote) {
      await this.sendMessage(botToken, chatId, params.extraNote, binding.topicId)
    }

    if (newSigs.length > 0) {
      this.store.addTelegramSyncedSigs(newSigs)
    }

    if (params.hardQuestionReason) {
      if (params.isRejectedSpam) {
        await this.sendMessage(
          botToken,
          chatId,
          `🚫 AI tạm dừng vì: ${params.hardQuestionReason}\n(Không hẹn nhắc lại — bấm ❌ Từ chối bên dưới nếu muốn đóng gọn Topic.)`,
          binding.topicId,
          undefined,
          binding.topicId > 0 ? this.buildPipelineKeyboard(binding.topicId, binding.pipelineStatus ?? 'new') : undefined,
        )
      } else {
        const lastThemMsg = [...params.messages].reverse().find((m) => m.sender === 'them')?.text
        await this.notifyOwnerHardQuestionOnTelegram({
          token: botToken,
          binding,
          candidateName: params.candidateName || binding.candidateName,
          accountLabel: params.accountLabel,
          reason: params.hardQuestionReason,
          lastQuestion: lastThemMsg,
          incomingImages: params.incomingImages,
          silentImageEscalation: params.silentImageEscalation,
        })
      }
    }

    if (params.suggestedStage && binding.topicId > 0) {
      if (
        params.suggestedStage === 'interview' &&
        (!binding.pipelineStatus || binding.pipelineStatus === 'new' || binding.pipelineStatus === 'consulting')
      ) {
        binding = await this.applyPipelineStatus(botToken, binding, 'interview')
      } else if (
        params.suggestedStage === 'consulting' &&
        (!binding.pipelineStatus || binding.pipelineStatus === 'new')
      ) {
        binding = await this.applyPipelineStatus(botToken, binding, 'consulting')
      } else if (
        params.suggestedStage === 'rejected' &&
        (!binding.pipelineStatus || !CLOSED_PIPELINE_STATUSES.has(binding.pipelineStatus))
      ) {
        binding = await this.applyPipelineStatus(botToken, binding, 'rejected')
      }
    }

    if (newIncomingTexts.length > 0) {
      const phones = extractVietnamesePhones(newIncomingTexts.join('\n'))
      for (const phone of phones) {
        const phoneKey = `${params.threadKey}|${phone}`
        if (this.announcedPhones.has(phoneKey)) continue
        this.announcedPhones.add(phoneKey)
        if (this.announcedPhones.size > 500) {
          const oldest = this.announcedPhones.values().next().value
          if (oldest) this.announcedPhones.delete(oldest)
        }
        const alreadySaved = this.store
          .getAiCareCandidates()
          .some((c) => c.phone && c.phone.replace(/\D/g, '') === phone)
        if (!alreadySaved) {
          this.store.addAiCareCandidate({
            name: params.candidateName || binding.candidateName,
            phone,
            facebookUrl: params.candidateProfileUrl || params.threadUrl,
            channel: 'messenger',
            stage: 'considering',
            notes: 'Tự bắt SĐT từ hội thoại Messenger/Telegram',
          })
        }
        await this.sendMessage(
          botToken,
          chatId,
          `📞 Phát hiện SĐT ứng viên: ${phone}${alreadySaved ? '' : ' (đã tự lưu vào mục Chăm sóc UV)'}`,
          binding.topicId,
        )
      }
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
    const text = (msg.text || msg.caption || '').trim()
    if (!text) return
    const chatId = String(msg.chat.id)
    const topicId = msg.message_thread_id || 0

    if (msg.chat.type === 'private') {
      const cfg = this.store.getAiConfig()
      if (text === '/start' || text.startsWith('/start ') || text === '/chu' || text.startsWith('/chu@')) {
        if (cfg.telegramOwnerUserId && msg.from?.id === cfg.telegramOwnerUserId) {
          this.store.updateAiConfig({
            telegramOwnerChatId: chatId,
            ...(msg.from.username ? { telegramOwnerUsername: msg.from.username } : {}),
          })
          await this.sendMessage(
            token,
            chatId,
            '✅ Đã kết nối chat riêng của Chủ! Khi AI gặp câu hỏi khó cần hỏi, bot sẽ chỉ inbox riêng vào đây (không nhắn làm rối nhóm chat). Bạn chỉ cần vuốt Reply trực tiếp vào tin hỏi để báo AI trả lời khách nhé!',
            0,
            msg.message_id,
          )
        } else if (!cfg.telegramOwnerUserId) {
          await this.sendMessage(
            token,
            chatId,
            'ℹ️ Để bảo mật, hãy vào nhóm Telegram đã gắn với FollowFree gõ lệnh /chu trước 1 lần, sau đó quay lại đây nhắn /start nhé!',
            0,
            msg.message_id,
          )
        }
        return
      }

      if (!cfg.telegramOwnerUserId || msg.from?.id !== cfg.telegramOwnerUserId) {
        return
      }

      if (cfg.telegramOwnerChatId !== chatId) {
        this.store.updateAiConfig({
          telegramOwnerChatId: chatId,
          ...(msg.from.username ? { telegramOwnerUsername: msg.from.username } : {}),
        })
      }

      if (text === '/help' || text.startsWith('/help@')) {
        await this.sendMessage(
          token,
          chatId,
          [
            '📋 Hướng dẫn điều khiển AI trong chat riêng:',
            '• /lichpv — Xem danh sách ứng viên hẹn phỏng vấn hôm nay & ngày mai',
            '• /anh — Quản lý ảnh bảng thưởng cty để AI tự gửi kèm khi tư vấn (gửi ảnh kèm caption "/anh qisda" hoặc "/anh wnc", xóa bằng "/anh xoa qisda")',
            '• /stats — Xem báo cáo nhanh hôm nay',
            '• /aireply — Bật / tắt AI tự động trả lời tin nhắn Messenger từ xa',
            '• /nuoinick — Bật / tắt & xem tiến độ tự nuôi toàn bộ nick Facebook',
            '• Khi có tin ❓ AI cần hỏi Chủ (hoặc 📸 ảnh khách gửi AI không xem được), bạn vuốt Reply trực tiếp vào tin đó để báo (vd: "còn tuyển, sáng mai 8h30 PV") -> AI tự viết tin nhắn hẹn khách sang Messenger.',
            '• Nếu chỉ có 1 ứng viên đang chờ hỏi, bạn có thể gõ nhanh: /bao <nội dung>.',
          ].join('\n'),
          0,
          msg.message_id,
        )
        return
      }

      if (text === '/lichpv' || text.startsWith('/lichpv@')) {
        await this.sendMessage(token, chatId, this.buildInterviewScheduleMessage(false), 0, msg.message_id)
        return
      }

      if (/^\/anh(?:@\S+)?(?:\s+|$)/i.test(text)) {
        await this.handleJobMediaCommand(token, chatId, 0, msg, text)
        return
      }

      if (text === '/stats' || text.startsWith('/stats@')) {
        await this.sendMessage(token, chatId, this.buildStatsReport('📊 Báo cáo nhanh'), 0, msg.message_id)
        return
      }

      if (/^\/(?:aireply|autoreply)(?:@\S+)?(?:\s+|$)/i.test(text)) {
        await this.handleAiReplyCommand(token, chatId, 0, msg.message_id, text)
        return
      }

      if (/^\/(?:nuoinick|nurture)(?:@\S+)?(?:\s+|$)/i.test(text)) {
        await this.handleNurtureCommand(token, chatId, 0, msg.message_id, text)
        return
      }

      const repliedMsgId = msg.reply_to_message?.message_id
      const ref = repliedMsgId
        ? this.ownerQuestionMessages.get(`${chatId}:${repliedMsgId}`) ||
        this.store.getTelegramOwnerQuestionRef(`${chatId}:${repliedMsgId}`)
        : null
      if (ref) {
        let guidance = text
        if (/^\/bao(?:@\S+)?(?:\s+|$)/i.test(text)) {
          const m = text.match(/^\/bao(?:@\S+)?\s+([\s\S]+)$/i)
          if (!m) {
            await this.sendMessage(
              token,
              chatId,
              '💡 Vuốt Reply và gõ thẳng nội dung xác nhận (vd: "còn tuyển, sáng mai 8h30 PV mang CCCD gốc") là được nhé!',
              0,
              msg.message_id,
            )
            return
          }
          guidance = m[1].trim()
        } else if (text.startsWith('/')) {
          return
        }
        const targetBinding = this.resolveBindingByThreadKey(ref.threadKey)
        if (!targetBinding) {
          await this.sendMessage(
            token,
            chatId,
            `⚠️ Không tìm thấy hội thoại Messenger của ứng viên ${ref.candidateName}.`,
            0,
            msg.message_id,
          )
          return
        }
        await this.handleOwnerGuidanceForAi(token, targetBinding, guidance, msg.message_id, { chatId, topicId: 0 })
        return
      }

      if (/^\/bao(?:@\S+)?(?:\s+|$)/i.test(text)) {
        const baoMatch = text.match(/^\/bao(?:@\S+)?\s+([\s\S]+)$/i)
        if (!baoMatch) {
          await this.sendMessage(
            token,
            chatId,
            '💡 Ví dụ: /bao còn tuyển, sáng mai 8h30 phỏng vấn mang CCCD gốc (hoặc vuốt Reply trực tiếp vào tin ❓ của ứng viên).',
            0,
            msg.message_id,
          )
          return
        }
        const pendingByThread = new Map<string, ReturnType<StoreService['getAiPendingQuestions']>[number]>()
        for (const q of this.store.getAiPendingQuestions()) {
          if (q.status === 'pending' && !pendingByThread.has(q.threadKey)) {
            pendingByThread.set(q.threadKey, q)
          }
        }
        if (pendingByThread.size === 0) {
          await this.sendMessage(
            token,
            chatId,
            'ℹ️ Hiện không có câu hỏi nào đang chờ Chủ trả lời.',
            0,
            msg.message_id,
          )
          return
        }
        if (pendingByThread.size === 1) {
          const only = Array.from(pendingByThread.values())[0]
          const targetBinding = this.resolveBindingByThreadKey(only.threadKey)
          if (targetBinding) {
            await this.handleOwnerGuidanceForAi(token, targetBinding, baoMatch[1].trim(), msg.message_id, {
              chatId,
              topicId: 0,
            })
            return
          }
        }
        const names = Array.from(pendingByThread.values())
          .map((q) => `• ${q.candidateName}`)
          .join('\n')
        await this.sendMessage(
          token,
          chatId,
          `⚠️ Hiện đang có ${pendingByThread.size} ứng viên chờ trả lời:\n${names}\n👉 Hãy vuốt Reply trực tiếp vào đúng tin ❓ (hoặc ⏰) của người bạn muốn báo nhé!`,
          0,
          msg.message_id,
        )
        return
      }

      if (!text.startsWith('/')) {
        await this.sendMessage(
          token,
          chatId,
          '💡 Để báo cho AI trả lời ứng viên, hãy vuốt Reply trực tiếp vào tin nhắn ❓ (hoặc ⏰) của ứng viên đó nhé!',
          0,
          msg.message_id,
        )
      }
      return
    }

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

    const currentCfg = this.store.getAiConfig()
    if (!currentCfg.telegramOwnerUserId && msg.from?.id) {
      this.store.updateAiConfig({
        telegramOwnerUserId: msg.from.id,
        ...(msg.from.username ? { telegramOwnerUsername: msg.from.username } : {}),
      })
    }

    if (text === '/chu' || text.startsWith('/chu@')) {
      if (msg.from?.id) {
        this.store.updateAiConfig({
          telegramOwnerUserId: msg.from.id,
          telegramOwnerUsername: msg.from.username || '',
        })
      }
      const botHint = this.botUsername ? `t.me/${this.botUsername}` : 'bot này'
      await this.sendMessage(
        token,
        chatId,
        `✅ Đã lưu tài khoản Chủ! Hãy mở chat riêng với ${botHint} rồi bấm /start để từ sau AI chỉ inbox riêng cho Chủ khi gặp câu hỏi khó (không nhắn vào nhóm chat) và nhắc lại sau 15 phút nếu chưa trả lời nhé!`,
        topicId,
        msg.message_id,
      )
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

    if (text === '/stats' || text.startsWith('/stats@')) {
      await this.sendMessage(token, chatId, this.buildStatsReport('📊 Báo cáo nhanh'), topicId, msg.message_id)
      return
    }

    if (text === '/lichpv' || text.startsWith('/lichpv@')) {
      await this.sendMessage(token, chatId, this.buildInterviewScheduleMessage(false), topicId, msg.message_id)
      return
    }

    if (/^\/anh(?:@\S+)?(?:\s+|$)/i.test(text)) {
      await this.handleJobMediaCommand(token, chatId, topicId, msg, text)
      return
    }

    if (/^\/(?:aireply|autoreply)(?:@\S+)?(?:\s+|$)/i.test(text)) {
      await this.handleAiReplyCommand(token, chatId, topicId, msg.message_id, text)
      return
    }

    if (/^\/(?:nuoinick|nurture)(?:@\S+)?(?:\s+|$)/i.test(text)) {
      await this.handleNurtureCommand(token, chatId, topicId, msg.message_id, text)
      return
    }

    if (text === '/autocheck' || text.startsWith('/autocheck@')) {
      const current = Boolean(this.store.getAiConfig().telegramAutoCheck)
      const next = !current
      this.store.updateAiConfig({ telegramAutoCheck: next })
      if (next) {
        this.aiMessenger.startNotifyOnlyCheck()
      } else {
        this.aiMessenger.stopNotifyOnlyCheck()
      }
      await this.sendMessage(
        token,
        chatId,
        next
          ? '🔔 Đã BẬT tự động kiểm tra tin nhắn mới định kỳ (~25–30 phút/lần trong khung giờ hoạt động). Chỉ báo về Telegram cho bạn rep tay, KHÔNG cho AI tự gửi!'
          : '⚪ Đã TẮT tự động kiểm tra tin nhắn định kỳ.',
        topicId,
        msg.message_id,
      )
      return
    }

    if (text === '/tuhoc' || text.startsWith('/tuhoc ') || text.startsWith('/tuhoc@')) {
      const deleteMatch = text.match(/^\/tuhoc(?:@\S+)?\s+(?:xoa|del|delete)\s+(\d+)/i)
      if (deleteMatch) {
        const idx = parseInt(deleteMatch[1], 10)
        const removed = this.store.removeAiLearnedInsightByIndex(idx)
        await this.sendMessage(
          token,
          chatId,
          removed
            ? `🗑️ Đã xóa bài học #${idx}:\n"${removed.rule}"`
            : `⚠️ Không tìm thấy bài học số ${idx}. Gõ /tuhoc để xem danh sách.`,
          topicId,
          msg.message_id,
        )
        return
      }
      const insights = this.store.getAiLearnedInsights()
      if (insights.length === 0) {
        await this.sendMessage(
          token,
          chatId,
          '🧬 AI hiện đang dùng sẵn Bộ Bí Kíp Chuyên Gia KCN (12 tình huống nền) và sẽ tự rút thêm chiến thuật mới sau mỗi ca Hẹn PV / Đã đi làm / Từ chối.',
          topicId,
          msg.message_id,
        )
        return
      }
      const kindEmoji: Record<'win' | 'avoid' | 'style', string> = {
        win: '✅',
        avoid: '🚫',
        style: '🎯',
      }
      const lines = insights.map(
        (item, i) => `${i + 1}. ${kindEmoji[item.kind]} ${item.rule}${item.sourceCandidate ? ` (${item.sourceCandidate})` : ''}`,
      )
      await this.sendMessage(
        token,
        chatId,
        `🧬 Chiến thuật AI đã tự rút kinh nghiệm (${insights.length}/25):\n\n${lines.join('\n')}\n\nĐể xóa bài học không ưng, gõ: /tuhoc xoa <số>`,
        topicId,
        msg.message_id,
      )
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
          '• /aireply — Bật/tắt AI tự động trả lời tin nhắn Messenger từ xa (dùng được cả trong chat riêng)',
          '• /nuoinick — Bật/tắt & xem tiến độ tự nuôi toàn bộ nick Facebook (Chính & Clone)',
          '• /autocheck — Bật/tắt tự kiểm tra tin mới mỗi ~30p (chỉ báo Telegram, không tự rep)',
          '• /tuhoc — Xem các chiến thuật AI tự rút kinh nghiệm (/tuhoc xoa <số> để xóa)',
          '• /anh — Quản lý ảnh bảng thưởng cty (gửi ảnh kèm caption "/anh qisda" hoặc "/anh wnc", xóa bằng "/anh xoa qisda")',
          '• /bao <nội dung> — (vuốt Reply tin ❓ trong chat riêng, hoặc trong Topic) Báo nhanh còn tuyển/giờ PV để AI tự hẹn khách',
          '• /chu — Đăng ký tài khoản Telegram để bot inbox riêng cho Chủ khi AI cần hỏi (không nhắn vào nhóm)',
          '• /stats — Báo cáo nhanh hôm nay (tự gửi thêm 1 lần vào cuối ngày làm việc)',
          '• /trangthai — (trong Topic) Đổi trạng thái ứng viên: Mới / Đang tư vấn / Hẹn PV / Đã đi làm / Từ chối',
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
      if (/^\/bao(?:@\S+)?(?:\s+|$)/i.test(text)) {
        await this.sendMessage(
          token,
          chatId,
          '💡 Để dùng /bao, hãy nhắn trực tiếp trong chat riêng với bot (vuốt Reply tin ❓) hoặc vào đúng Topic của ứng viên nhé!',
          0,
          msg.message_id,
        )
      } else if (/^\/(?:trangthai|hoc|learn)(?:@\S+)?(?:\s+|$)/i.test(text)) {
        await this.sendMessage(
          token,
          chatId,
          '💡 Lệnh này dùng bên trong Topic của từng ứng viên nhé!',
          0,
          msg.message_id,
        )
      }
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

    if (text === '/trangthai' || text.startsWith('/trangthai@')) {
      const current = binding.pipelineStatus ?? 'new'
      await this.sendMessage(
        token,
        chatId,
        `🏷️ Trạng thái ứng viên ${binding.candidateName}: ${PIPELINE_LABELS[current].emoji} ${PIPELINE_LABELS[current].label}\nBấm nút để đổi:`,
        topicId,
        msg.message_id,
        this.buildPipelineKeyboard(topicId, current),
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

    if (/^\/bao(?:@\S+)?(?:\s+|$)/i.test(text)) {
      const baoMatch = text.match(/^\/bao(?:@\S+)?\s+([\s\S]+)$/i)
      if (!baoMatch) {
        await this.sendMessage(
          token,
          chatId,
          '💡 Ví dụ: /bao còn tuyển, sáng mai 8h30 phỏng vấn mang CCCD gốc (hoặc vuốt Reply trực tiếp vào tin ❓ AI cần hỏi Chủ).',
          topicId,
          msg.message_id,
        )
        return
      }
      await this.handleOwnerGuidanceForAi(token, binding, baoMatch[1].trim(), msg.message_id)
      return
    }

    const repliedMsgId = msg.reply_to_message?.message_id
    const repliedText = (msg.reply_to_message?.text || '').trim()
    const isReplyToOwnerQuestion =
      !text.startsWith('/') &&
      Boolean(
        (repliedMsgId &&
          (this.ownerQuestionMessages.has(`${chatId}:${repliedMsgId}`) ||
            this.store.getTelegramOwnerQuestionRef(`${chatId}:${repliedMsgId}`))) ||
        /^(?:❓\s*(?:@\S+\s+)?AI cần hỏi Chủ|⏰\s*(?:@\S+\s+)?Nhắc lại:)/i.test(repliedText),
      )
    if (isReplyToOwnerQuestion) {
      await this.handleOwnerGuidanceForAi(token, binding, text, msg.message_id)
      return
    }

    const sendRes = await this.aiMessenger.sendDirectReplyFromMobile(binding.threadKey, text)
    if (sendRes.success) {
      this.clearHardQuestionReminder(binding.threadKey)
      for (const q of this.store.getAiPendingQuestions()) {
        if (q.status === 'pending' && q.threadKey === binding.threadKey) {
          this.store.resolveAiPendingQuestion(q.id, 'answered')
        }
      }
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

      // Chủ đã bắt đầu tư vấn -> tự chuyển trạng thái "Mới" sang "Đang tư vấn"
      if (!binding.pipelineStatus || binding.pipelineStatus === 'new') {
        await this.applyPipelineStatus(token, binding, 'consulting')
      }
    } else {
      await this.sendMessage(token, chatId, `❌ Gửi thất bại: ${sendRes.error || 'Lỗi không xác định'}`, topicId, msg.message_id)
    }
  }

  private async handleCallbackQuery(token: string, query: TelegramCallbackQuery): Promise<void> {
    const data = (query.data || '').trim()
    await this.callApi(token, 'answerCallbackQuery', { callback_query_id: query.id }).catch(() => { })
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
        }).catch(() => { })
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
      }).catch(() => { })
      return
    }

    if (data.startsWith('skip:')) {
      const learnId = data.slice('skip:'.length)
      const item = this.store.popTelegramPendingLearn(learnId)
      await this.callApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: `✅ Đã gửi cho ${item?.candidateName || 'ứng viên'} (AI không học câu này).`,
      }).catch(() => { })
      return
    }

    if (data.startsWith('st:')) {
      const [, code, topicIdRaw] = data.split(':')
      const nextStatus = pipelineStatusFromCode(code || '')
      const topicIdNum = Number(topicIdRaw)
      if (!nextStatus || !Number.isFinite(topicIdNum)) return
      const target = this.store.findTelegramTopicByChatAndId(chatId, topicIdNum)
      if (!target) return
      const closingNote = CLOSED_PIPELINE_STATUSES.has(nextStatus)
        ? `${PIPELINE_LABELS[nextStatus].emoji} ${target.candidateName}: ${PIPELINE_LABELS[nextStatus].label} — Topic đã được đóng gọn (sẽ tự mở lại nếu ứng viên nhắn lại).`
        : undefined
      await this.applyPipelineStatus(token, target, nextStatus, closingNote)
      await this.callApi(token, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: this.buildPipelineKeyboard(topicIdNum, nextStatus),
      }).catch(() => { })
      return
    }

    if (data.startsWith('nr:')) {
      const isPrivateOwner =
        query.message.chat.type === 'private' &&
        Boolean(this.store.getAiConfig().telegramOwnerUserId) &&
        query.from?.id === this.store.getAiConfig().telegramOwnerUserId
      if (!isPrivateOwner && !this.isAllowedGroup(chatId)) return
      const action = data.slice('nr:'.length)
      let banner = ''
      if (action === 'on') {
        this.aiMessenger.setAutoNurtureEnabled(true)
        banner = '🟢 Đã BẬT Tự Nuôi Nick nền cho toàn bộ nick Chính & Clone!'
      } else if (action === 'off') {
        this.aiMessenger.setAutoNurtureEnabled(false)
        banner = '⚪ Đã TẮT Tự Nuôi Nick nền.'
      } else if (action === 'now') {
        await this.callApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: '⏳ Đang mở 1 nick rảnh để chạy phiên nuôi tự nhiên (~2–3 phút)...',
        }).catch(() => { })
        const res = await this.aiMessenger.runNurtureNow()
        banner = res.message
      } else {
        return
      }
      const panel = this.buildNurturePanel(banner)
      await this.callApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: panel.text,
        reply_markup: panel.replyMarkup,
      }).catch(() => { })
      return
    }

    if (data.startsWith('ar:')) {
      const isPrivateOwner =
        query.message.chat.type === 'private' &&
        Boolean(this.store.getAiConfig().telegramOwnerUserId) &&
        query.from?.id === this.store.getAiConfig().telegramOwnerUserId
      if (!isPrivateOwner && !this.isAllowedGroup(chatId)) return
      const action = data.slice('ar:'.length)
      let banner = ''
      if (action === 'on') {
        const res = this.aiMessenger.setAutoReplyFromRemote(true)
        banner = res.success ? '🟢 Đã BẬT AI tự động trả lời tin nhắn Messenger!' : `⚠️ ${res.error || 'Chưa bật được AI tự trả lời.'}`
      } else if (action === 'off') {
        this.aiMessenger.setAutoReplyFromRemote(false)
        banner = '⚪ Đã TẮT AI tự trả lời (chỉ trực & báo tin mới về App/Telegram).'
      } else if (action === 'stop') {
        this.aiMessenger.stopReply()
        banner = '⏹️ Đã dừng hẳn luồng AI Trực Messenger.'
      } else {
        return
      }
      const panel = this.buildAiReplyPanel(banner)
      await this.callApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: panel.text,
        reply_markup: panel.replyMarkup,
      }).catch(() => { })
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
        }).catch(() => { })
        const res = await this.aiMessenger.startWatchAccount(accId)
        const panel = this.buildWatchPanel(res.success ? `🟢 Đã mở trực Messenger cho ${res.accountName}!` : `⚠️ ${res.error}`)
        await this.callApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: panel.text,
          reply_markup: panel.replyMarkup,
        }).catch(() => { })
      } else {
        const res = await this.aiMessenger.stopWatchAccount(accId)
        const panel = this.buildWatchPanel(`⚪ Đã đóng trực Messenger của ${res.accountName}.`)
        await this.callApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: panel.text,
          reply_markup: panel.replyMarkup,
        }).catch(() => { })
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

  private buildAiReplyPanel(statusBanner?: string): { text: string; replyMarkup: Record<string, unknown> } {
    const status = this.aiMessenger.getStatus()
    const replyRunning = status.replyRunning
    const autoReply = status.autoReplyMessages
    const header = statusBanner ? `${statusBanner}\n\n` : ''
    const text = [
      `${header}🤖 Điều khiển AI Trực & Tự Trả Lời Messenger:`,
      `• Luồng trực Messenger: ${replyRunning ? '🟢 Đang chạy' : '⚪ Đang tắt'}`,
      `• AI tự trả lời tin nhắn: ${autoReply ? '🟢 ĐANG BẬT' : '⚪ ĐANG TẮT (chỉ báo tin mới)'}`,
    ].join('\n')
    const rows: Array<Array<{ text: string; callback_data: string }>> = []
    if (replyRunning && autoReply) {
      rows.push([{ text: '⚪ Tắt AI tự trả lời (chỉ báo tin)', callback_data: 'ar:off' }])
    } else {
      rows.push([{ text: '🟢 Bật AI tự động trả lời tin nhắn', callback_data: 'ar:on' }])
    }
    if (replyRunning) {
      rows.push([{ text: '⏹️ Dừng hẳn Trực Messenger', callback_data: 'ar:stop' }])
    }
    return {
      text,
      replyMarkup: { inline_keyboard: rows },
    }
  }

  private async handleAiReplyCommand(
    token: string,
    chatId: string,
    topicId: number,
    replyToMessageId: number,
    rawText: string,
  ): Promise<void> {
    const argMatch = rawText.match(/^\/(?:aireply|autoreply)(?:@\S+)?\s+(\S+)/i)
    const arg = (argMatch?.[1] || '').trim().toLowerCase()
    let banner: string | undefined
    if (arg === 'on' || arg === 'bat' || arg === 'bật' || arg === '1') {
      const res = this.aiMessenger.setAutoReplyFromRemote(true)
      banner = res.success ? '🟢 Đã BẬT AI tự động trả lời tin nhắn Messenger!' : `⚠️ ${res.error || 'Chưa bật được AI tự trả lời.'}`
    } else if (arg === 'off' || arg === 'tat' || arg === 'tắt' || arg === '0') {
      this.aiMessenger.setAutoReplyFromRemote(false)
      banner = '⚪ Đã TẮT AI tự trả lời (chỉ trực & báo tin mới về App/Telegram).'
    } else if (arg === 'stop' || arg === 'dung' || arg === 'dừng') {
      this.aiMessenger.stopReply()
      banner = '⏹️ Đã dừng hẳn luồng AI Trực Messenger.'
    }
    const panel = this.buildAiReplyPanel(banner)
    await this.sendMessage(token, chatId, panel.text, topicId, replyToMessageId, panel.replyMarkup)
  }

  private buildNurturePanel(statusBanner?: string): { text: string; replyMarkup: Record<string, unknown> } {
    const st = this.aiMessenger.getNurtureStatus()
    const header = statusBanner ? `${statusBanner}\n\n` : ''
    const text = [
      `${header}🌱 Tự Nuôi Nick Facebook (toàn bộ nick Chính & Clone):`,
      `• Trạng thái nền: ${st.enabled ? '🟢 ĐANG BẬT (1 luồng nền trong khung giờ, max 2 phiên/nick/ngày)' : '⚪ ĐANG TẮT'}`,
      `• Tiến độ hôm nay: ${st.nurturedAccountsToday}/${st.totalEligibleAccounts} nick (${st.totalSessionsToday} phiên)`,
      ...(st.busy && st.currentAccountName ? [`• Đang nuôi lúc này: ${st.currentAccountName}`] : []),
    ].join('\n')
    const rows: Array<Array<{ text: string; callback_data: string }>> = [
      [
        st.enabled
          ? { text: '⚪ Tắt tự nuôi nick', callback_data: 'nr:off' }
          : { text: '🟢 Bật tự nuôi nick', callback_data: 'nr:on' },
      ],
    ]
    if (!st.busy && st.totalEligibleAccounts > 0) {
      rows.push([{ text: '🌱 Nuôi thử 1 nick ngay', callback_data: 'nr:now' }])
    }
    return {
      text,
      replyMarkup: { inline_keyboard: rows },
    }
  }

  private async handleNurtureCommand(
    token: string,
    chatId: string,
    topicId: number,
    replyToMessageId: number,
    rawText: string,
  ): Promise<void> {
    const argMatch = rawText.match(/^\/(?:nuoinick|nurture)(?:@\S+)?\s+(\S+)/i)
    const arg = (argMatch?.[1] || '').trim().toLowerCase()
    let banner: string | undefined
    if (arg === 'on' || arg === 'bat' || arg === 'bật' || arg === '1') {
      this.aiMessenger.setAutoNurtureEnabled(true)
      banner = '🟢 Đã BẬT Tự Nuôi Nick nền cho toàn bộ nick Chính & Clone!'
    } else if (arg === 'off' || arg === 'tat' || arg === 'tắt' || arg === '0') {
      this.aiMessenger.setAutoNurtureEnabled(false)
      banner = '⚪ Đã TẮT Tự Nuôi Nick nền.'
    } else if (arg === 'now' || arg === 'ngay') {
      await this.sendMessage(token, chatId, '⏳ Đang mở 1 nick rảnh để nuôi thử (~2–3 phút)...', topicId, replyToMessageId)
      // Chạy nền để không chặn vòng lặp nhận tin nhắn & lệnh Telegram trong suốt 2-3 phút nuôi nick
      void this.aiMessenger
        .runNurtureNow()
        .then(async (res) => {
          const donePanel = this.buildNurturePanel(res.message)
          await this.sendMessage(token, chatId, donePanel.text, topicId, undefined, donePanel.replyMarkup)
        })
        .catch(async (err) => {
          await this.sendMessage(token, chatId, `⚠️ Lỗi khi nuôi thử nick: ${(err as Error)?.message || err}`, topicId)
        })
      return
    }
    const panel = this.buildNurturePanel(banner)
    await this.sendMessage(token, chatId, panel.text, topicId, replyToMessageId, panel.replyMarkup)
  }

  private getJobMediaStorageDir(): string {
    let baseDir = os.tmpdir()
    try {
      const { app } = require('electron')
      if (app?.getPath) baseDir = app.getPath('userData')
    } catch {
      // fallback for unit tests outside Electron
    }
    const dir = path.join(baseDir, 'ai-job-media')
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    return dir
  }

  private extractPhotoFileRef(
    msg: TelegramMessage,
  ): { fileId: string; extHint: string; fileSize?: number } | null {
    const pickFrom = (source?: { photo?: TelegramPhotoSize[]; document?: TelegramDocument }) => {
      if (!source) return null
      if (Array.isArray(source.photo) && source.photo.length > 0) {
        const largest = source.photo[source.photo.length - 1]
        if (largest?.file_id) {
          return { fileId: largest.file_id, extHint: 'jpg', fileSize: largest.file_size }
        }
      }
      if (source.document?.file_id) {
        const mime = (source.document.mime_type || '').toLowerCase()
        const nameExt = path.extname(source.document.file_name || '').replace(/^\./, '').toLowerCase()
        if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp'].includes(nameExt)) {
          const ext = mime.includes('png') || nameExt === 'png' ? 'png' : mime.includes('webp') || nameExt === 'webp' ? 'webp' : 'jpg'
          return { fileId: source.document.file_id, extHint: ext, fileSize: source.document.file_size }
        }
      }
      return null
    }
    return pickFrom(msg) || pickFrom(msg.reply_to_message)
  }

  private async downloadTelegramImageToLocal(
    token: string,
    fileId: string,
    mediaKey: string,
    extHint: string,
  ): Promise<{ ok: boolean; filePath?: string; error?: string }> {
    const metaRes = await this.callApi<{ file_path?: string; file_size?: number }>(token, 'getFile', {
      file_id: fileId,
    })
    if (!metaRes.ok || !metaRes.result?.file_path) {
      return { ok: false, error: metaRes.description || 'Không lấy được đường dẫn ảnh từ Telegram' }
    }
    if (metaRes.result.file_size && metaRes.result.file_size > 10 * 1024 * 1024) {
      return { ok: false, error: 'Ảnh vượt quá giới hạn 10MB' }
    }
    const remotePath = metaRes.result.file_path
    const remoteExt = path.extname(remotePath).replace(/^\./, '').toLowerCase()
    const safeExt = ['jpg', 'jpeg', 'png', 'webp'].includes(remoteExt)
      ? remoteExt === 'jpeg'
        ? 'jpg'
        : remoteExt
      : extHint

    const downloadUrl = `https://api.telegram.org/file/bot${token}/${remotePath}`
    const resp = await fetch(downloadUrl)
    if (!resp.ok) {
      return { ok: false, error: `Tải ảnh từ Telegram thất bại (HTTP ${resp.status})` }
    }
    const buf = Buffer.from(await resp.arrayBuffer())
    if (buf.length < 1024 || buf.length > 10 * 1024 * 1024) {
      return { ok: false, error: 'Kích thước file ảnh không hợp lệ' }
    }
    const destPath = path.join(this.getJobMediaStorageDir(), `${mediaKey}.${safeExt}`)
    fs.writeFileSync(destPath, buf)
    return { ok: true, filePath: destPath }
  }

  private async handleJobMediaCommand(
    token: string,
    chatId: string,
    topicId: number,
    msg: TelegramMessage,
    rawText: string,
  ): Promise<void> {
    const rest = rawText.replace(/^\/anh(?:@\S+)?\s*/i, '').trim()

    // 1. Delete command: `/anh xoa <key>`
    const delMatch = rest.match(/^(?:xoa|xóa|del|delete|rm)\s+(.+)$/i)
    if (delMatch) {
      const targetRaw = delMatch[1].trim()
      const removed = this.store.removeAiJobMedia(targetRaw)
      await this.sendMessage(
        token,
        chatId,
        removed
          ? `🗑️ Đã xóa ảnh bảng thưởng "${removed.label}" (mã: ${removed.key}).`
          : `⚠️ Không tìm thấy ảnh công ty "${targetRaw}". Gõ /anh để xem danh sách đang lưu.`,
        topicId,
        msg.message_id,
      )
      return
    }

    // 2. Upload photo (either attached to this message or replied-to photo): `/anh <company>`
    const photoRef = this.extractPhotoFileRef(msg)
    if (photoRef) {
      if (!rest) {
        await this.sendMessage(
          token,
          chatId,
          '💡 Hãy ghi kèm tên công ty sau lệnh /anh nhé!\nVí dụ: gửi ảnh kèm caption "/anh qisda", "/anh wnc", "/anh qisda_thoivu" hoặc "/anh risuntek".',
          topicId,
          msg.message_id,
        )
        return
      }
      const key = normalizeJobMediaKey(rest)
      if (!key) {
        await this.sendMessage(token, chatId, '⚠️ Tên công ty không hợp lệ. Ví dụ: /anh qisda hoặc /anh wnc', topicId, msg.message_id)
        return
      }
      const downloaded = await this.downloadTelegramImageToLocal(token, photoRef.fileId, key, photoRef.extHint)
      if (!downloaded.ok || !downloaded.filePath) {
        await this.sendMessage(token, chatId, `❌ Không lưu được ảnh: ${downloaded.error}`, topicId, msg.message_id)
        return
      }
      const saved = this.store.upsertAiJobMedia({
        key,
        label: rest.trim(),
        filePath: downloaded.filePath,
      })
      await this.sendMessage(
        token,
        chatId,
        [
          `✅ Đã lưu ảnh bảng thưởng "${saved.label}" (mã: ${saved.key})!`,
          '🤖 Khi tư vấn Messenger đúng công ty này (sau khi ứng viên đã rep), AI sẽ tự gửi kèm ảnh này tối đa 1 lần/khách và tự đổi mã hash chống spam.',
          '⚠️ Lưu ý: Nhớ dùng ảnh đã cắt/che SĐT của HR khác để tránh mất khách nhé Chủ!',
        ].join('\n'),
        topicId,
        msg.message_id,
      )
      return
    }

    // 3. List stored company images (`/anh` or `/anh <name>` without photo)
    const list = this.store.getAiJobMediaList()
    if (list.length === 0) {
      await this.sendMessage(
        token,
        chatId,
        [
          '🖼️ Kho ảnh bảng thưởng AI đang trống.',
          '',
          '👉 Cách nạp ảnh siêu nhanh:',
          '• Gửi ảnh tờ rơi (đã che SĐT người khác) kèm caption: /anh qisda hoặc /anh wnc',
          '• Hoặc vuốt Reply vào 1 ảnh đã gửi rồi gõ: /anh qisda',
          '• Xóa ảnh cũ: /anh xoa qisda',
        ].join('\n'),
        topicId,
        msg.message_id,
      )
      return
    }

    const lines = list.map((item, idx) => `${idx + 1}. 🖼️ ${item.label} (mã: ${item.key})`)
    await this.sendMessage(
      token,
      chatId,
      [
        `🖼️ Ảnh bảng thưởng AI đang lưu (${list.length}):`,
        ...lines,
        '',
        '• Đổi/thêm ảnh: gửi ảnh kèm caption /anh <tên cty> (vd: /anh qisda, /anh wnc, /anh qisda_thoivu)',
        '• Xóa ảnh: /anh xoa <mã>',
      ].join('\n'),
      topicId,
      msg.message_id,
    )
  }
}
