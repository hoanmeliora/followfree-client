import { useState, useEffect, useRef } from 'react'
import './AiAssistantPage.css'

export interface JobItem {
  id: string
  title: string
  location?: string
  salary?: string
  bonus?: string
  paydayPolicy?: string
  workingHours?: string
  meals?: string
  housing?: string
  shuttle?: string
  ageGender?: string
  requirements?: string
  interviewSchedule?: string
  description?: string
  contactInfo?: string
  status?: 'active' | 'paused'
}

export interface AiConfig {
  provider?: 'gemini' | 'openai' | 'custom'
  apiKey?: string
  backupApiKeys?: string[]
  modelName?: string
  customBaseUrl?: string
  systemPrompt?: string
  jobList?: string[]
  jobs?: JobItem[]
  jobsText?: string
  replyAccountId?: string
  outreachAccountId?: string
  autoReplyMessages?: boolean
  autoOutreachLeads?: boolean
  maxOutreachPerDay?: number
  outreachDelayMinutes?: number
  replyCheckIntervalMinutes?: number
  activeHoursEnabled?: boolean
  activeStartHour?: number
  activeEndHour?: number
  browseAfterOutreachSeconds?: number
  maxConcurrentOutreach?: number
  pauseReplyMessage?: string
  outreachIntroOnly?: boolean
  outreachGreetingTemplate?: string
  outreachMaleGreetings?: string[]
  outreachFemaleGreetings?: string[]
  outreachCommentTemplates?: string[]
  outreachMode?: 'dm_and_friend' | 'friend_and_comment' | 'dm_friends_only'
  autoAddFriendBeforeMessage?: boolean
  telegramEnabled?: boolean
  telegramBotToken?: string
  telegramDefaultGroupId?: string
  driveBackupDir?: string
  lastBackupAt?: number
}

interface PendingQuestion {
  id: string
  accountId: string
  threadKey: string
  threadUrl: string
  candidateName: string
  question: string
  reason: string
  createdAt: number
  status: 'pending' | 'answered' | 'dismissed'
}

interface InboxItem {
  threadKey: string
  threadUrl: string
  accountId: string
  accountUsername: string
  candidateName: string
  lastMessage: string
  status: 'unread' | 'ai_replied' | 'owner_needed' | 'read'
  updatedAt: number
}

interface PausedThread {
  threadKey: string
  threadUrl: string
  candidateName: string
  reason: 'owner_takeover' | 'hard_question'
  pausedAt: number
}

interface FaqItem {
  id: string
  question: string
  answer: string
  createdAt: number
  source: 'manual' | 'learned'
}

interface AiVerdict {
  id: string
  createdAt: number
  leadId: string
  authorName: string
  authorUrl?: string
  postUrl?: string
  contentSnippet: string
  isJobSeeker: boolean
  pronoun?: string
  reason?: string
  message?: string
  accountUsername?: string
  outcome: 'rejected' | 'pending' | 'sent_dm' | 'sent_comment' | 'failed'
  note?: string
}

interface CareCandidate {
  id: string
  name: string
  phone?: string
  facebookUrl?: string
  channel: 'zalo' | 'messenger'
  stage: 'scheduled_interview' | 'considering' | 'working' | 'paused'
  targetDate?: string
  nextFollowUpAt: number
  followUpCount: number
  lastMessageSent?: string
  lastCareAt?: number
  lastError?: string
  notes?: string
  createdAt: number
}

export function AiAssistantPage() {
  const [config, setConfig] = useState<AiConfig>({
    provider: 'gemini',
    apiKey: '',
    backupApiKeys: [],
    modelName: 'gemini-3.5-flash-lite',
    customBaseUrl: '',
    systemPrompt: '',
    jobList: [],
    jobs: [],
    replyAccountId: '',
    outreachAccountId: 'rotate',
    autoReplyMessages: false,
    autoOutreachLeads: false,
    maxOutreachPerDay: 10,
    outreachDelayMinutes: 3,
    replyCheckIntervalMinutes: 30,
    activeHoursEnabled: true,
    activeStartHour: 8,
    activeEndHour: 21,
    browseAfterOutreachSeconds: 50,
    maxConcurrentOutreach: 1,
    telegramEnabled: false,
    telegramBotToken: '',
    telegramDefaultGroupId: '',
  outreachIntroOnly: true,
    outreachMode: 'dm_and_friend',
    outreachGreetingTemplate: 'Em chào {xung_ho} ạ, {xung_ho} đang tìm việc làm có phải không ạ?',
    outreachMaleGreetings: [
      'Em chào anh ạ, anh đang tìm việc làm có phải không ạ?',
      'Dạ chào anh, em thấy anh đang cần tìm việc làm phải không anh?',
      'Anh ơi, mình đang tìm việc làm ở khu vực nào thế ạ?',
      'Chào anh ạ, anh đang tìm công việc đi làm ngay đúng không ạ?',
      'Em chào anh, không biết anh đã tìm được công việc phù hợp chưa ạ?',
    ],
    outreachFemaleGreetings: [
      'Em chào chị ạ, chị đang tìm việc làm có phải không ạ?',
      'Dạ chào chị, em thấy chị đang cần tìm việc làm phải không chị?',
      'Chị ơi, mình đang tìm việc làm ở khu vực nào thế ạ?',
      'Chào chị ạ, chị đang tìm công việc đi làm ngay đúng không ạ?',
      'Em chào chị, không biết chị đã tìm được công việc phù hợp chưa ạ?',
    ],
    outreachCommentTemplates: [
      'Em chào {xung_ho} ạ, bên em đang có việc làm phù hợp, {xung_ho} check tin nhắn hoặc inbox cho em nhé!',
      'Dạ chào {xung_ho}, {xung_ho} đang cần tìm việc đi làm ngay thì nhắn tin riêng cho em trao đổi cụ thể ạ!',
      '{xung_ho} ơi bên mình đang tuyển đi làm luôn, {xung_ho} quan tâm nhắn tin cho mình nhé!',
      'Chào {xung_ho} ạ, nếu {xung_ho} chưa tìm được việc phù hợp thì inbox em gửi thông tin công việc chi tiết nhé ạ!',
      'Dạ {xung_ho} check tin nhắn chờ hoặc nhắn trực tiếp cho em để em tư vấn công việc cho mình nha!',
    ],
    autoAddFriendBeforeMessage: true,
  })

  const [activeSubTab, setActiveSubTab] = useState<'accounts' | 'jobs' | 'learning' | 'care'>('accounts')
  const [saveMessage, setSaveMessage] = useState<{ text: string; kind: 'success' | 'error' } | null>(null)
  const [fbAccounts, setFbAccounts] = useState<Array<{ id: string; username: string; displayName?: string; telegramGroupId?: string; status: string; proxy?: string; dmLimitedUntil?: number; isDmLimited?: boolean; unreadMessageCount?: number; dailyStats?: { outreachToday?: number } }>>([])
  const [aiLoginLoading, setAiLoginLoading] = useState(false)
  const [showImportBox, setShowImportBox] = useState(false)
  const [importText, setImportText] = useState('')
  const [importingAcc, setImportingAcc] = useState(false)
  const [proxyDrafts, setProxyDrafts] = useState<Record<string, string>>({})
  const [messengerPinDrafts, setMessengerPinDrafts] = useState<Record<string, string>>({})
  const [telegramGroupDrafts, setTelegramGroupDrafts] = useState<Record<string, string>>({})
  const [fetchingGroupsAccId, setFetchingGroupsAccId] = useState<string | null>(null)
  const [joinedGroupsModal, setJoinedGroupsModal] = useState<{ username: string; groupsText: string; count: number; copied: boolean } | null>(null)
  const [replyRunning, setReplyRunning] = useState(false)
  const [outreachRunning, setOutreachRunning] = useState(false)
  const aiAutoRunning = replyRunning || outreachRunning
  const [aiLogs, setAiLogs] = useState<Array<{ time: string; message: string }>>([])

  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([])
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([])
  const [telegramInfo, setTelegramInfo] = useState<{ running: boolean; enabled: boolean; hasToken: boolean; hasDefaultGroup: boolean; botUsername?: string; lastError?: string } | null>(null)
  const [testingTelegram, setTestingTelegram] = useState(false)
  const [pausedThreads, setPausedThreads] = useState<PausedThread[]>([])
  const [faqItems, setFaqItems] = useState<FaqItem[]>([])
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [saveFaqDrafts, setSaveFaqDrafts] = useState<Record<string, boolean>>({})
  const [sendingPendingId, setSendingPendingId] = useState<string | null>(null)
  const [newFaqQuestion, setNewFaqQuestion] = useState('')
  const [newFaqAnswer, setNewFaqAnswer] = useState('')

  const [careCandidates, setCareCandidates] = useState<CareCandidate[]>([])
  const [careRunning, setCareRunning] = useState(false)
  const [zaloQrLoading, setZaloQrLoading] = useState(false)
  const [careName, setCareName] = useState('')
  const [carePhone, setCarePhone] = useState('')
  const [careFbUrl, setCareFbUrl] = useState('')
  const [careChannel, setCareChannel] = useState<'zalo' | 'messenger'>('zalo')
  const [careStage, setCareStage] = useState<'scheduled_interview' | 'considering' | 'working'>('considering')
  const [careTargetDate, setCareTargetDate] = useState('')
  const [careNotes, setCareNotes] = useState('')
  const [verdicts, setVerdicts] = useState<AiVerdict[]>([])
  const [availableModels, setAvailableModels] = useState<Array<{ id: string; label: string }>>([])
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsStatus, setModelsStatus] = useState<{ text: string; ok: boolean } | null>(null)
  const [customModelMode, setCustomModelMode] = useState(false)
  const [testingConnection, setTestingConnection] = useState(false)
  const unreadCheckInFlight = useRef(false)
  const unreadCheckCancelled = useRef(false)

  const refreshAiAccounts = async () => {
    const accs = await window.electronAPI?.aiGetAccounts?.()
    if (Array.isArray(accs)) {
      setFbAccounts(accs)
      const drafts: Record<string, string> = {}
      const tgDrafts: Record<string, string> = {}
      accs.forEach((a) => {
        drafts[a.id] = a.proxy || ''
        tgDrafts[a.id] = a.telegramGroupId || ''
      })
      setProxyDrafts(drafts)
      setTelegramGroupDrafts(tgDrafts)
      const validIds = new Set(accs.map((a) => a.id))
      setConfig((prev) => ({
        ...prev,
        replyAccountId: prev.replyAccountId && !validIds.has(prev.replyAccountId) ? '' : prev.replyAccountId,
        outreachAccountId:
          prev.outreachAccountId && prev.outreachAccountId !== 'rotate' && !validIds.has(prev.outreachAccountId)
            ? 'rotate'
            : prev.outreachAccountId,
      }))
    }
  }

  const refreshUnreadCounts = async () => {
    if (unreadCheckInFlight.current) return
    unreadCheckInFlight.current = true
    try {
    const accs = await window.electronAPI?.aiGetAccounts?.()
    if (!Array.isArray(accs)) return
    const withCounts: any[] = []
    for (let index = 0; index < accs.length; index += 1) {
      if (unreadCheckCancelled.current) return
      const acc = accs[index]
      const result = await window.electronAPI?.aiGetUnreadMessageCount?.(acc.id)
      withCounts.push({ ...acc, unreadMessageCount: result?.count ?? 0 })
      setFbAccounts((current) => current.map((item) => item.id === acc.id ? { ...item, unreadMessageCount: result?.count ?? 0 } : item))
      if (index < accs.length - 1) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 180_000))
      }
    }
    } finally {
      unreadCheckInFlight.current = false
    }
  }

  const refreshLearningData = async () => {
    const [pending, paused, faqs, cares, inbox, tgInfo] = await Promise.all([
      window.electronAPI?.aiGetPendingQuestions?.(),
      window.electronAPI?.aiGetPausedThreads?.(),
      window.electronAPI?.aiGetFaqItems?.(),
      window.electronAPI?.aiGetCareCandidates?.(),
      window.electronAPI?.aiGetInboxItems?.(),
      window.electronAPI?.aiGetTelegramInfo?.(),
    ])
    if (Array.isArray(pending)) setPendingQuestions(pending.filter((p) => p.status === 'pending'))
    if (Array.isArray(paused)) setPausedThreads(paused)
    if (Array.isArray(faqs)) setFaqItems(faqs)
    if (Array.isArray(cares)) setCareCandidates(cares)
    if (Array.isArray(inbox)) setInboxItems(inbox)
    if (tgInfo) setTelegramInfo(tgInfo)
  }

  useEffect(() => {
    if (window.electronAPI?.aiGetConfig) {
      window.electronAPI.aiGetConfig().then((savedConfig: any) => {
        if (savedConfig) {
          let loadedJobs: string[] = []
          if (Array.isArray(savedConfig.jobList)) {
            loadedJobs = savedConfig.jobList
          } else if (savedConfig.jobsText && savedConfig.jobsText.trim()) {
            loadedJobs = [savedConfig.jobsText.trim()]
          }

          let structuredJobs: JobItem[] = []
          if (Array.isArray(savedConfig.jobs) && savedConfig.jobs.length > 0) {
            structuredJobs = savedConfig.jobs
          } else if (loadedJobs.length > 0) {
            structuredJobs = loadedJobs.map((raw, idx) => ({
              id: `job_legacy_${idx}_${Date.now()}`,
              title: `Công việc #${idx + 1}`,
              description: raw,
              status: 'active',
            }))
          }

          const nextCfg: AiConfig = {
            provider: savedConfig.provider || 'gemini',
            apiKey: savedConfig.apiKey || '',
            backupApiKeys: Array.isArray(savedConfig.backupApiKeys) ? savedConfig.backupApiKeys : [],
            modelName: savedConfig.modelName || 'gemini-3.5-flash-lite',
            customBaseUrl: savedConfig.customBaseUrl || '',
            systemPrompt: savedConfig.systemPrompt || '',
            jobList: loadedJobs,
            jobs: structuredJobs,
            replyAccountId: savedConfig.replyAccountId || '',
            outreachAccountId: savedConfig.outreachAccountId || 'rotate',
            autoReplyMessages: Boolean(savedConfig.autoReplyMessages),
            autoOutreachLeads: Boolean(savedConfig.autoOutreachLeads),
            maxOutreachPerDay: savedConfig.maxOutreachPerDay ?? 10,
            outreachDelayMinutes: savedConfig.outreachDelayMinutes ?? 3,
            replyCheckIntervalMinutes: savedConfig.replyCheckIntervalMinutes ?? 30,
            activeHoursEnabled: savedConfig.activeHoursEnabled ?? true,
            activeStartHour: savedConfig.activeStartHour ?? 8,
            activeEndHour: savedConfig.activeEndHour ?? 21,
            browseAfterOutreachSeconds: savedConfig.browseAfterOutreachSeconds ?? 50,
            maxConcurrentOutreach: savedConfig.maxConcurrentOutreach ?? 1,
            telegramEnabled: Boolean(savedConfig.telegramEnabled),
            telegramBotToken: savedConfig.telegramBotToken || '',
            telegramDefaultGroupId: savedConfig.telegramDefaultGroupId || '',
            pauseReplyMessage: savedConfig.pauseReplyMessage || '',
            outreachIntroOnly: savedConfig.outreachIntroOnly ?? true,
            outreachMode: savedConfig.outreachMode || 'dm_and_friend',
            outreachGreetingTemplate:
              savedConfig.outreachGreetingTemplate || 'Em chào {xung_ho} ạ, {xung_ho} đang tìm việc làm có phải không ạ?',
            outreachMaleGreetings:
              Array.isArray(savedConfig.outreachMaleGreetings) && savedConfig.outreachMaleGreetings.length === 5
                ? savedConfig.outreachMaleGreetings
                : [
                    'Em chào anh ạ, anh đang tìm việc làm có phải không ạ?',
                    'Dạ chào anh, em thấy anh đang cần tìm việc làm phải không anh?',
                    'Anh ơi, mình đang tìm việc làm ở khu vực nào thế ạ?',
                    'Chào anh ạ, anh đang tìm công việc đi làm ngay đúng không ạ?',
                    'Em chào anh, không biết anh đã tìm được công việc phù hợp chưa ạ?',
                  ],
            outreachFemaleGreetings:
              Array.isArray(savedConfig.outreachFemaleGreetings) && savedConfig.outreachFemaleGreetings.length === 5
                ? savedConfig.outreachFemaleGreetings
                : [
                    'Em chào chị ạ, chị đang tìm việc làm có phải không ạ?',
                    'Dạ chào chị, em thấy chị đang cần tìm việc làm phải không chị?',
                    'Chị ơi, mình đang tìm việc làm ở khu vực nào thế ạ?',
                    'Chào chị ạ, chị đang tìm công việc đi làm ngay đúng không ạ?',
                    'Em chào chị, không biết chị đã tìm được công việc phù hợp chưa ạ?',
                  ],
            outreachCommentTemplates:
              Array.isArray(savedConfig.outreachCommentTemplates) && savedConfig.outreachCommentTemplates.length === 5
                ? savedConfig.outreachCommentTemplates
                : [
                    'Em chào {xung_ho} ạ, bên em đang có việc làm phù hợp, {xung_ho} check tin nhắn hoặc inbox cho em nhé!',
                    'Dạ chào {xung_ho}, {xung_ho} đang cần tìm việc đi làm ngay thì nhắn tin riêng cho em trao đổi cụ thể ạ!',
                    '{xung_ho} ơi bên mình đang tuyển đi làm luôn, {xung_ho} quan tâm nhắn tin cho mình nhé!',
                    'Chào {xung_ho} ạ, nếu {xung_ho} chưa tìm được việc phù hợp thì inbox em gửi thông tin công việc chi tiết nhé ạ!',
                    'Dạ {xung_ho} check tin nhắn chờ hoặc nhắn trực tiếp cho em để em tư vấn công việc cho mình nha!',
                  ],
            autoAddFriendBeforeMessage: savedConfig.autoAddFriendBeforeMessage ?? true,
            driveBackupDir: savedConfig.driveBackupDir || '',
            lastBackupAt: savedConfig.lastBackupAt,
          }
          setConfig(nextCfg)
          if (nextCfg.apiKey?.trim() || nextCfg.customBaseUrl?.trim()) {
            void window.electronAPI?.aiListModels?.(nextCfg).then((mRes) => {
              if (mRes?.success && mRes.models.length > 0) {
                setAvailableModels(mRes.models)
              }
            })
          }
        }
      })
    }

    void window.electronAPI?.aiGetAccounts?.().then((accs) => {
      if (Array.isArray(accs)) {
        setFbAccounts(accs)
        const drafts: Record<string, string> = {}
        accs.forEach((a) => { drafts[a.id] = a.proxy || '' })
        setProxyDrafts(drafts)
      }
    })
    void window.electronAPI?.aiGetAutomationStatus?.().then((s) => {
      if (s) {
        setReplyRunning(Boolean(s.replyRunning ?? s.running))
        setOutreachRunning(Boolean(s.outreachRunning ?? s.running))
        if (Array.isArray(s.logs) && s.logs.length > 0) {
          setAiLogs(s.logs)
        }
      }
    })
    void refreshLearningData()

    const onAiStatus = (s: { running?: boolean; replyRunning?: boolean; outreachRunning?: boolean; autoReplyMessages?: boolean }) => {
      if (s?.replyRunning !== undefined) setReplyRunning(Boolean(s.replyRunning))
      else if (s?.running !== undefined) setReplyRunning(Boolean(s.running))
      if (s?.outreachRunning !== undefined) setOutreachRunning(Boolean(s.outreachRunning))
      else if (s?.running !== undefined) setOutreachRunning(Boolean(s.running))
      if (s?.autoReplyMessages !== undefined) {
        const nextAuto = Boolean(s.autoReplyMessages)
        setConfig((prev) => (prev.autoReplyMessages === nextAuto ? prev : { ...prev, autoReplyMessages: nextAuto }))
      }
    }
    const onAiLog = (entry: { time: string; message: string }) => {
      if (!entry?.message) return
      setAiLogs((prev) => {
        if (prev[0]?.time === entry.time && prev[0]?.message === entry.message) return prev
        return [entry, ...prev].slice(0, 80)
      })
    }
    const onAiDataUpdated = () => {
      void refreshLearningData()
      void refreshAiAccounts()
    }
    const onAiVerdict = (v: AiVerdict) => {
      if (!v?.id) return
      setVerdicts((prev) => {
        const idx = prev.findIndex((x) => x.id === v.id)
        if (idx === -1) return [v, ...prev].slice(0, 200)
        const next = [...prev]
        next[idx] = v
        return next
      })
    }
    void window.electronAPI?.aiGetVerdicts?.().then((list) => {
      if (Array.isArray(list)) setVerdicts(list)
    })
    let unreadTimer = 0
    const scheduleUnreadRefresh = () => {
      const delayMs = (25 + Math.floor(Math.random() * 6)) * 60_000 // 25–30 phút/lần
      unreadTimer = window.setTimeout(async () => {
        await refreshUnreadCounts()
        if (!unreadCheckCancelled.current) scheduleUnreadRefresh()
      }, delayMs)
    }
    scheduleUnreadRefresh()
    window.electronAPI?.on?.('ai:status', onAiStatus)
    window.electronAPI?.on?.('ai:log', onAiLog)
    window.electronAPI?.on?.('ai:data_updated', onAiDataUpdated)
    window.electronAPI?.on?.('ai:verdict', onAiVerdict)
    return () => {
      unreadCheckCancelled.current = true
      window.clearTimeout(unreadTimer)
      window.electronAPI?.off?.('ai:status', onAiStatus)
      window.electronAPI?.off?.('ai:log', onAiLog)
      window.electronAPI?.off?.('ai:data_updated', onAiDataUpdated)
      window.electronAPI?.off?.('ai:verdict', onAiVerdict)
    }
  }, [])

  const handleAiLoginAccount = async () => {
    if (aiLoginLoading) return
    setAiLoginLoading(true)
    try {
      const res = await window.electronAPI?.aiLoginAccount?.()
      if (res?.success) {
        await refreshAiAccounts()
        setSaveMessage({ text: `Đã thêm tài khoản chính: ${res.account?.username || 'Facebook'}`, kind: 'success' })
      } else if (res?.error) {
        setSaveMessage({ text: res.error, kind: 'error' })
      }
    } catch (e: any) {
      setSaveMessage({ text: e?.message || 'Lỗi khi đăng nhập tài khoản chính', kind: 'error' })
    } finally {
      setAiLoginLoading(false)
      setTimeout(() => setSaveMessage(null), 3500)
    }
  }

  const handleAiImportAccount = async () => {
    if (importingAcc) return
    setImportingAcc(true)
    try {
      const res = await window.electronAPI?.aiImportAccount?.(importText)
      if (res?.success) {
        setImportText('')
        setShowImportBox(false)
        await refreshAiAccounts()
        setSaveMessage({ text: `Đã nhập thành công ${res.added} tài khoản vào kho AI!`, kind: 'success' })
      } else {
        setSaveMessage({ text: res?.error || 'Không nhập được tài khoản từ chuỗi này', kind: 'error' })
      }
      setTimeout(() => setSaveMessage(null), 4000)
    } finally {
      setImportingAcc(false)
    }
  }

  const handleAiOpenBrowser = async (id: string) => {
    const res = await window.electronAPI?.aiOpenAccountBrowser?.(id)
    if (res && !res.success && res.error) {
      setSaveMessage({ text: res.error, kind: 'error' })
      setTimeout(() => setSaveMessage(null), 4000)
      return
    }
    await refreshAiAccounts()
  }

  const handleAiDebugMessenger = async (id: string) => {
    const res = await window.electronAPI?.aiDebugOpenMessenger?.(id)
    if (res && !res.success && res.error) {
      setSaveMessage({ text: res.error, kind: 'error' })
      setTimeout(() => setSaveMessage(null), 4000)
    } else if (res?.success) {
      setFbAccounts((current) => current.map((item) => item.id === id ? { ...item, unreadMessageCount: res.unreadCount ?? 0 } : item))
      setSaveMessage({ text: `Đã kiểm tra Messenger: ${res.unreadCount ?? 0} cuộc trò chuyện chưa đọc`, kind: 'success' })
      setTimeout(() => setSaveMessage(null), 4000)
    }
  }

  const handleAiSaveProxy = async (id: string) => {
    const proxy = (proxyDrafts[id] || '').trim()
    await window.electronAPI?.aiUpdateAccountProxy?.(id, proxy)
    await refreshAiAccounts()
    setSaveMessage({ text: 'Đã cập nhật proxy riêng cho tài khoản chính!', kind: 'success' })
    setTimeout(() => setSaveMessage(null), 2500)
  }

  const handleAiSaveMessengerPin = async (id: string) => {
    const pin = (messengerPinDrafts[id] || '').trim()
    if (pin && !/^\d{6}$/.test(pin)) {
      setSaveMessage({ text: 'PIN Messenger phải gồm đúng 6 chữ số.', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 3000)
      return
    }
    await window.electronAPI?.aiUpdateMessengerPin?.(id, pin)
    setSaveMessage({ text: pin ? 'Đã lưu PIN Messenger riêng cho tài khoản.' : 'Đã xoá PIN Messenger của tài khoản.', kind: 'success' })
    setTimeout(() => setSaveMessage(null), 2500)
  }

  const handleAiRemoveAccount = async (id: string, username: string) => {
    if (!confirm(`Xoá tài khoản chính "${username}" khỏi Trợ Lý AI? (Không ảnh hưởng tới tab Tài khoản)`)) return
    await window.electronAPI?.aiRemoveAccount?.(id)
    await refreshAiAccounts()
  }

  const handleReplyPending = async (item: PendingQuestion) => {
    const answer = (replyDrafts[item.id] || '').trim()
    if (!answer) {
      setSaveMessage({ text: 'Vui lòng nhập nội dung trả lời trước khi gửi!', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 3000)
      return
    }
    setSendingPendingId(item.id)
    try {
      const saveAsFaq = saveFaqDrafts[item.id] ?? true
      const res = await window.electronAPI?.aiReplyPendingQuestion?.({ id: item.id, answer, saveAsFaq })
      if (res?.success) {
        setReplyDrafts((prev) => {
          const next = { ...prev }
          delete next[item.id]
          return next
        })
        await refreshLearningData()
        setSaveMessage({
          text: `Đã gửi trả lời tới ${item.candidateName}${saveAsFaq ? ' & lưu vào Kho FAQ tự học!' : '!'}`,
          kind: 'success',
        })
      } else {
        setSaveMessage({ text: res?.error || 'Không gửi được tin nhắn trả lời.', kind: 'error' })
      }
    } finally {
      setSendingPendingId(null)
      setTimeout(() => setSaveMessage(null), 3500)
    }
  }

  const handleDismissPending = async (id: string) => {
    await window.electronAPI?.aiDismissPendingQuestion?.(id)
    await refreshLearningData()
  }

  const handleResumeThread = async (threadKey: string) => {
    await window.electronAPI?.aiResumeThread?.(threadKey)
    await refreshLearningData()
    setSaveMessage({ text: 'Đã bật lại quyền AI tự động trả lời cho cuộc trò chuyện này.', kind: 'success' })
    setTimeout(() => setSaveMessage(null), 3000)
  }

  const handleAddFaq = async () => {
    if (!newFaqQuestion.trim() || !newFaqAnswer.trim()) return
    await window.electronAPI?.aiAddFaqItem?.({ question: newFaqQuestion.trim(), answer: newFaqAnswer.trim() })
    setNewFaqQuestion('')
    setNewFaqAnswer('')
    await refreshLearningData()
  }

  const handleRemoveFaq = async (id: string) => {
    await window.electronAPI?.aiRemoveFaqItem?.(id)
    await refreshLearningData()
  }

  const handleSelectDriveFolder = async () => {
    const res = await window.electronAPI?.aiSelectBackupFolder?.()
    if (res && !res.canceled && res.dir) {
      setConfig((prev) => ({ ...prev, driveBackupDir: res.dir, lastBackupAt: Date.now() }))
      setSaveMessage({
        text: res.backupRes?.success
          ? `Đã chọn thư mục sao lưu: ${res.dir}`
          : `Đã chọn thư mục nhưng sao lưu lỗi: ${res.backupRes?.error}`,
        kind: res.backupRes?.success ? 'success' : 'error',
      })
      setTimeout(() => setSaveMessage(null), 4000)
    }
  }

  const handleAddCareCandidate = async () => {
    if (!careName.trim()) {
      setSaveMessage({ text: 'Vui lòng nhập tên ứng viên!', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 3000)
      return
    }
    if (careChannel === 'zalo' && !carePhone.trim()) {
      setSaveMessage({ text: 'Kênh Zalo cần có SĐT để tìm và nhắn tin!', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 3000)
      return
    }
    if (careChannel === 'messenger' && !careFbUrl.trim()) {
      setSaveMessage({ text: 'Kênh Messenger cần có link Facebook hoặc đoạn chat!', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 3000)
      return
    }
    await window.electronAPI?.aiAddCareCandidate?.({
      name: careName.trim(),
      phone: carePhone.trim(),
      facebookUrl: careFbUrl.trim(),
      channel: careChannel,
      stage: careStage,
      targetDate: careTargetDate || undefined,
      notes: careNotes.trim(),
    })
    setCareName('')
    setCarePhone('')
    setCareFbUrl('')
    setCareTargetDate('')
    setCareNotes('')
    await refreshLearningData()
    setSaveMessage({ text: 'Đã thêm ứng viên vào lịch chăm sóc!', kind: 'success' })
    setTimeout(() => setSaveMessage(null), 3000)
  }

  const handleOpenZaloQr = async () => {
    setZaloQrLoading(true)
    try {
      const res = await window.electronAPI?.aiOpenZaloQr?.()
      if (res && !res.success && res.error) {
        setSaveMessage({ text: res.error, kind: 'error' })
      } else {
        setSaveMessage({ text: 'Đã lưu phiên Zalo Web!', kind: 'success' })
      }
      setTimeout(() => setSaveMessage(null), 3500)
    } finally {
      setZaloQrLoading(false)
    }
  }

  const handleRunCareNow = async () => {
    setCareRunning(true)
    try {
      const res = await window.electronAPI?.aiRunCareNow?.()
      await refreshLearningData()
      if (res?.success) {
        setSaveMessage({
          text: `Hoàn tất gửi chăm sóc: thành công ${res.sentCount}, lỗi ${res.failedCount}.`,
          kind: res.failedCount > 0 && res.sentCount === 0 ? 'error' : 'success',
        })
      } else if (res?.error) {
        setSaveMessage({ text: res.error, kind: 'error' })
      }
      setTimeout(() => setSaveMessage(null), 4000)
    } finally {
      setCareRunning(false)
    }
  }

  const handleSendCareOne = async (id: string) => {
    setCareRunning(true)
    try {
      const res = await window.electronAPI?.aiSendCareOne?.(id)
      await refreshLearningData()
      if (res?.success) {
        setSaveMessage({
          text: res.sentCount > 0 ? 'Đã gửi 1 câu hỏi thăm tới ứng viên!' : 'Gửi thất bại, xem chi tiết lỗi trên thẻ ứng viên.',
          kind: res.sentCount > 0 ? 'success' : 'error',
        })
      } else if (res?.error) {
        setSaveMessage({ text: res.error, kind: 'error' })
      }
      setTimeout(() => setSaveMessage(null), 3500)
    } finally {
      setCareRunning(false)
    }
  }

  const handleToggleCarePause = async (c: CareCandidate) => {
    const nextStage = c.stage === 'paused' ? 'considering' : 'paused'
    await window.electronAPI?.aiUpdateCareCandidate?.(c.id, { stage: nextStage })
    await refreshLearningData()
  }

  const handleRemoveCareCandidate = async (id: string) => {
    await window.electronAPI?.aiRemoveCareCandidate?.(id)
    await refreshLearningData()
  }

  const getFallbackModels = (provider?: string): Array<{ id: string; label: string }> => {
    if (provider === 'openai') {
      return [
        { id: 'gpt-4o-mini', label: 'gpt-4o-mini (Nhanh, rẻ)' },
        { id: 'gpt-4o', label: 'gpt-4o' },
        { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' },
      ]
    }
    if (provider === 'custom') {
      return [
        { id: 'qwen2.5:7b', label: 'qwen2.5:7b' },
        { id: 'qwen2.5:14b', label: 'qwen2.5:14b' },
        { id: 'llama3.1:8b', label: 'llama3.1:8b' },
      ]
    }
    return [
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (gemini-3.5-flash-lite)' },
      { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash (gemini-3.5-flash)' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (gemini-2.5-flash)' },
    ]
  }

  const handleTestConnection = async () => {
    setTestingConnection(true)
    setModelsStatus(null)
    try {
      const res = await window.electronAPI?.aiTestConnection?.(config)
      if (res?.success) {
        if (res.usedModel && res.usedModel !== config.modelName) {
          setConfig((prev) => ({ ...prev, modelName: res.usedModel as string }))
          setModelsStatus({
            text: `✅ Model cũ không khả dụng — đã tự chuyển sang "${res.usedModel}" và hoạt động tốt. Bấm Lưu cấu hình để giữ lại.`,
            ok: true,
          })
        } else {
          setModelsStatus({ text: `✅ Kết nối AI thành công (model: ${res.usedModel || config.modelName}).`, ok: true })
        }
      } else {
        setModelsStatus({ text: `❌ ${res?.error || 'Không kết nối được AI.'}`, ok: false })
      }
    } finally {
      setTestingConnection(false)
    }
  }

  const handleFetchModels = async (overrideCfg?: AiConfig) => {
    const targetCfg = overrideCfg || config
    setModelsLoading(true)
    setModelsStatus(null)
    try {
      const res = await window.electronAPI?.aiListModels?.(targetCfg)
      if (res?.success && res.models.length > 0) {
        setAvailableModels(res.models)
        const currentExists = res.models.some((m) => m.id === targetCfg.modelName)
        if (!currentExists) {
          const preferred =
            res.models.find((m) => m.id.includes('3.5-flash-lite')) ||
            res.models.find((m) => m.id.includes('3.5-flash')) ||
            res.models.find((m) => m.id.includes('flash') || m.id.includes('gpt-4o-mini')) ||
            res.models[0]
          setConfig((prev) => ({ ...prev, modelName: preferred.id }))
        }
        setCustomModelMode(false)
        setModelsStatus({ text: `✅ Kết nối thành công — tìm thấy ${res.models.length} model từ API.`, ok: true })
      } else {
        setModelsStatus({ text: `❌ ${res?.error || 'Không lấy được danh sách model từ API.'}`, ok: false })
      }
    } finally {
      setModelsLoading(false)
    }
  }

  const handleRunBackupNow = async () => {
    const res = await window.electronAPI?.aiRunDriveBackupNow?.()
    if (res?.success) {
      setConfig((prev) => ({ ...prev, lastBackupAt: Date.now() }))
      setSaveMessage({ text: 'Đã sao lưu dữ liệu AI ra thư mục Google Drive!', kind: 'success' })
    } else {
      setSaveMessage({ text: res?.error || 'Sao lưu thất bại', kind: 'error' })
    }
    setTimeout(() => setSaveMessage(null), 3500)
  }

  const handleExportBackup = async () => {
    const res = await window.electronAPI?.aiExportBackupFile?.()
    if (res && !res.canceled) {
      setSaveMessage({
        text: res.success ? 'Đã xuất file Backup Trợ Lý AI!' : res.error || 'Lỗi xuất file',
        kind: res.success ? 'success' : 'error',
      })
      setTimeout(() => setSaveMessage(null), 3500)
    }
  }

  const handleImportBackup = async () => {
    const res = await window.electronAPI?.aiImportBackupFile?.()
    if (res && !res.canceled) {
      if (res.success) {
        const saved = await window.electronAPI?.aiGetConfig?.()
        if (saved) setConfig((prev) => ({ ...prev, ...saved }))
        await refreshLearningData()
        setSaveMessage({ text: 'Đã khôi phục dữ liệu AI từ file Backup thành công!', kind: 'success' })
      } else {
        setSaveMessage({ text: res.error || 'Lỗi khôi phục file Backup', kind: 'error' })
      }
      setTimeout(() => setSaveMessage(null), 4000)
    }
  }

  const formatJobItemToText = (job: JobItem): string => {
    const lines: string[] = []
    if (job.title?.trim()) lines.push(`- Vị trí / Nhà máy: ${job.title.trim()}`)
    if (job.location?.trim()) lines.push(`- Khu vực / Địa chỉ: ${job.location.trim()}`)
    if (job.salary?.trim()) lines.push(`- Mức lương & Phụ cấp: ${job.salary.trim()}`)
    if (job.bonus?.trim()) lines.push(`- Tiền thưởng & Điều kiện nhận: ${job.bonus.trim()}`)
    if (job.paydayPolicy?.trim()) lines.push(`- Ngày trả lương & Ứng lương: ${job.paydayPolicy.trim()}`)
    if (job.workingHours?.trim()) lines.push(`- Ca làm & Tăng ca: ${job.workingHours.trim()}`)
    if (job.meals?.trim()) lines.push(`- Ăn ca: ${job.meals.trim()}`)
    if (job.housing?.trim()) lines.push(`- Nhà trọ / Ký túc xá: ${job.housing.trim()}`)
    if (job.shuttle?.trim()) lines.push(`- Xe đưa đón: ${job.shuttle.trim()}`)
    if (job.ageGender?.trim()) lines.push(`- Độ tuổi & Giới tính: ${job.ageGender.trim()}`)
    if (job.requirements?.trim()) lines.push(`- Hồ sơ, Bằng cấp, Xăm & Sức khoẻ: ${job.requirements.trim()}`)
    if (job.interviewSchedule?.trim()) lines.push(`- Lịch phỏng vấn & Nhận việc: ${job.interviewSchedule.trim()}`)
    if (job.description?.trim()) lines.push(`- Mô tả thêm & Lưu ý: ${job.description.trim()}`)
    if (job.contactInfo?.trim()) lines.push(`- Hotline / Zalo liên hệ: ${job.contactInfo.trim()}`)
    return lines.join('\n')
  }

  const buildSyncedConfig = (cfg: AiConfig): AiConfig => {
    const structured = cfg.jobs || []
    const activeTexts = structured
      .filter((j) => j.status !== 'paused')
      .map(formatJobItemToText)
      .filter((t) => t.trim().length > 0)
    return {
      ...cfg,
      jobs: structured,
      jobList: activeTexts.length > 0 || structured.length > 0 ? activeTexts : cfg.jobList || [],
    }
  }

  const handleSaveConfig = async (newConfig?: AiConfig) => {
    const configToSave = buildSyncedConfig(newConfig || config)
    setConfig(configToSave)
    try {
      const res = await window.electronAPI.aiSaveConfig(configToSave)
      if (res?.success) {
        setSaveMessage({ text: 'Đã lưu cấu hình Trợ Lý AI thành công!', kind: 'success' })
      } else {
        setSaveMessage({ text: res?.error || 'Lỗi khi lưu cấu hình AI', kind: 'error' })
      }
    } catch (e: any) {
      setSaveMessage({ text: e.message || 'Lỗi kết nối', kind: 'error' })
    }
    setTimeout(() => setSaveMessage(null), 3000)
  }

  const handleToggleAutoReply = async (enabled: boolean) => {
    const synced = buildSyncedConfig({ ...config, autoReplyMessages: enabled })
    if (enabled) {
      const provider = synced.provider || 'gemini'
      if ((provider === 'gemini' || provider === 'openai') && !synced.apiKey?.trim()) {
        setSaveMessage({ text: 'Chưa nhập API Key! Hãy nhập Gemini/OpenAI API Key ở phần cấu hình AI trước khi bật tự trả lời.', kind: 'error' })
        setTimeout(() => setSaveMessage(null), 4500)
        return
      }
      if (provider === 'custom' && !synced.customBaseUrl?.trim()) {
        setSaveMessage({ text: 'Chưa nhập URL Server AI tự host!', kind: 'error' })
        setTimeout(() => setSaveMessage(null), 4000)
        return
      }
      const hasJobs = (synced.jobList || []).some((j) => j.trim().length > 0) || Boolean(synced.jobsText?.trim())
      if (!hasJobs && faqItems.length === 0) {
        setSaveMessage({ text: 'Cần có ít nhất 1 công việc đang tuyển hoặc 1 mẫu FAQ để AI tự trả lời!', kind: 'error' })
        setTimeout(() => setSaveMessage(null), 4500)
        return
      }
    }
    setConfig(synced)
    await window.electronAPI?.aiSaveConfig?.(synced)
    setSaveMessage({
      text: enabled
        ? 'Đã BẬT AI tự động trả lời tin nhắn ứng viên!'
        : 'Đã TẮT AI tự trả lời (chỉ trực & báo tin mới về App/Telegram).',
      kind: 'success',
    })
    setTimeout(() => setSaveMessage(null), 3500)
  }

  const handleToggleReply = async () => {
    if (replyRunning) {
      await window.electronAPI?.aiStopReply?.()
      setReplyRunning(false)
      return
    }
    if (!window.electronAPI?.aiStartReply) {
      setSaveMessage({ text: 'API Trực Messenger chưa được nạp. Vui lòng tắt app mở lại!', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 4000)
      return
    }
    const synced = buildSyncedConfig(config)
    setConfig(synced)
    await window.electronAPI.aiSaveConfig(synced)
    const res = await window.electronAPI.aiStartReply()
    if (res?.success) {
      setReplyRunning(true)
      setSaveMessage({
        text: synced.autoReplyMessages
          ? 'Đã bật AI Trực & Tự Động Trả Lời Messenger!'
          : 'Đã bật Trực Messenger (chỉ báo tin mới, AI đang tắt tự trả lời).',
        kind: 'success',
      })
      setTimeout(() => setSaveMessage(null), 3500)
    } else {
      setSaveMessage({ text: res?.error || 'Không thể bật AI Trực Messenger', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 5000)
    }
  }

  const handleToggleOutreach = async () => {
    if (outreachRunning) {
      await window.electronAPI?.aiStopOutreach?.()
      setOutreachRunning(false)
      return
    }
    if (!window.electronAPI?.aiStartOutreach) {
      setSaveMessage({ text: 'API Tìm & Nhắn UV chưa được nạp. Vui lòng tắt app mở lại!', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 4000)
      return
    }
    const synced = buildSyncedConfig({ ...config, autoOutreachLeads: true })
    setConfig(synced)
    await window.electronAPI.aiSaveConfig(synced)
    const res = await window.electronAPI.aiStartOutreach()
    if (res?.success) {
      setOutreachRunning(true)
      setSaveMessage({ text: 'Đã bật AI Tìm & Nhắn Tin Ứng Viên Mới!', kind: 'success' })
      setTimeout(() => setSaveMessage(null), 3000)
    } else {
      setSaveMessage({ text: res?.error || 'Không thể bật AI Tìm & Nhắn UV', kind: 'error' })
      setTimeout(() => setSaveMessage(null), 5000)
    }
  }

  // Quản lý danh sách mô tả công việc có cấu trúc
  const handleJobFieldChange = (id: string, patch: Partial<JobItem>) => {
    const updated = (config.jobs || []).map((j) => (j.id === id ? { ...j, ...patch } : j))
    setConfig({ ...config, jobs: updated })
  }

  const handleAddJobSlot = () => {
    const newJob: JobItem = {
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: '',
      location: '',
      salary: '',
      bonus: '',
      paydayPolicy: '',
      workingHours: '',
      meals: '',
      housing: '',
      shuttle: '',
      ageGender: '',
      requirements: '',
      interviewSchedule: '',
      description: '',
      contactInfo: '',
      status: 'active',
    }
    setConfig({ ...config, jobs: [...(config.jobs || []), newJob] })
  }

  const handleDuplicateJobSlot = (job: JobItem) => {
    const copy: JobItem = {
      ...job,
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: job.title ? `${job.title} (Bản sao)` : '',
    }
    setConfig({ ...config, jobs: [...(config.jobs || []), copy] })
  }

  const handleDeleteJobSlot = (id: string) => {
    const updated = (config.jobs || []).filter((j) => j.id !== id)
    setConfig({ ...config, jobs: updated })
  }

  return (
    <div className="ai-page-root">
      {/* Header */}
      <div className="ai-header">
        <div className="ai-title-wrap">
          <h2>🧠 Trợ Lý AI Tuyển Dụng & Bình Luận</h2>
          <p className="ai-desc">
            Tự động đọc bài viết tìm việc của ứng viên trên nhóm Facebook, đối chiếu danh sách các công việc và tạo câu bình luận gợi ý thông minh, tự nhiên.
          </p>
        </div>
      </div>

      {saveMessage && (
        <div className={`ai-alert ${saveMessage.kind}`}>
          {saveMessage.kind === 'success' ? '✅' : '❌'} {saveMessage.text}
        </div>
      )}

      {/* Tabs */}
      <div className="ai-tabs-nav">
        <button
          className={`ai-tab-btn ${activeSubTab === 'accounts' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('accounts')}
        >
          🤖 Tài khoản &amp; Tự động {aiAutoRunning ? '🟢' : ''}
        </button>
        <button
          className={`ai-tab-btn ${activeSubTab === 'jobs' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('jobs')}
        >
          📋 Danh sách công việc ({(config.jobs || []).filter((j) => j.status !== 'paused').length}/{(config.jobs || []).length})
        </button>
        <button
          className={`ai-tab-btn ${activeSubTab === 'learning' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('learning')}
        >
          🧠 Chờ Chủ &amp; Kho FAQ {pendingQuestions.length > 0 ? `(${pendingQuestions.length})` : ''}
        </button>
        <button
          className={`ai-tab-btn ${activeSubTab === 'care' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('care')}
        >
          📅 Chăm sóc UV ({careCandidates.filter((c) => c.stage !== 'paused').length})
        </button>
      </div>

      {/* SUBTAB 1: DANH SÁCH MÔ TẢ CÔNG VIỆC CÓ CẤU TRÚC */}
      {activeSubTab === 'jobs' && (
        <div className="ai-content-section">
          <div className="ai-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
              <div>
                <h3 style={{ margin: 0 }}>📋 Danh sách mô tả công việc tuyển dụng</h3>
                <p className="ai-hint" style={{ margin: '4px 0 6px 0' }}>
                  Điền rõ từng mục để AI tư vấn chính xác lương, thưởng, ca làm và lịch phỏng vấn cho ứng viên. Chỉ các công việc <strong>🟢 Đang tuyển</strong> mới được AI đem đi giới thiệu.
                </p>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', fontSize: '12px' }}>
                  <span style={{ padding: '2px 10px', borderRadius: '999px', background: '#f1f5f9', color: '#334155', fontWeight: 600 }}>
                    Tổng: {(config.jobs || []).length} việc
                  </span>
                  <span style={{ padding: '2px 10px', borderRadius: '999px', background: '#dcfce7', color: '#166534', fontWeight: 600 }}>
                    🟢 Đang tuyển: {(config.jobs || []).filter((j) => j.status !== 'paused').length}
                  </span>
                  <span style={{ padding: '2px 10px', borderRadius: '999px', background: '#fef3c7', color: '#92400e', fontWeight: 600 }}>
                    ⏸️ Tạm ngưng: {(config.jobs || []).filter((j) => j.status === 'paused').length}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="ai-btn-primary"
                style={{ margin: 0 }}
                onClick={handleAddJobSlot}
              >
                ➕ Thêm công việc mới
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {(config.jobs || []).map((job, index) => {
                const isPaused = job.status === 'paused'
                return (
                  <div
                    key={job.id}
                    style={{
                      border: isPaused ? '1px solid #e2e8f0' : '1px solid #cbd5e1',
                      borderLeft: isPaused ? '4px solid #94a3b8' : '4px solid #0284c7',
                      borderRadius: '10px',
                      padding: '16px',
                      background: '#ffffff',
                      opacity: isPaused ? 0.78 : 1,
                      boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px', paddingBottom: '10px', borderBottom: '1px solid #f1f5f9' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '12px', fontWeight: 700, padding: '3px 9px', borderRadius: '6px', background: '#e0f2fe', color: '#0369a1' }}>
                          #{index + 1}
                        </span>
                        <strong style={{ fontSize: '15px', color: '#0f172a' }}>
                          {job.title?.trim() || `Công việc chưa đặt tên #${index + 1}`}
                        </strong>
                        <button
                          type="button"
                          onClick={() => handleJobFieldChange(job.id, { status: isPaused ? 'active' : 'paused' })}
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            padding: '3px 10px',
                            borderRadius: '999px',
                            border: 'none',
                            cursor: 'pointer',
                            background: isPaused ? '#fef3c7' : '#dcfce7',
                            color: isPaused ? '#92400e' : '#166534',
                          }}
                          title="Bấm để chuyển giữa Đang tuyển và Tạm ngưng"
                        >
                          {isPaused ? '⏸️ Tạm ngưng' : '🟢 Đang tuyển'}
                        </button>
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          className="ai-btn-secondary"
                          style={{ padding: '5px 10px', fontSize: '12px' }}
                          onClick={() => handleDuplicateJobSlot(job)}
                          title="Nhân bản công việc này"
                        >
                          📋 Nhân bản
                        </button>
                        <button
                          type="button"
                          className="ai-btn-delete"
                          style={{ padding: '5px 10px', fontSize: '12px' }}
                          onClick={() => handleDeleteJobSlot(job.id)}
                          title="Xóa công việc này"
                        >
                          🗑 Xóa
                        </button>
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          💼 Tên công việc / Nhà máy
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Công nhân lắp ráp điện tử - KCN Đồng Văn"
                          value={job.title || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { title: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          📍 Khu vực / Địa chỉ cụ thể
                        </label>
                        <input
                          type="text"
                          placeholder="vd: KCN Đồng Văn I, II, III - Duy Tiên, Hà Nam"
                          value={job.location || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { location: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          💰 Mức lương &amp; Phụ cấp
                        </label>
                        <input
                          type="text"
                          placeholder="vd: 9 - 13 triệu/tháng (LCB 5tr + chuyên cần 500k + tăng ca)"
                          value={job.salary || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { salary: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          🎁 Tiền thưởng &amp; Điều kiện nhận thưởng
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Thưởng nóng 1 triệu (làm đủ 26 công nhận thưởng)"
                          value={job.bonus || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { bonus: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          💵 Ngày trả lương &amp; Chính sách ứng lương
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Trả lương mùng 10 qua thẻ, hỗ trợ ứng lương tuần/15 ngày"
                          value={job.paydayPolicy || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { paydayPolicy: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          ⏰ Ca làm &amp; Tăng ca
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Ca ngày/đêm luân phiên (8h-20h), tăng ca đều 2-3h/ngày"
                          value={job.workingHours || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { workingHours: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          🍽️ Chế độ ăn ca
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Bao ăn 2 bữa miễn phí tại công ty (tăng ca có bữa phụ)"
                          value={job.meals || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { meals: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          🏠 Nhà trọ / Ký túc xá
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Có KTX miễn phí hoặc phụ cấp nhà trọ 500k/tháng"
                          value={job.housing || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { housing: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          🚌 Xe đưa đón (Các tuyến)
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Có xe đưa đón miễn phí tuyến Phủ Lý, Lý Nhân, Nam Định..."
                          value={job.shuttle || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { shuttle: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          👤 Độ tuổi &amp; Giới tính tuyển
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Nam/Nữ từ 18 - 42 tuổi (nhận cả cặp đôi, người lớn tuổi)"
                          value={job.ageGender || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { ageGender: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          🪪 Hồ sơ, Bằng cấp, Hình xăm &amp; Sức khoẻ
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Không cần bằng cấp, nhận hình xăm kín, chỉ cần CCCD gốc đi PV"
                          value={job.requirements || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { requirements: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          📆 Lịch phỏng vấn &amp; Thời gian nhận việc
                        </label>
                        <input
                          type="text"
                          placeholder="vd: Sáng 8h30 & Chiều 13h30 (T2 - T7), đỗ đi làm ngay hôm sau"
                          value={job.interviewSchedule || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { interviewSchedule: e.target.value })}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px', boxSizing: 'border-box' }}
                        />
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '10px', marginTop: '10px' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          📝 Mô tả thêm, hồ sơ cần mang &amp; lưu ý khác
                        </label>
                        <textarea
                          rows={2}
                          placeholder="vd: Chỉ cần CCCD gốc, không yêu cầu kinh nghiệm, nhận việc đi làm ngay..."
                          value={job.description || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { description: e.target.value })}
                          style={{ width: '100%', fontFamily: 'inherit', fontSize: '13px', lineHeight: '1.45', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                          📞 Hotline / Zalo liên hệ
                        </label>
                        <textarea
                          rows={2}
                          placeholder="vd: 09xx.xxx.xxx (Zalo Anh/Chị ...)"
                          value={job.contactInfo || ''}
                          onChange={(e) => handleJobFieldChange(job.id, { contactInfo: e.target.value })}
                          style={{ width: '100%', fontFamily: 'inherit', fontSize: '13px', lineHeight: '1.45', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', boxSizing: 'border-box' }}
                        />
                      </div>
                    </div>
                  </div>
                )
              })}

              {(config.jobs || []).length === 0 && (
                <div style={{ textAlign: 'center', padding: '32px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px' }}>
                  Chưa có công việc nào. Bấm <strong>&quot;➕ Thêm công việc mới&quot;</strong> phía trên để bắt đầu nhập!
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: '10px', marginTop: '20px' }}>
              <button
                type="button"
                className="ai-btn-primary"
                onClick={() => handleSaveConfig()}
              >
                💾 Lưu toàn bộ công việc
              </button>
              <button
                type="button"
                className="ai-btn-secondary"
                onClick={handleAddJobSlot}
              >
                ➕ Thêm công việc khác
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 2: TÀI KHOẢN SỬ DỤNG & TỰ ĐỘNG */}
      {activeSubTab === 'accounts' && (
        <div className="ai-content-section">
          <div className="ai-card" style={{ marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }}>
              <div>
                <h3 style={{ margin: '0 0 6px 0' }}>🔐 Kho tài khoản Facebook chính (Cách ly hoàn toàn)</h3>
                <p className="ai-hint" style={{ margin: 0 }}>
                  Các tài khoản đăng nhập ở đây được lưu ở kho riêng biệt, <strong>tuyệt đối không chung với tab Tài khoản (nick clone)</strong>. Bot cày job, quét group và đồng bộ server sẽ không bao giờ đụng tới các tài khoản này.
                </p>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="ai-btn-secondary"
                  disabled={aiAutoRunning}
                  onClick={() => setShowImportBox((v) => !v)}
                >
                  {showImportBox ? '✖️ Đóng ô nhập chuỗi' : '📥 Nhập Cookie / Chuỗi Via'}
                </button>
                <button
                  type="button"
                  className="ai-btn-primary"
                  disabled={aiLoginLoading || aiAutoRunning}
                  onClick={handleAiLoginAccount}
                >
                  {aiLoginLoading ? '⏳ Đang mở cửa sổ đăng nhập...' : '➕ Đăng nhập Facebook chính'}
                </button>
              </div>
            </div>

            {showImportBox && (
              <div style={{ marginTop: '14px', padding: '14px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #cbd5e1', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                  📥 Dán nguyên chuỗi nick mua (`UID|Pass|...|Cookie|Token|...`) hoặc chuỗi Cookie (`c_user=...;xs=...`)
                </strong>
                <span className="ai-hint" style={{ margin: 0 }}>
                  Có thể dán 1 nick hoặc nhiều nick (mỗi nick 1 dòng). Hệ thống tự tách Cookie, UID và dấu vân tay để đăng nhập thẳng mà không sợ checkpoint mật khẩu.
                </span>
                <textarea
                  rows={4}
                  placeholder="Dán nguyên dòng 61597376962914|Shanto04||datr=...;c_user=...;xs=... vào đây..."
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  style={{ width: '100%', padding: '10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '12px', fontFamily: 'monospace', boxSizing: 'border-box' }}
                />
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    className="ai-btn-primary"
                    style={{ margin: 0 }}
                    disabled={importingAcc}
                    onClick={handleAiImportAccount}
                  >
                    {importingAcc ? '⏳ Đang nạp...' : '✅ Thêm nick vào kho AI'}
                  </button>
                  <button
                    type="button"
                    className="ai-btn-secondary"
                    onClick={() => {
                      setShowImportBox(false)
                      setImportText('')
                    }}
                  >
                    Huỷ
                  </button>
                </div>
              </div>
            )}

            {fbAccounts.length === 0 ? (
              <div style={{ marginTop: '14px', padding: '16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px', textAlign: 'center' }}>
                Chưa có tài khoản Facebook chính nào. Bấm <strong>"➕ Đăng nhập Facebook chính"</strong> ở trên để thêm nick dùng riêng cho AI.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '14px' }}>
                {fbAccounts.map((acc) => (
                  <div
                    key={acc.id}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      padding: '12px',
                      background: '#ffffff',
                      border: '1px solid #e2e8f0',
                      borderRadius: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <strong style={{ color: '#0f172a', fontSize: '14px' }}>{acc.username}</strong>
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            padding: '2px 8px',
                            borderRadius: '999px',
                            background: acc.status === 'ACTIVE' ? '#dcfce7' : '#fee2e2',
                            color: acc.status === 'ACTIVE' ? '#166534' : '#991b1b',
                          }}
                        >
                          {acc.status === 'ACTIVE' ? '🟢 Hoạt động' : acc.status}
                        </span>
                        <span style={{ fontSize: '12px', color: '#64748b' }}>
                          Đã tiếp cận hôm nay: <strong>{acc.dailyStats?.outreachToday ?? 0}</strong>
                        </span>
                        <span style={{ fontSize: '12px', fontWeight: 700, color: (acc.unreadMessageCount ?? 0) > 0 ? '#b91c1c' : '#64748b', background: (acc.unreadMessageCount ?? 0) > 0 ? '#fee2e2' : '#f1f5f9', padding: '2px 8px', borderRadius: '999px' }}>
                          💬 Tin chưa đọc: {acc.unreadMessageCount ?? 0}
                        </span>
                        {acc.isDmLimited && acc.dmLimitedUntil && (
                          <span
                            style={{
                              fontSize: '11px',
                              fontWeight: 600,
                              padding: '2px 8px',
                              borderRadius: '999px',
                              background: '#fef3c7',
                              color: '#92400e',
                            }}
                          >
                            ⏳ Hết lượt tin chờ tới {new Date(acc.dmLimitedUntil).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        {acc.isDmLimited && (
                          <button
                            type="button"
                            className="ai-btn-secondary"
                            style={{ padding: '5px 10px', fontSize: '12px', color: '#92400e', borderColor: '#fde68a' }}
                            onClick={async () => {
                              await window.electronAPI?.aiClearDmLimit?.(acc.id)
                              await refreshAiAccounts()
                            }}
                          >
                            🔓 Mở khoá DM
                          </button>
                        )}
                        <button
                          type="button"
                          className="ai-btn-secondary"
                          style={{ padding: '5px 10px', fontSize: '12px' }}
                          disabled={aiAutoRunning}
                          onClick={() => handleAiOpenBrowser(acc.id)}
                        >
                          🌐 Mở tài khoản
                        </button>
                        <button
                          type="button"
                          className="ai-btn-secondary"
                          style={{ padding: '5px 10px', fontSize: '12px' }}
                          disabled={aiAutoRunning}
                          onClick={() => handleAiDebugMessenger(acc.id)}
                        >
                          🔍 Mở Messenger kiểm tra
                        </button>
                        <button
                          type="button"
                          className="ai-btn-secondary"
                          style={{ padding: '5px 10px', fontSize: '12px', color: '#059669', borderColor: '#a7f3d0', background: '#ecfdf5' }}
                          disabled={aiAutoRunning || fetchingGroupsAccId === acc.id}
                          onClick={async () => {
                            setFetchingGroupsAccId(acc.id)
                            try {
                              const res = await window.electronAPI?.fetchAccountJoinedGroups?.(acc.id)
                              if (!res?.success) {
                                setSaveMessage({ text: res?.error || 'Không lấy được danh sách nhóm', kind: 'error' })
                                setTimeout(() => setSaveMessage(null), 3500)
                                return
                              }
                              if (res.groups.length === 0) {
                                setSaveMessage({ text: `Nick ${acc.username} chưa tham gia nhóm nào hoặc chưa tải được danh sách.`, kind: 'error' })
                                setTimeout(() => setSaveMessage(null), 3500)
                                return
                              }
                              setJoinedGroupsModal({
                                username: acc.username,
                                groupsText: res.groups.join('\n'),
                                count: res.groups.length,
                                copied: false,
                              })
                            } finally {
                              setFetchingGroupsAccId(null)
                            }
                          }}
                        >
                          {fetchingGroupsAccId === acc.id ? '⏳ Đang quét nhóm...' : '📋 Lấy all link nhóm'}
                        </button>
                        <button
                          type="button"
                          className="ai-btn-secondary"
                          style={{ padding: '5px 10px', fontSize: '12px', color: '#dc2626', borderColor: '#fecaca' }}
                          disabled={aiAutoRunning}
                          onClick={() => handleAiRemoveAccount(acc.id, acc.username)}
                        >
                          🗑️ Xoá
                        </button>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <input
                        type="text"
                        placeholder="Proxy riêng (tuỳ chọn, vd: http://user:pass@ip:port)"
                        disabled={aiAutoRunning}
                        value={proxyDrafts[acc.id] ?? ''}
                        onChange={(e) => setProxyDrafts({ ...proxyDrafts, [acc.id]: e.target.value })}
                        style={{ flex: 1, padding: '6px 10px', fontSize: '12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a' }}
                      />
                      <button
                        type="button"
                        className="ai-btn-secondary"
                        style={{ padding: '6px 10px', fontSize: '12px' }}
                        disabled={aiAutoRunning}
                        onClick={() => handleAiSaveProxy(acc.id)}
                      >
                        Lưu Proxy
                      </button>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <input
                        type="password"
                        inputMode="numeric"
                        maxLength={6}
                        placeholder="PIN Messenger 6 số (nếu có)"
                        disabled={aiAutoRunning}
                        value={messengerPinDrafts[acc.id] ?? ''}
                        onChange={(e) => setMessengerPinDrafts({ ...messengerPinDrafts, [acc.id]: e.target.value.replace(/\D/g, '').slice(0, 6) })}
                        style={{ flex: 1, padding: '6px 10px', fontSize: '12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a' }}
                      />
                      <button
                        type="button"
                        className="ai-btn-secondary"
                        style={{ padding: '6px 10px', fontSize: '12px' }}
                        disabled={aiAutoRunning}
                        onClick={() => handleAiSaveMessengerPin(acc.id)}
                      >
                        Lưu PIN
                      </button>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px' }}>
                      <input
                        type="text"
                        placeholder="Telegram Group ID riêng (vd: -1001234567890)"
                        disabled={aiAutoRunning}
                        value={telegramGroupDrafts[acc.id] ?? ''}
                        onChange={(e) => setTelegramGroupDrafts({ ...telegramGroupDrafts, [acc.id]: e.target.value.trim() })}
                        style={{ flex: 1, padding: '6px 10px', fontSize: '12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a' }}
                      />
                      <button
                        type="button"
                        className="ai-btn-secondary"
                        style={{ padding: '6px 10px', fontSize: '12px' }}
                        disabled={aiAutoRunning}
                        onClick={async () => {
                          const groupId = (telegramGroupDrafts[acc.id] || '').trim()
                          await window.electronAPI?.aiUpdateTelegramGroup?.(acc.id, groupId)
                          setSaveMessage({ text: `Đã lưu Telegram Group ID cho ${acc.displayName || acc.username}.`, kind: 'success' })
                          await refreshAiAccounts()
                        }}
                      >
                        Lưu Group TG
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="ai-card" style={{ marginBottom: '16px' }}>
            <h3 style={{ margin: '0 0 6px 0' }}>🧠 Kết nối AI riêng (Không dùng Pool chung)</h3>
            <p className="ai-hint" style={{ margin: '0 0 14px 0' }}>
              Dùng <strong>Gemini API Key riêng</strong> (tạo miễn phí tại Google AI Studio), <strong>OpenAI</strong> hoặc trỏ thẳng về <strong>Server AI tự host</strong> (Ollama / vLLM / VPS riêng).
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>Nhà cung cấp AI</label>
                <select
                  value={config.provider || 'gemini'}
                  disabled={aiAutoRunning}
                  onChange={(e) => {
                    const next = e.target.value as 'gemini' | 'openai' | 'custom'
                    const defaultModel = next === 'gemini' ? 'gemini-3.5-flash-lite' : next === 'openai' ? 'gpt-4o-mini' : 'qwen2.5:7b'
                    setAvailableModels([])
                    setModelsStatus(null)
                    setCustomModelMode(false)
                    setConfig({ ...config, provider: next, modelName: defaultModel })
                  }}
                  style={{ width: '100%', padding: '10px 12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px' }}
                >
                  <option value="gemini">✨ Google Gemini (API Key riêng)</option>
                  <option value="openai">🤖 OpenAI (ChatGPT API)</option>
                  <option value="custom">🖥️ AI Tự Host riêng (Ollama / vLLM / VPS)</option>
                </select>
              </div>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>Model AI (tải trực tiếp theo API)</label>
                {customModelMode ? (
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <input
                      type="text"
                      disabled={aiAutoRunning}
                      placeholder="Nhập tên model..."
                      value={config.modelName || ''}
                      onChange={(e) => setConfig({ ...config, modelName: e.target.value })}
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      className="ai-btn-secondary"
                      style={{ padding: '6px 10px', fontSize: '12px' }}
                      onClick={() => setCustomModelMode(false)}
                    >
                      Chọn list
                    </button>
                  </div>
                ) : (
                  <select
                    value={config.modelName || ''}
                    disabled={aiAutoRunning}
                    onChange={(e) => {
                      if (e.target.value === '__custom__') {
                        setCustomModelMode(true)
                        return
                      }
                      setConfig({ ...config, modelName: e.target.value })
                    }}
                    style={{ width: '100%', padding: '10px 12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px' }}
                  >
                    {(() => {
                      const list = availableModels.length > 0 ? availableModels : getFallbackModels(config.provider)
                      const hasCurrent = list.some((m) => m.id === config.modelName)
                      return (
                        <>
                          {!hasCurrent && config.modelName && (
                            <option value={config.modelName}>{config.modelName}</option>
                          )}
                          {list.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                          <option value="__custom__">✏️ Tự nhập tên model khác...</option>
                        </>
                      )
                    })()}
                  </select>
                )}
              </div>
            </div>

            {config.provider === 'custom' && (
              <div className="ai-form-group" style={{ marginTop: '12px', marginBottom: 0 }}>
                <label>URL Endpoint AI Tự Host (chuẩn OpenAI /v1)</label>
                <input
                  type="text"
                  disabled={aiAutoRunning}
                  placeholder="vd: http://127.0.0.1:11434/v1 hoặc https://ai-server-cua-ban.com/v1"
                  value={config.customBaseUrl || ''}
                  onChange={(e) => setConfig({ ...config, customBaseUrl: e.target.value })}
                />
              </div>
            )}

            <div className="ai-form-group" style={{ marginTop: '12px', marginBottom: 0 }}>
              <label>
                {config.provider === 'custom' ? '🔑 API Token (bỏ trống nếu server tự host không cài mật khẩu)' : '🔑 API Key'}
              </label>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <input
                  type="password"
                  disabled={aiAutoRunning}
                  placeholder={config.provider === 'gemini' ? 'Dán Gemini API Key (AIza...) vào đây' : 'Dán API Key vào đây'}
                  value={config.apiKey || ''}
                  onChange={(e) => setConfig({ ...config, apiKey: e.target.value })}
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="ai-btn-secondary"
                  disabled={aiAutoRunning || modelsLoading}
                  onClick={() => handleFetchModels()}
                >
                  {modelsLoading ? '⏳ Đang tải...' : '🔄 Lấy danh sách Model'}
                </button>
                <button
                  type="button"
                  className="ai-btn-primary"
                  style={{ margin: 0 }}
                  disabled={aiAutoRunning || testingConnection}
                  onClick={handleTestConnection}
                >
                  {testingConnection ? '⏳ Đang thử...' : '🧪 Kiểm tra kết nối'}
                </button>
              </div>
              {modelsStatus && (
                <div style={{ marginTop: '6px', fontSize: '12px', color: modelsStatus.ok ? '#166534' : '#dc2626', fontWeight: 500 }}>
                  {modelsStatus.text}
                </div>
              )}
            </div>

            <div className="ai-form-group" style={{ marginTop: '12px', marginBottom: 0 }}>
              <label>🔑 API Key dự phòng (tự động đổi sang key kế tiếp khi hết quota — mỗi dòng 1 Key)</label>
              <textarea
                rows={3}
                disabled={aiAutoRunning}
                placeholder={'AIzaSy... (Key dự phòng 1)\nAIzaSy... (Key dự phòng 2)'}
                value={(config.backupApiKeys || []).join('\n')}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    backupApiKeys: e.target.value
                      .split(/\r?\n/)
                      .map((k) => k.trim())
                      .filter((k) => k.length > 0),
                  })
                }
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  background: '#ffffff',
                  color: '#0f172a',
                  fontSize: '12px',
                  fontFamily: 'monospace',
                  boxSizing: 'border-box',
                }}
              />
            </div>
          </div>

          <div className="ai-card" style={{ marginBottom: '16px', borderLeft: '4px solid #0284c7' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }}>
              <div>
                <h3 style={{ margin: '0 0 4px 0' }}>🎯 1. AI Tìm &amp; Nhắn Tin Ứng Viên Mới (Tách riêng)</h3>
                <p className="ai-hint" style={{ margin: 0 }}>
                  Chạy độc lập: lấy ứng viên mới từ tab Săn UV Facebook → AI lọc người tìm việc &amp; đoán Nam/Nữ → gửi Kết bạn &amp; 1 câu chào.
                </p>
              </div>
              <span
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  padding: '4px 10px',
                  borderRadius: '999px',
                  background: outreachRunning ? '#dcfce7' : '#f1f5f9',
                  color: outreachRunning ? '#166534' : '#64748b',
                }}
              >
                {outreachRunning ? '🟢 Đang chạy' : '⚪ Đang tắt'}
              </span>
            </div>

            <div className="ai-form-group">
              <label>🎯 Tài khoản AI đi kết bạn &amp; nhắn chào ứng viên</label>
              <select
                value={config.outreachAccountId || 'rotate'}
                disabled={outreachRunning}
                onChange={(e) => setConfig({ ...config, outreachAccountId: e.target.value })}
                style={{ width: '100%', padding: '10px 12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px' }}
              >
                <option value="rotate">🔄 Xoay vòng các tài khoản chính ACTIVE trong kho AI</option>
                {fbAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.username} ({acc.status === 'ACTIVE' ? '🟢 Hoạt động' : acc.status}) - Đã nhắn {acc.dailyStats?.outreachToday ?? 0} người hôm nay
                  </option>
                ))}
              </select>
            </div>

            <div className="ai-form-group" style={{ marginTop: '12px' }}>
              <label>🛡️ Chiến lược tiếp cận (cách xử lý giới hạn Tin nhắn chờ của Facebook)</label>
              <select
                value={config.outreachMode || 'dm_and_friend'}
                disabled={outreachRunning}
                onChange={(e) => setConfig({ ...config, outreachMode: e.target.value as 'dm_and_friend' | 'friend_and_comment' | 'dm_friends_only' })}
                style={{ width: '100%', padding: '10px 12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px' }}
              >
                <option value="dm_and_friend">✉️ Kết bạn + Nhắn tin DM ngay (Hết lượt tin chờ 24h → tự nghỉ &amp; xoay sang nick khác)</option>
                <option value="dm_friends_only">🤝 Kết bạn trước, CHỈ nhắn DM khi đã là Bạn bè (0% tốn lượt tin nhắn chờ 24h)</option>
                <option value="friend_and_comment">💬 Kết bạn + Bình luận mời họ tự inbox (0% dính giới hạn tin nhắn chờ 24h)</option>
              </select>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '12px', padding: '12px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', fontSize: '14px', color: '#0f172a' }}>
                <input
                  type="checkbox"
                  checked={config.outreachIntroOnly ?? true}
                  disabled={outreachRunning}
                  onChange={(e) => setConfig({ ...config, outreachIntroOnly: e.target.checked })}
                />
                <span><strong>👋 Chỉ nhắn câu chào hỏi dò nhu cầu</strong> (chưa cần AI tư vấn công việc cụ thể, không bắt buộc nhập danh sách việc)</span>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', fontSize: '14px', color: '#0f172a' }}>
                <input
                  type="checkbox"
                  checked={config.autoAddFriendBeforeMessage ?? true}
                  disabled={outreachRunning}
                  onChange={(e) => setConfig({ ...config, autoAddFriendBeforeMessage: e.target.checked })}
                />
                <span><strong>🤝 Gửi lời mời kết bạn trước khi nhắn tin</strong> (tăng tỷ lệ ứng viên thấy tin nhắn, hạn chế rơi vào Tin nhắn chờ)</span>
              </label>
            </div>

            <div style={{ marginTop: '14px', padding: '14px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
              <div style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', marginBottom: '4px' }}>
                👋 10 mẫu câu chào mở lời riêng theo giới tính (AI tự chọn ngẫu nhiên để chống trùng lặp)
              </div>
              <div className="ai-hint" style={{ margin: '0 0 12px 0' }}>
                Có thể dùng <code>{'{ten}'}</code> để chèn tên ứng viên. AI sẽ phân biệt Nam/Nữ để bốc ngẫu nhiên 1 trong 5 câu tương ứng.
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <strong style={{ fontSize: '12px', color: '#0369a1' }}>👨 5 mẫu chào dành cho NAM</strong>
                  {[0, 1, 2, 3, 4].map((idx) => (
                    <input
                      key={`male-${idx}`}
                      type="text"
                      disabled={outreachRunning}
                      placeholder={`Mẫu Nam #${idx + 1}...`}
                      value={(config.outreachMaleGreetings || [])[idx] ?? ''}
                      onChange={(e) => {
                        const next = [...(config.outreachMaleGreetings || ['', '', '', '', ''])]
                        while (next.length < 5) next.push('')
                        next[idx] = e.target.value
                        setConfig({ ...config, outreachMaleGreetings: next })
                      }}
                      style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '12px', boxSizing: 'border-box' }}
                    />
                  ))}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <strong style={{ fontSize: '12px', color: '#be185d' }}>👩 5 mẫu chào dành cho NỮ</strong>
                  {[0, 1, 2, 3, 4].map((idx) => (
                    <input
                      key={`female-${idx}`}
                      type="text"
                      disabled={outreachRunning}
                      placeholder={`Mẫu Nữ #${idx + 1}...`}
                      value={(config.outreachFemaleGreetings || [])[idx] ?? ''}
                      onChange={(e) => {
                        const next = [...(config.outreachFemaleGreetings || ['', '', '', '', ''])]
                        while (next.length < 5) next.push('')
                        next[idx] = e.target.value
                        setConfig({ ...config, outreachFemaleGreetings: next })
                      }}
                      style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '12px', boxSizing: 'border-box' }}
                    />
                  ))}
                </div>
              </div>

              <div className="ai-form-group" style={{ marginTop: '12px', marginBottom: 0 }}>
                <label>Câu chào dự phòng (khi không đoán rõ Nam hay Nữ)</label>
                <input
                  type="text"
                  disabled={outreachRunning}
                  placeholder="Em chào {xung_ho} ạ, {xung_ho} đang tìm việc làm có phải không ạ?"
                  value={config.outreachGreetingTemplate ?? 'Em chào {xung_ho} ạ, {xung_ho} đang tìm việc làm có phải không ạ?'}
                  onChange={(e) => setConfig({ ...config, outreachGreetingTemplate: e.target.value })}
                />
              </div>
            </div>

            <div style={{ marginTop: '14px', padding: '12px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
              <label style={{ display: 'block', fontWeight: 700, fontSize: '13px', marginBottom: '4px' }}>
                💬 5 mẫu bình luận vào bài viết người tìm việc (dùng khi bài ẩn danh hoặc không nhắn tin được)
              </label>
              <p className="ai-hint" style={{ marginTop: 0, marginBottom: '10px' }}>
                Hệ thống chọn ngẫu nhiên 1 câu để bình luận khác nhau giữa các bài. Có thể dùng {'{xung_ho}'} để tự điền anh / chị.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {[0, 1, 2, 3, 4].map((idx) => (
                  <input
                    key={`cmt-tpl-${idx}`}
                    type="text"
                    disabled={outreachRunning}
                    placeholder={`Mẫu bình luận #${idx + 1}...`}
                    value={(config.outreachCommentTemplates || [])[idx] ?? ''}
                    onChange={(e) => {
                      const next = [...(config.outreachCommentTemplates || ['', '', '', '', ''])]
                      while (next.length < 5) next.push('')
                      next[idx] = e.target.value
                      setConfig({ ...config, outreachCommentTemplates: next })
                    }}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '12px', boxSizing: 'border-box' }}
                  />
                ))}
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '14px' }}>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>Giới hạn nhắn tin người lạ / nick / ngày</label>
                <input
                  type="number"
                  min={1}
                  max={300}
                  disabled={outreachRunning}
                  value={config.maxOutreachPerDay ?? 10}
                  onChange={(e) => setConfig({ ...config, maxOutreachPerDay: Math.max(1, parseInt(e.target.value, 10) || 10) })}
                />
              </div>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>Giãn cách giữa 2 lần nhắn mới / nick (phút)</label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  disabled={outreachRunning}
                  value={config.outreachDelayMinutes ?? 3}
                  onChange={(e) => setConfig({ ...config, outreachDelayMinutes: Math.max(1, parseInt(e.target.value, 10) || 3) })}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '12px' }}>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>Số nick chính chạy song song tối đa (xoay vòng)</label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  disabled={outreachRunning}
                  value={config.maxConcurrentOutreach ?? 1}
                  onChange={(e) => setConfig({ ...config, maxConcurrentOutreach: Math.max(1, Math.min(5, parseInt(e.target.value, 10) || 1)) })}
                />
              </div>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>Lướt dạo Facebook sau khi chat xong (giây)</label>
                <input
                  type="number"
                  min={0}
                  max={180}
                  disabled={outreachRunning}
                  value={config.browseAfterOutreachSeconds ?? 50}
                  onChange={(e) => setConfig({ ...config, browseAfterOutreachSeconds: Math.max(0, Math.min(180, parseInt(e.target.value, 10) || 0)) })}
                />
              </div>
            </div>

            <div
              style={{
                marginTop: '12px',
                padding: '10px 12px',
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '10px',
              }}
            >
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: 0, cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>
                <input
                  type="checkbox"
                  disabled={outreachRunning}
                  checked={config.activeHoursEnabled ?? true}
                  onChange={(e) => setConfig({ ...config, activeHoursEnabled: e.target.checked })}
                />
                🕒 Chỉ chạy AI trong khung giờ (giờ VN)
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                <span>Từ</span>
                <input
                  type="number"
                  min={0}
                  max={23}
                  disabled={outreachRunning || config.activeHoursEnabled === false}
                  style={{ width: '64px', padding: '4px 8px' }}
                  value={config.activeStartHour ?? 8}
                  onChange={(e) => setConfig({ ...config, activeStartHour: Math.max(0, Math.min(23, parseInt(e.target.value, 10) || 0)) })}
                />
                <span>h đến</span>
                <input
                  type="number"
                  min={1}
                  max={24}
                  disabled={outreachRunning || config.activeHoursEnabled === false}
                  style={{ width: '64px', padding: '4px 8px' }}
                  value={config.activeEndHour ?? 21}
                  onChange={(e) => setConfig({ ...config, activeEndHour: Math.max(1, Math.min(24, parseInt(e.target.value, 10) || 21)) })}
                />
                <span>h</span>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '10px', marginTop: '16px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="ai-btn-secondary"
                disabled={outreachRunning}
                onClick={() => handleSaveConfig()}
              >
                💾 Lưu cấu hình Tìm UV
              </button>
              <button
                type="button"
                className="ai-btn-primary"
                style={{
                  background: outreachRunning ? '#dc2626' : '#0284c7',
                  margin: 0,
                }}
                onClick={handleToggleOutreach}
              >
                {outreachRunning ? '⏹️ Dừng AI Tìm & Nhắn UV' : '▶️ Bật AI Tìm & Nhắn UV'}
              </button>
            </div>
          </div>

          <div className="ai-card" style={{ marginBottom: '16px', borderLeft: '4px solid #16a34a' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }}>
              <div>
                <h3 style={{ margin: '0 0 4px 0' }}>💬 2. AI Trực &amp; Trả Lời Tin Nhắn Messenger (Tách riêng)</h3>
                <p className="ai-hint" style={{ margin: 0 }}>
                  Chạy độc lập: đọc tin nhắn chưa đọc trên Messenger, tự rút lui nếu Chủ đã nhắn tay trên ĐT, đẩy câu hỏi khó về cho Chủ &amp; học FAQ.
                </p>
              </div>
              <span
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  padding: '4px 10px',
                  borderRadius: '999px',
                  background: replyRunning ? '#dcfce7' : '#f1f5f9',
                  color: replyRunning ? '#166534' : '#64748b',
                }}
              >
                {replyRunning ? '🟢 Đang trực' : '⚪ Đang tắt'}
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
                flexWrap: 'wrap',
                padding: '12px',
                marginBottom: '12px',
                background: config.autoReplyMessages ? '#f0fdf4' : '#f8fafc',
                border: `1px solid ${config.autoReplyMessages ? '#bbf7d0' : '#e2e8f0'}`,
                borderRadius: '8px',
              }}
            >
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: 'pointer', flex: '1 1 280px', margin: 0 }}>
                <input
                  type="checkbox"
                  checked={Boolean(config.autoReplyMessages)}
                  onChange={(e) => void handleToggleAutoReply(e.target.checked)}
                  style={{ marginTop: '3px' }}
                />
                <span style={{ fontSize: '13px', color: '#0f172a', lineHeight: 1.45 }}>
                  <strong>🤖 Bật AI tự động trả lời tin nhắn ứng viên</strong>
                  <div style={{ fontSize: '12px', color: '#475569', marginTop: '2px' }}>
                    {config.autoReplyMessages
                      ? 'AI đang BẬT tự trả lời: tự tư vấn theo danh sách việc & FAQ, gặp câu khó sẽ inbox riêng Telegram hỏi Chủ.'
                      : 'AI đang TẮT tự trả lời: chỉ trực kiểm tra & gom tin nhắn mới về App + Telegram để Chủ tự rep tay.'}
                  </div>
                </span>
              </label>
              <button
                type="button"
                className="ai-btn-primary"
                style={{
                  margin: 0,
                  padding: '7px 14px',
                  fontSize: '12px',
                  background: config.autoReplyMessages ? '#16a34a' : '#475569',
                }}
                onClick={() => void handleToggleAutoReply(!config.autoReplyMessages)}
              >
                {config.autoReplyMessages ? '🟢 Đang bật tự trả lời (Bấm để tắt)' : '⚪ Bật trả lời tin nhắn'}
              </button>
            </div>

            <div className="ai-form-group">
              <label>💬 Tài khoản AI trực &amp; trả lời tin nhắn đến (Messenger)</label>
              <select
                value={config.replyAccountId || ''}
                disabled={replyRunning}
                onChange={(e) => setConfig({ ...config, replyAccountId: e.target.value })}
                style={{ width: '100%', padding: '10px 12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#0f172a', fontSize: '13px' }}
              >
                <option value="">🔄 Tự động xoay vòng trực Messenger cho TẤT CẢ nick chính</option>
                {fbAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.username} ({acc.status === 'ACTIVE' ? '🟢 Hoạt động' : acc.status})
                  </option>
                ))}
              </select>
            </div>

            <div className="ai-form-group" style={{ marginTop: '12px' }}>
              <label>⏳ Câu nhắn giữ chân khi gặp câu hỏi khó (tuỳ chọn)</label>
              <input
                type="text"
                disabled={replyRunning}
                placeholder="Để trống nếu muốn AI im lặng chờ Chủ trả lời"
                value={config.pauseReplyMessage || ''}
                onChange={(e) => setConfig({ ...config, pauseReplyMessage: e.target.value })}
              />
              <p className="ai-hint" style={{ margin: '6px 0 0 0' }}>
                Mọi câu hỏi khó ngoài dữ liệu sẽ tự động gửi inbox riêng Telegram cho Chủ (nhắc lại sau 15 phút nếu chưa trả lời).
              </p>
            </div>

            <div className="ai-form-group" style={{ marginTop: '12px', marginBottom: 0 }}>
              <label>⏱️ Chu kỳ tự động check tin nhắn Messenger mới (phút / lần)</label>
              <input
                type="number"
                min={1}
                max={120}
                disabled={replyRunning}
                value={config.replyCheckIntervalMinutes ?? 30}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    replyCheckIntervalMinutes: Math.max(1, Math.min(120, parseInt(e.target.value, 10) || 30)),
                  })
                }
              />
            </div>

            <div style={{ display: 'flex', gap: '10px', marginTop: '16px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="ai-btn-secondary"
                disabled={replyRunning}
                onClick={() => handleSaveConfig()}
              >
                💾 Lưu cấu hình Trực Messenger
              </button>
              <button
                type="button"
                className="ai-btn-primary"
                style={{
                  background: replyRunning ? '#dc2626' : '#16a34a',
                  margin: 0,
                }}
                onClick={handleToggleReply}
              >
                {replyRunning ? '⏹️ Dừng AI Trực Messenger' : '▶️ Bật AI Trực Messenger'}
              </button>
            </div>
          </div>

          <div className="ai-card" style={{ marginBottom: '16px', borderLeft: '4px solid #7c3aed' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '10px' }}>
              <div>
                <h3 style={{ margin: '0 0 4px 0' }}>
                  📬 Bảng Gom Tin Nhắn Mới Từ Các Nick Chính ({inboxItems.filter((i) => i.status === 'unread' || i.status === 'owner_needed').length} cần chú ý)
                </h3>
                <p className="ai-hint" style={{ margin: 0 }}>
                  Gom gọn ứng viên vừa nhắn về 1 chỗ khi AI Trực Messenger xoay vòng qua các nick chính. Bấm &quot;Mở ngay đoạn chat&quot; để vào thẳng nick đó trả lời tay.
                </p>
              </div>
              {inboxItems.length > 0 && (
                <button
                  type="button"
                  className="ai-btn-secondary"
                  style={{ padding: '6px 12px', fontSize: '12px' }}
                  onClick={async () => {
                    await window.electronAPI?.aiClearInboxItems?.()
                    setInboxItems([])
                  }}
                >
                  🗑️ Xoá danh sách
                </button>
              )}
            </div>

            {inboxItems.length === 0 ? (
              <div style={{ padding: '14px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px', textAlign: 'center' }}>
                Chưa ghi nhận tin nhắn mới nào từ các nick chính. Bật &quot;AI Trực Messenger&quot; để hệ thống tự gom về đây.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '340px', overflowY: 'auto' }}>
                {inboxItems.map((item) => {
                  const statusInfo: Record<InboxItem['status'], { label: string; bg: string; fg: string }> = {
                    unread: { label: '🔴 Mới chưa đọc', bg: '#fee2e2', fg: '#991b1b' },
                    owner_needed: { label: '🙋 Chờ Chủ trả lời', bg: '#fef3c7', fg: '#92400e' },
                    ai_replied: { label: '🤖 AI đã trả lời', bg: '#dcfce7', fg: '#166534' },
                    read: { label: '✓ Đã xem', bg: '#f1f5f9', fg: '#475569' },
                  }
                  const st = statusInfo[item.status]
                  return (
                    <div
                      key={item.threadKey}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '12px',
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: item.status === 'unread' || item.status === 'owner_needed' ? '#ffffff' : '#f8fafc',
                        border: '1px solid #e2e8f0',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
                          <span style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>{item.candidateName}</span>
                          <span style={{ fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '999px', background: '#e0f2fe', color: '#0369a1' }}>
                            Nick: {item.accountUsername}
                          </span>
                          <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: st.bg, color: st.fg }}>
                            {st.label}
                          </span>
                          <span style={{ fontSize: '11px', color: '#64748b' }}>
                            {new Date(item.updatedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        <div style={{ fontSize: '13px', color: '#334155', wordBreak: 'break-word' }}>
                          “{item.lastMessage}”
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                        {item.status !== 'read' && (
                          <button
                            type="button"
                            className="ai-btn-secondary"
                            style={{ padding: '6px 10px', fontSize: '12px' }}
                            onClick={async () => {
                              await window.electronAPI?.aiMarkInboxRead?.(item.threadKey)
                              setInboxItems((prev) =>
                                prev.map((x) => (x.threadKey === item.threadKey ? { ...x, status: 'read' } : x)),
                              )
                            }}
                          >
                            ✓ Đã xem
                          </button>
                        )}
                        <button
                          type="button"
                          className="ai-btn-primary"
                          style={{ padding: '6px 12px', fontSize: '12px', margin: 0, background: '#2563eb' }}
                          onClick={async () => {
                            const res = await window.electronAPI?.aiOpenInboxThread?.({
                              accountId: item.accountId,
                              threadUrl: item.threadUrl,
                              threadKey: item.threadKey,
                            })
                            if (res && !res.success) {
                              setSaveMessage({ text: res.error || 'Tài khoản này đang bận, thử lại sau vài giây!', kind: 'error' })
                              setTimeout(() => setSaveMessage(null), 3500)
                              return
                            }
                            setInboxItems((prev) =>
                              prev.map((x) => (x.threadKey === item.threadKey ? { ...x, status: 'read' } : x)),
                            )
                          }}
                        >
                          💬 Mở ngay đoạn chat
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div className="ai-card" style={{ marginBottom: '16px', borderLeft: '4px solid #2563eb' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '10px' }}>
              <div>
                <h3 style={{ margin: '0 0 4px 0' }}>✈️ Đồng bộ Chat 2 Chiều qua Telegram Topics (Trên Điện Thoại)</h3>
                <p className="ai-hint" style={{ margin: 0 }}>
                  Mỗi nick chính 1 Group Telegram (bật Topics), mỗi ứng viên 1 chủ đề riêng. Dùng 4G/Wi-Fi ở đâu cũng nhận thông báo và nhắn trả lời trực tiếp sang Messenger.
                </p>
              </div>
              <span
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  padding: '4px 10px',
                  borderRadius: '999px',
                  background: telegramInfo?.running ? '#dcfce7' : '#f1f5f9',
                  color: telegramInfo?.running ? '#166534' : '#475569',
                }}
              >
                {telegramInfo?.running
                  ? `🟢 Đang chạy${telegramInfo.botUsername ? ` (@${telegramInfo.botUsername})` : ''}`
                  : '⚪ Đang tắt'}
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr 1fr', gap: '10px', alignItems: 'end' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 600, paddingBottom: '8px' }}>
                <input
                  type="checkbox"
                  checked={Boolean(config.telegramEnabled)}
                  onChange={(e) => setConfig({ ...config, telegramEnabled: e.target.checked })}
                />
                Bật đồng bộ Telegram
              </label>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>🤖 Telegram Bot Token (từ @BotFather)</label>
                <input
                  type="password"
                  value={config.telegramBotToken || ''}
                  onChange={(e) => setConfig({ ...config, telegramBotToken: e.target.value })}
                  placeholder="123456789:AAH..."
                />
              </div>
              <div className="ai-form-group" style={{ margin: 0 }}>
                <label>🆔 Group ID mặc định (dự phòng)</label>
                <input
                  type="text"
                  value={config.telegramDefaultGroupId || ''}
                  onChange={(e) => setConfig({ ...config, telegramDefaultGroupId: e.target.value.trim() })}
                  placeholder="-100..."
                />
              </div>
            </div>

            <div style={{ marginTop: '12px', padding: '10px 12px', borderRadius: '8px', background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: '12px', color: '#334155', lineHeight: 1.6 }}>
              <div><strong>Cách thiết lập nhanh (2 phút):</strong></div>
              <div>1. Nhắn <code>@BotFather</code> trên Telegram → gõ <code>/newbot</code> để lấy <strong>Bot Token</strong> dán vào ô trên.</div>
              <div>2. Tạo <strong>1 Group Telegram cho mỗi nick chính</strong> → vào Cài đặt Group bật <strong>Topics (Chủ đề)</strong> → thêm Bot vào Group và cấp quyền <strong>Admin (Quản trị viên)</strong>.</div>
              <div>3. Gõ <code>/id</code> trong từng Group → Bot trả về mã <code>-100...</code> → dán vào ô <strong>Telegram Group ID riêng</strong> của nick tương ứng ở danh sách nick phía trên. (Gõ <code>/check</code> trong Group để kiểm tra tin mới ngay).</div>
              {telegramInfo?.lastError && (
                <div style={{ marginTop: '6px', color: '#dc2626', fontWeight: 600 }}>⚠️ {telegramInfo.lastError}</div>
              )}
            </div>

            <div style={{ marginTop: '12px', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="ai-btn-secondary"
                disabled={testingTelegram}
                onClick={async () => {
                  setTestingTelegram(true)
                  await handleSaveConfig()
                  const testRes = await window.electronAPI?.aiTestTelegram?.()
                  setTestingTelegram(false)
                  if (testRes?.success) {
                    setSaveMessage({ text: `Kết nối thành công Bot @${testRes.botUsername}!`, kind: 'success' })
                  } else {
                    setSaveMessage({ text: testRes?.error || 'Chưa kết nối được Telegram Bot.', kind: 'error' })
                  }
                  const nextInfo = await window.electronAPI?.aiRestartTelegram?.()
                  if (nextInfo) setTelegramInfo(nextInfo)
                }}
              >
                {testingTelegram ? '⏳ Đang kiểm tra...' : '💾 Lưu, Kiểm tra Bot & Khởi động Telegram'}
              </button>
            </div>
          </div>

          <div className="ai-card" style={{ marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '10px' }}>
              <div>
                <h3 style={{ margin: '0 0 4px 0' }}>🔍 AI vừa kiểm tra những ai? (Đối chiếu đúng/sai)</h3>
                <p className="ai-hint" style={{ margin: 0 }}>
                  Mỗi dòng là 1 ứng viên AI vừa thẩm định: nội dung gốc, AI kết luận gì, lý do, câu chào sẽ gửi và kết quả thực tế. Bấm "Mở bài" để tự kiểm tra trên Facebook.
                </p>
              </div>
              <button
                type="button"
                className="ai-btn-secondary"
                style={{ padding: '6px 12px', fontSize: '12px' }}
                onClick={async () => {
                  await window.electronAPI?.aiClearVerdicts?.()
                  setVerdicts([])
                }}
              >
                🗑️ Xoá lịch sử
              </button>
            </div>

            {verdicts.length === 0 ? (
              <div style={{ padding: '16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px', textAlign: 'center' }}>
                Chưa có ứng viên nào được AI thẩm định. Bật "AI Tìm &amp; Nhắn UV" để xem kết quả hiện ở đây theo thời gian thực.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxHeight: '520px', overflowY: 'auto' }}>
                {verdicts.map((v) => {
                  const outcomeMap: Record<AiVerdict['outcome'], { label: string; bg: string; fg: string }> = {
                    rejected: { label: '⏭️ AI loại (không nhắn)', bg: '#fee2e2', fg: '#991b1b' },
                    pending: { label: '⏳ Đang xử lý...', bg: '#fef3c7', fg: '#92400e' },
                    sent_dm: { label: '✉️ Đã nhắn tin', bg: '#dcfce7', fg: '#166534' },
                    sent_comment: { label: '💬 Đã bình luận', bg: '#dcfce7', fg: '#166534' },
                    failed: { label: '⚠️ Lỗi / không gửi được', bg: '#ffedd5', fg: '#9a3412' },
                  }
                  const oc = outcomeMap[v.outcome]
                  return (
                    <div
                      key={v.id}
                      style={{
                        padding: '12px',
                        background: '#ffffff',
                        border: '1px solid #e2e8f0',
                        borderLeft: `4px solid ${v.isJobSeeker ? '#16a34a' : '#dc2626'}`,
                        borderRadius: '8px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <strong style={{ color: '#0f172a', fontSize: '14px' }}>{v.authorName}</strong>
                          <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: v.isJobSeeker ? '#dcfce7' : '#fee2e2', color: v.isJobSeeker ? '#166534' : '#991b1b' }}>
                            {v.isJobSeeker ? '✅ AI: Là người tìm việc' : '❌ AI: Không phải người tìm việc'}
                          </span>
                          {v.pronoun && (
                            <span style={{ fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '999px', background: '#e0f2fe', color: '#0369a1' }}>
                              Xưng hô: {v.pronoun}
                            </span>
                          )}
                          <span style={{ fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '999px', background: oc.bg, color: oc.fg }}>
                            {oc.label}
                          </span>
                        </div>
                        <span style={{ fontSize: '11px', color: '#64748b' }}>
                          {new Date(v.createdAt).toLocaleString('vi-VN')}{v.accountUsername ? ` · nick ${v.accountUsername}` : ''}
                        </span>
                      </div>

                      <div style={{ fontSize: '12px', color: '#0f172a', background: '#f8fafc', padding: '8px 10px', borderRadius: '6px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '110px', overflowY: 'auto' }}>
                        <strong>Nội dung gốc:</strong> {v.contentSnippet}
                      </div>

                      {v.reason && (
                        <div style={{ fontSize: '12px', color: '#334155' }}>
                          <strong>🧠 Lý do AI:</strong> {v.reason}
                        </div>
                      )}
                      {v.message && (
                        <div style={{ fontSize: '12px', color: '#0f172a' }}>
                          <strong>💬 Câu chào sẽ gửi:</strong> &quot;{v.message}&quot;
                        </div>
                      )}
                      {v.note && (
                        <div style={{ fontSize: '12px', color: '#9a3412' }}>⚠️ {v.note}</div>
                      )}

                      <div style={{ display: 'flex', gap: '8px' }}>
                        {v.postUrl && (
                          <button
                            type="button"
                            className="ai-btn-secondary"
                            style={{ padding: '4px 10px', fontSize: '12px' }}
                            onClick={() => window.electronAPI?.scannerOpenExternal?.(v.postUrl as string)}
                          >
                            🔗 Mở bài gốc
                          </button>
                        )}
                        {v.authorUrl && (
                          <button
                            type="button"
                            className="ai-btn-secondary"
                            style={{ padding: '4px 10px', fontSize: '12px' }}
                            onClick={() => window.electronAPI?.scannerOpenExternal?.(v.authorUrl as string)}
                          >
                            👤 Mở trang cá nhân
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div className="ai-card">
            {saveMessage && (
              <div className={`ai-alert ${saveMessage.kind}`} style={{ marginBottom: '12px' }}>
                {saveMessage.kind === 'success' ? '✅' : '❌'} {saveMessage.text}
              </div>
            )}
            <div>
              <strong style={{ fontSize: '13px', color: '#334155' }}>📜 Nhật ký hoạt động Trợ Lý AI</strong>
              <div style={{ marginTop: '8px', maxHeight: '220px', overflowY: 'auto', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '10px', fontSize: '12px', color: '#334155', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {aiLogs.length === 0 ? (
                  <div style={{ color: '#94a3b8' }}>Chưa có hoạt động nào. Bật một trong hai chế độ ở trên để bắt đầu.</div>
                ) : (
                  aiLogs.map((entry, idx) => (
                    <div key={`${entry.time}-${idx}`}>
                      <span style={{ color: '#64748b' }}>[{entry.time}]</span> {entry.message}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="ai-card" style={{ marginTop: '16px' }}>
            <h3 style={{ margin: '0 0 6px 0' }}>☁️ Tự động sao lưu ra thư mục Google Drive &amp; Khôi phục</h3>
            <p className="ai-hint" style={{ margin: '0 0 12px 0' }}>
              Chọn thư mục nằm trong Google Drive / OneDrive / iCloud trên máy. Mọi thay đổi về Danh sách việc, Cấu hình AI và Kho FAQ đã học sẽ tự động lưu thành file <code>followfree-ai-backup.json</code> để không bao giờ mất dữ liệu khi hỏng ổ cứng.
            </p>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                readOnly
                placeholder="Chưa chọn thư mục Google Drive..."
                value={config.driveBackupDir || ''}
                style={{ flex: 1, minWidth: '240px', padding: '9px 12px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc', color: '#334155', fontSize: '13px' }}
              />
              <button type="button" className="ai-btn-secondary" onClick={handleSelectDriveFolder}>
                📂 Chọn thư mục Drive
              </button>
              <button type="button" className="ai-btn-secondary" onClick={handleRunBackupNow} disabled={!config.driveBackupDir}>
                💾 Sao lưu ngay
              </button>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '12px', flexWrap: 'wrap', gap: '10px' }}>
              <span className="ai-hint" style={{ margin: 0 }}>
                {config.lastBackupAt
                  ? `Sao lưu tự động gần nhất: ${new Date(config.lastBackupAt).toLocaleString('vi-VN')}`
                  : 'Chưa có bản sao lưu tự động nào.'}
              </span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="button" className="ai-btn-secondary" onClick={handleExportBackup}>
                  📥 Xuất file Backup (.json)
                </button>
                <button type="button" className="ai-btn-secondary" onClick={handleImportBackup}>
                  📤 Khôi phục từ Backup
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 3: CHỜ CHỦ & KHO FAQ TỰ HỌC */}
      {activeSubTab === 'learning' && (
        <div className="ai-content-section">
          <div className="ai-card" style={{ marginBottom: '16px' }}>
            <h3 style={{ margin: '0 0 6px 0' }}>⏳ Câu hỏi khó đang chờ Chủ trả lời ({pendingQuestions.length})</h3>
            <p className="ai-hint" style={{ margin: '0 0 14px 0' }}>
              Khi gặp câu hỏi ngoài dữ liệu hoặc nhạy cảm, AI sẽ tạm dừng và đẩy về đây (đồng thời báo thẳng về Telegram để bạn trả lời trực tiếp từ điện thoại).
            </p>
            {pendingQuestions.length === 0 ? (
              <div style={{ padding: '16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px', textAlign: 'center' }}>
                Hiện không có câu hỏi khó nào đang chờ duyệt.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {pendingQuestions.map((item) => (
                  <div key={item.id} style={{ padding: '14px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <strong style={{ color: '#0f172a', fontSize: '14px' }}>👤 {item.candidateName}</strong>
                      <span style={{ fontSize: '12px', color: '#64748b' }}>
                        {new Date(item.createdAt).toLocaleString('vi-VN')}
                      </span>
                    </div>
                    <div style={{ padding: '10px', background: '#f8fafc', borderRadius: '6px', fontSize: '13px', color: '#0f172a' }}>
                      <strong>Hỏi:</strong> &quot;{item.question}&quot;
                    </div>
                    <div style={{ fontSize: '12px', color: '#b45309' }}>
                      <strong>Lý do AI chưa tự trả lời:</strong> {item.reason}
                    </div>
                    <textarea
                      rows={2}
                      placeholder="Nhập câu trả lời của bạn để AI gửi tới ứng viên..."
                      value={replyDrafts[item.id] ?? ''}
                      onChange={(e) => setReplyDrafts({ ...replyDrafts, [item.id]: e.target.value })}
                      style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px', boxSizing: 'border-box' }}
                    />
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#334155', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={saveFaqDrafts[item.id] ?? true}
                          onChange={(e) => setSaveFaqDrafts({ ...saveFaqDrafts, [item.id]: e.target.checked })}
                        />
                        <span>💾 Lưu câu hỏi &amp; đáp án này vào Kho FAQ để AI tự học cho lần sau</span>
                      </label>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button
                          type="button"
                          className="ai-btn-secondary"
                          style={{ padding: '6px 10px', fontSize: '12px' }}
                          onClick={() => handleDismissPending(item.id)}
                        >
                          Bỏ qua
                        </button>
                        <button
                          type="button"
                          className="ai-btn-primary"
                          style={{ padding: '6px 14px', fontSize: '12px', margin: 0 }}
                          disabled={sendingPendingId === item.id}
                          onClick={() => handleReplyPending(item)}
                        >
                          {sendingPendingId === item.id ? '⏳ Đang gửi...' : '📤 Gửi cho ứng viên'}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="ai-card" style={{ marginBottom: '16px' }}>
            <h3 style={{ margin: '0 0 6px 0' }}>🙋 Cuộc trò chuyện AI đang nhường Chủ ({pausedThreads.length})</h3>
            <p className="ai-hint" style={{ margin: '0 0 12px 0' }}>
              Khi phát hiện bạn nhắn tay trên điện thoại hoặc AI vừa đẩy câu hỏi khó, AI sẽ tự rút lui để không chen ngang. Bấm &quot;Giao lại cho AI&quot; nếu bạn muốn AI trực tiếp lại.
            </p>
            {pausedThreads.length === 0 ? (
              <div style={{ padding: '14px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px', textAlign: 'center' }}>
                Chưa có cuộc trò chuyện nào đang tạm dừng AI.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {pausedThreads.map((t) => (
                  <div key={t.threadKey} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '8px', gap: '10px', flexWrap: 'wrap' }}>
                    <div>
                      <strong style={{ color: '#0f172a', fontSize: '13px' }}>{t.candidateName}</strong>
                      <div style={{ fontSize: '12px', color: '#64748b' }}>
                        {t.reason === 'owner_takeover' ? '📱 Chủ đã nhắn tay trên điện thoại' : '❓ Đang chờ Chủ xử lý câu hỏi khó'} · {new Date(t.pausedAt).toLocaleString('vi-VN')}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ai-btn-secondary"
                      style={{ padding: '6px 10px', fontSize: '12px' }}
                      onClick={() => handleResumeThread(t.threadKey)}
                    >
                      🤖 Giao lại cho AI
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="ai-card">
            <h3 style={{ margin: '0 0 6px 0' }}>🧠 Kho kiến thức AI đã học (FAQ - {faqItems.length} mẫu)</h3>
            <p className="ai-hint" style={{ margin: '0 0 12px 0' }}>
              AI sẽ đối chiếu thêm toàn bộ câu hỏi &amp; đáp án tại đây mỗi khi tư vấn ứng viên.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0', marginBottom: '14px' }}>
              <input
                type="text"
                placeholder="Câu hỏi thường gặp của ứng viên (vd: Có xe đưa đón ở Đồng Văn không?)"
                value={newFaqQuestion}
                onChange={(e) => setNewFaqQuestion(e.target.value)}
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              />
              <textarea
                rows={2}
                placeholder="Câu trả lời chuẩn để AI học theo..."
                value={newFaqAnswer}
                onChange={(e) => setNewFaqAnswer(e.target.value)}
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              />
              <div>
                <button type="button" className="ai-btn-primary" style={{ margin: 0 }} onClick={handleAddFaq}>
                  ➕ Thêm vào Kho FAQ
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {faqItems.map((faq) => (
                <div key={faq.id} style={{ padding: '10px 12px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '8px', display: 'flex', justifyContent: 'space-between', gap: '10px', alignItems: 'flex-start' }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: '13px', color: '#0f172a' }}>
                      <strong>Hỏi:</strong> {faq.question}{' '}
                      <span style={{ fontSize: '11px', padding: '1px 6px', borderRadius: '999px', background: faq.source === 'learned' ? '#dbeafe' : '#f1f5f9', color: faq.source === 'learned' ? '#1e40af' : '#475569' }}>
                        {faq.source === 'learned' ? 'Tự học từ Chủ' : 'Nhập tay'}
                      </span>
                    </div>
                    <div style={{ fontSize: '13px', color: '#334155', marginTop: '4px' }}>
                      <strong>Đáp:</strong> {faq.answer}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ai-btn-secondary"
                    style={{ padding: '4px 8px', fontSize: '12px', color: '#dc2626', borderColor: '#fecaca' }}
                    onClick={() => handleRemoveFaq(faq.id)}
                  >
                    Xoá
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 4: CHĂM SÓC ỨNG VIÊN (ZALO WEB & MESSENGER) */}
      {activeSubTab === 'care' && (
        <div className="ai-content-section">
          <div className="ai-card" style={{ marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }}>
              <div>
                <h3 style={{ margin: '0 0 6px 0' }}>📅 Chăm sóc ứng viên tự động (Zalo Web &amp; Messenger)</h3>
                <p className="ai-hint" style={{ margin: 0 }}>
                  Bot chỉ gửi <strong>1 câu hỏi thăm / nhắc lịch</strong> đúng ngày hẹn qua Zalo Web hoặc Messenger. Khi ứng viên trả lời lại, tin nhắn nổ thẳng về điện thoại/Zalo PC để Chủ tự rep.
                </p>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="ai-btn-secondary"
                  disabled={zaloQrLoading || careRunning}
                  onClick={handleOpenZaloQr}
                >
                  {zaloQrLoading ? '⏳ Đang mở Zalo Web...' : '📱 Quét QR Zalo Web'}
                </button>
                <button
                  type="button"
                  className="ai-btn-primary"
                  style={{ margin: 0 }}
                  disabled={careRunning}
                  onClick={handleRunCareNow}
                >
                  {careRunning ? '⏳ Đang gửi...' : '🚀 Gửi chăm sóc đến hạn ngay'}
                </button>
              </div>
            </div>
          </div>

          <div className="ai-card" style={{ marginBottom: '16px' }}>
            <h3 style={{ margin: '0 0 10px 0' }}>➕ Thêm ứng viên vào lịch chăm sóc</h3>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px' }}>
              <input
                type="text"
                placeholder="Tên ứng viên *"
                value={careName}
                onChange={(e) => setCareName(e.target.value)}
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              />
              <input
                type="text"
                placeholder="SĐT Zalo (vd: 0912345678)"
                value={carePhone}
                onChange={(e) => setCarePhone(e.target.value)}
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              />
              <input
                type="text"
                placeholder="Link Facebook / Messenger (nếu dùng FB)"
                value={careFbUrl}
                onChange={(e) => setCareFbUrl(e.target.value)}
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px', marginTop: '10px' }}>
              <select
                value={careChannel}
                onChange={(e) => setCareChannel(e.target.value as 'zalo' | 'messenger')}
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              >
                <option value="zalo">📱 Nhắn qua Zalo Web</option>
                <option value="messenger">💬 Nhắn qua Facebook Messenger</option>
              </select>
              <select
                value={careStage}
                onChange={(e) => setCareStage(e.target.value as 'scheduled_interview' | 'considering' | 'working')}
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              >
                <option value="considering">🤔 Tiềm năng đang cân nhắc (4 ngày/lần)</option>
                <option value="scheduled_interview">📆 Đã hẹn phỏng vấn / Hẹn tháng sau</option>
                <option value="working">🏭 Đã đi làm (hỏi thăm giữ chân)</option>
              </select>
              <input
                type="date"
                value={careTargetDate}
                onChange={(e) => setCareTargetDate(e.target.value)}
                title="Ngày hẹn PV hoặc ngày bắt đầu đi làm"
                style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              />
            </div>
            <div style={{ display: 'flex', gap: '10px', marginTop: '10px' }}>
              <input
                type="text"
                placeholder="Ghi chú (vd: Hẹn 15/1 PV KCN Đồng Văn, ca ngày, cần xe đưa đón...)"
                value={careNotes}
                onChange={(e) => setCareNotes(e.target.value)}
                style={{ flex: 1, padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontSize: '13px' }}
              />
              <button type="button" className="ai-btn-primary" style={{ margin: 0 }} onClick={handleAddCareCandidate}>
                ➕ Lưu lịch chăm sóc
              </button>
            </div>
          </div>

          <div className="ai-card">
            <h3 style={{ margin: '0 0 12px 0' }}>📋 Danh sách ứng viên đang theo dõi ({careCandidates.length})</h3>
            {careCandidates.length === 0 ? (
              <div style={{ padding: '16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px', textAlign: 'center' }}>
                Chưa có ứng viên nào trong danh sách chăm sóc.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {careCandidates.map((c) => {
                  const stageLabel =
                    c.stage === 'scheduled_interview'
                      ? '📆 Hẹn PV'
                      : c.stage === 'working'
                        ? '🏭 Đã đi làm'
                        : c.stage === 'paused'
                          ? '⏸️ Tạm dừng'
                          : '🤔 Đang cân nhắc'
                  return (
                    <div key={c.id} style={{ padding: '12px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <strong style={{ color: '#0f172a', fontSize: '14px' }}>{c.name}</strong>
                          <span style={{ fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '999px', background: '#f1f5f9', color: '#334155' }}>
                            {c.channel === 'zalo' ? `📱 Zalo: ${c.phone}` : '💬 Messenger'}
                          </span>
                          <span style={{ fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '999px', background: '#e0f2fe', color: '#0369a1' }}>
                            {stageLabel}{c.targetDate ? ` (${c.targetDate})` : ''}
                          </span>
                          <span style={{ fontSize: '12px', color: '#64748b' }}>
                            Đã hỏi thăm: <strong>{c.followUpCount}</strong> lần
                          </span>
                        </div>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <button
                            type="button"
                            className="ai-btn-primary"
                            style={{ padding: '5px 10px', fontSize: '12px', margin: 0 }}
                            disabled={careRunning}
                            onClick={() => handleSendCareOne(c.id)}
                          >
                            📤 Gửi ngay
                          </button>
                          <button
                            type="button"
                            className="ai-btn-secondary"
                            style={{ padding: '5px 10px', fontSize: '12px' }}
                            onClick={() => handleToggleCarePause(c)}
                          >
                            {c.stage === 'paused' ? '▶️ Bật lại' : '⏸️ Dừng'}
                          </button>
                          <button
                            type="button"
                            className="ai-btn-secondary"
                            style={{ padding: '5px 10px', fontSize: '12px', color: '#dc2626', borderColor: '#fecaca' }}
                            onClick={() => handleRemoveCareCandidate(c.id)}
                          >
                            Xoá
                          </button>
                        </div>
                      </div>
                      <div style={{ fontSize: '12px', color: '#64748b' }}>
                        Lịch nhắn kế tiếp: <strong>{c.stage === 'paused' ? 'Đang tạm dừng' : new Date(c.nextFollowUpAt).toLocaleString('vi-VN')}</strong>
                        {c.notes ? ` · Ghi chú: ${c.notes}` : ''}
                      </div>
                      {c.lastMessageSent && (
                        <div style={{ fontSize: '12px', color: '#0f172a', background: '#f8fafc', padding: '6px 8px', borderRadius: '6px' }}>
                          <strong>Tin nhắn gần nhất:</strong> &quot;{c.lastMessageSent}&quot;
                        </div>
                      )}
                      {c.lastError && (
                        <div style={{ fontSize: '12px', color: '#dc2626' }}>
                          ⚠️ {c.lastError}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {joinedGroupsModal && (
        <div
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            background: 'rgba(15, 23, 42, 0.5)', zIndex: 9999,
            display: 'flex', justifyContent: 'center', alignItems: 'center',
          }}
        >
          <div
            style={{
              background: '#ffffff', color: '#0f172a', padding: '24px', borderRadius: '12px',
              width: '560px', maxWidth: '92vw', border: '1px solid #e2e8f0', boxShadow: '0 20px 45px rgba(15,23,42,0.2)',
            }}
          >
            <h3 style={{ margin: '0 0 6px 0', color: '#0f172a' }}>
              📋 Đã lấy {joinedGroupsModal.count} link nhóm của {joinedGroupsModal.username}
            </h3>
            <p style={{ margin: '0 0 12px 0', fontSize: '13px', color: '#475569' }}>
              Bấm Copy toàn bộ rồi dán thẳng vào ô danh sách nhóm ở tab <strong>Đăng bài</strong> hoặc tab <strong>Săn UV Facebook</strong>.
            </p>
            <textarea
              readOnly
              rows={12}
              value={joinedGroupsModal.groupsText}
              style={{
                width: '100%', padding: '10px 12px', borderRadius: '8px',
                border: '1px solid #cbd5e1', background: '#f8fafc', color: '#0f172a',
                fontSize: '12px', fontFamily: 'monospace', boxSizing: 'border-box', marginBottom: '14px',
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button
                type="button"
                className="ai-btn-secondary"
                onClick={() => setJoinedGroupsModal(null)}
              >
                Đóng
              </button>
              <button
                type="button"
                className="ai-btn-primary"
                style={{ margin: 0, background: joinedGroupsModal.copied ? '#16a34a' : '#2563eb' }}
                onClick={() => {
                  void navigator.clipboard.writeText(joinedGroupsModal.groupsText)
                  setJoinedGroupsModal({ ...joinedGroupsModal, copied: true })
                }}
              >
                {joinedGroupsModal.copied ? '✅ Đã Copy!' : '📋 Copy toàn bộ link'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
