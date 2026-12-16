import React, { useState, useEffect } from 'react'
import { LoginPage } from './pages/LoginPage'
import { DashboardPage } from './pages/DashboardPage'
import './App.css'

interface Session {
  token: string
  user: {
    id: string
    username: string
    email: string
    role: string
    points: number
    balance: number
  }
}

declare global {
  interface Window {
    electronAPI: {
      login: (username: string, password: string) => Promise<any>
      register: (username: string, email: string, password: string) => Promise<any>
      logout: () => Promise<any>
      getSession: () => Promise<Session | null>
      getMe: () => Promise<any>
      changePassword: (oldP: string, newP: string) => Promise<any>

      startWorker: () => Promise<any>
      stopWorker: () => Promise<any>
      getWorkerStatus: () => Promise<any>
      getAccounts: () => Promise<any[]>
      addAccount: (account: any) => Promise<any>
      removeAccount: (id: string) => Promise<any>
      updateAccountProxy?: (id: string, proxy: string) => Promise<{ success: boolean; error?: string; account?: any }>
      autoLoginPlatform: (platform: string) => Promise<any>
      importViaAccounts?: (rawInput: string) => Promise<{ success: boolean; added: number; error?: string }>
      loginGmailOAuth: () => Promise<any>
      addGmailByCookie: (cookieStr: string) => Promise<any>
      openBrowser: (id: string, platform: string, cookieStr: string) => Promise<any>

      createCampaign: (data: any) => Promise<any>
      createLocalCampaign?: (data: any) => Promise<any>
      stopLocalCampaign?: (campaignId?: string) => Promise<any>
      getVersion?: () => Promise<string>
      getCampaigns: () => Promise<any>
      getSettings: () => Promise<any>
      updateSettings: (settings: any) => Promise<any>
      cancelCampaign: (id: string) => Promise<any>
      previewTarget: (url: string, actionType: string) => Promise<any>

      getDepositInfo: () => Promise<any>
      mockDeposit: (amount: number, syntax: string) => Promise<any>

      getEmailConfig: () => Promise<any>
      connectEmail: (email: string, password: string) => Promise<any>
      disconnectEmail: () => Promise<any>

      autoRegStart: (config: any) => Promise<any>
      autoRegStop: () => Promise<any>
      onAutoRegLog: (cb: (e: any, msg: string) => void) => () => void

      scannerGetConfig: () => Promise<{
        industryMode?: 'RECRUITMENT' | 'SPA_BEAUTY'
        groupSourceMode?: 'keywords' | 'joined'
        groups: string[]
        groupsByKeyword?: string[]
        joinedGroups?: string[]
        keywords: string[]
        intentKeywords?: string[]
        commentKeywords?: string[]
        excludeKeywords?: string[]
        autoFilterSpam?: boolean
        scanComments?: boolean
        scanCompetitorPages?: boolean
        competitorPageKeywords?: string[]
        maxPostAgeDays?: number
        maxPostLength?: number
        intervalMinutes: number
        isRunning: boolean
        notifyRecipient?: string
      }>
      scannerSaveConfig: (input: {
        industryMode?: 'RECRUITMENT' | 'SPA_BEAUTY'
        groupSourceMode?: 'keywords' | 'joined'
        groups: string[]
        groupsByKeyword?: string[]
        joinedGroups?: string[]
        keywords: string[]
        intentKeywords?: string[]
        commentKeywords?: string[]
        excludeKeywords?: string[]
        autoFilterSpam?: boolean
        scanComments?: boolean
        scanCompetitorPages?: boolean
        competitorPageKeywords?: string[]
        maxPostAgeDays?: number
        maxPostLength?: number
        intervalMinutes: number
        notifyRecipient?: string
      }) => Promise<{ success: boolean; error?: string }>
      scannerStart: () => Promise<{ success: boolean; error?: string }>
      scannerStop: () => Promise<{ success: boolean }>
      scannerGetLeads: () => Promise<Array<{
        id: string; groupName?: string; authorName: string; authorUrl?: string; content: string
        postUrl: string; postTimeText?: string; matchedKeywords: string[]; timestamp: number; status: 'new' | 'read' | 'contacted'
      }>>
      scannerUpdateLeadStatus: (id: string, status: 'new' | 'read' | 'contacted') => Promise<{ success: boolean }>
      scannerClearLeads: () => Promise<{ success: boolean }>
      scannerGetPages?: () => Promise<Array<{
        id: string; name: string; pageUrl: string; matchedKeyword?: string; lastPostUrl?: string
        leadsFoundCount: number; hasActivePosts: boolean; lastScannedAt: number
      }>>
      scannerRemovePage?: (id: string) => Promise<{ success: boolean }>
      scannerClearPages?: () => Promise<{ success: boolean }>
      scannerOpenExternal: (url: string) => Promise<{ success: boolean }>
      scannerOpenLead: (url: string) => Promise<{ success: boolean; error?: string; account?: string }>
      onScannerEvent: (channel: 'scanner:new_lead' | 'scanner:status' | 'scanner:log' | 'scanner:pages_updated', cb: (data: any) => void) => () => void

      aiGetConfig: () => Promise<any>
      aiSaveConfig: (config: any) => Promise<{ success: boolean; error?: string }>
      aiGenerateLeadComment: (data: { postContent: string; authorName: string }) => Promise<{ success: boolean; comment?: string; error?: string }>
      aiReviewFacebookPolicyContent: (data: { content: string; contentType: 'post' | 'comment' | 'ad' }) => Promise<{
        success: boolean; risk?: 'low' | 'medium' | 'high'; summary?: string; error?: string
        issues?: Array<{ policyArea: string; severity: 'low' | 'medium' | 'high'; evidence: string; reason: string; suggestion: string }>
      }>
      aiListModels?: (config: any) => Promise<{ success: boolean; models: Array<{ id: string; label: string }>; error?: string }>
      aiTestConnection?: (config: any) => Promise<{ success: boolean; usedModel?: string; reply?: string; error?: string }>
      aiGetVerdicts?: () => Promise<any[]>
      aiClearVerdicts?: () => Promise<{ success: boolean }>
      aiStartAutomation?: () => Promise<{ success: boolean; error?: string }>
      aiStopAutomation?: () => Promise<{ success: boolean }>
      aiStartReply?: () => Promise<{ success: boolean; error?: string }>
      aiStopReply?: () => Promise<{ success: boolean }>
      aiStartOutreach?: () => Promise<{ success: boolean; error?: string }>
      aiStopOutreach?: () => Promise<{ success: boolean }>
      aiGetAutomationStatus?: () => Promise<{
        running: boolean
        busy: boolean
        replyRunning?: boolean
        replyBusy?: boolean
        outreachRunning?: boolean
        outreachBusy?: boolean
        autoReplyMessages?: boolean
        logs?: Array<{ time: string; message: string }>
      }>
      facebookToggleAutomations?: (enabled: boolean) => Promise<{ success: boolean; error?: string }>
      aiGetAccounts?: () => Promise<any[]>
      aiGetUnreadMessageCount?: (id: string) => Promise<{ count: number; error?: string }>
      aiLoginAccount?: () => Promise<{ success: boolean; account?: any; error?: string }>
      aiImportAccount?: (rawInput: string) => Promise<{ success: boolean; added: number; accounts?: any[]; error?: string }>
      aiOpenAccountBrowser?: (id: string) => Promise<{ success: boolean; error?: string }>
      aiDebugOpenMessenger?: (id: string) => Promise<{ success: boolean; error?: string; unreadCount?: number }>
      aiGetInboxItems?: () => Promise<any[]>
      aiMarkInboxRead?: (threadKey: string) => Promise<{ success: boolean }>
      aiClearInboxItems?: () => Promise<{ success: boolean }>
      aiOpenInboxThread?: (data: { accountId: string; threadUrl: string; threadKey: string }) => Promise<{ success: boolean; error?: string }>
      aiGetTelegramInfo?: () => Promise<{ running: boolean; enabled: boolean; hasToken: boolean; hasDefaultGroup: boolean; botUsername?: string; lastError?: string }>
      aiTestTelegram?: () => Promise<{ success: boolean; botUsername?: string; error?: string }>
      aiRestartTelegram?: () => Promise<{ running: boolean; enabled: boolean; hasToken: boolean; hasDefaultGroup: boolean; botUsername?: string; lastError?: string }>
      fetchAccountJoinedGroups?: (accountId: string) => Promise<{ success: boolean; groups: string[]; error?: string }>
      aiUpdateAccountProxy?: (id: string, proxy: string) => Promise<{ success: boolean; account?: any }>
      aiUpdateMessengerPin?: (id: string, pin: string) => Promise<{ success: boolean }>
      aiUpdateTelegramGroup?: (id: string, groupId: string) => Promise<{ success: boolean }>
      aiRemoveAccount?: (id: string) => Promise<{ success: boolean }>
      aiClearDmLimit?: (id: string) => Promise<{ success: boolean }>
      aiGetPendingQuestions?: () => Promise<any[]>
      aiReplyPendingQuestion?: (data: { id: string; answer: string; saveAsFaq: boolean }) => Promise<{ success: boolean; error?: string }>
      aiDismissPendingQuestion?: (id: string) => Promise<{ success: boolean }>
      aiGetPausedThreads?: () => Promise<any[]>
      aiResumeThread?: (threadKey: string) => Promise<{ success: boolean }>
      aiGetFaqItems?: () => Promise<any[]>
      aiAddFaqItem?: (data: { question: string; answer: string }) => Promise<{ success: boolean; item?: any }>
      aiUpdateFaqItem?: (data: { id: string; question: string; answer: string }) => Promise<{ success: boolean }>
      aiRemoveFaqItem?: (id: string) => Promise<{ success: boolean }>
      aiSelectBackupFolder?: () => Promise<{ canceled: boolean; dir?: string; backupRes?: { success: boolean; error?: string } }>
      aiRunDriveBackupNow?: () => Promise<{ success: boolean; filePath?: string; error?: string }>
      aiExportBackupFile?: () => Promise<{ canceled: boolean; success?: boolean; filePath?: string; error?: string }>
      aiImportBackupFile?: () => Promise<{ canceled: boolean; success?: boolean; error?: string }>
      aiGetCareCandidates?: () => Promise<any[]>
      aiAddCareCandidate?: (input: any) => Promise<{ success: boolean; item?: any }>
      aiUpdateCareCandidate?: (id: string, patch: any) => Promise<{ success: boolean; item?: any }>
      aiRemoveCareCandidate?: (id: string) => Promise<{ success: boolean }>
      aiOpenZaloQr?: () => Promise<{ success: boolean; error?: string }>
      aiRunCareNow?: () => Promise<{ success: boolean; sentCount: number; failedCount: number; error?: string }>
      aiSendCareOne?: (id: string) => Promise<{ success: boolean; sentCount: number; failedCount: number; error?: string }>

      minimizeWindow: () => void
      maximizeWindow: () => void
      hideWindow: () => void
      closeWindow: () => void
      cleanProfilesCacheNow?: () => Promise<{ success: boolean; cleanedProfiles: number; freedMB: number }>
      getRecentLogs: () => Promise<any[]>
      on: (channel: string, cb: (...args: any[]) => void) => void
      off: (channel: string, cb: (...args: any[]) => void) => void
    }
  }
}

const LOCAL_SESSION: Session = {
  token: 'local-offline-token',
  user: {
    id: 'local_user',
    username: 'Admin',
    email: 'local@device',
    role: 'ADMIN',
    points: 999999,
    balance: 999999,
  },
}

function App() {
  const [session, setSession] = useState<Session>(LOCAL_SESSION)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    // Tự động nạp session đã lưu hoặc dùng phiên làm việc local mặc định
    window.electronAPI?.getSession().then((saved) => {
      setSession(saved && saved.user ? saved : LOCAL_SESSION)
      setLoading(false)
    }).catch(() => {
      setSession(LOCAL_SESSION)
      setLoading(false)
    })

    const handleAuthExpired = async () => {
      // Chế độ công cụ cá nhân offline: bỏ qua sự kiện hết hạn token
      console.warn('Bỏ qua sự kiện auth:expired trong chế độ tool cá nhân offline')
    }

    window.electronAPI?.on('auth:expired', handleAuthExpired)
    return () => {
      window.electronAPI?.off('auth:expired', handleAuthExpired)
    }
  }, [])

  const handleLogin = (newSession: Session) => setSession(newSession)

  const handleLogout = async () => {
    await window.electronAPI?.logout()
    setSession(LOCAL_SESSION)
  }

  if (loading) {
    return (
      <div className="loading-screen">
        <div className="spinner" />
        <p>Đang khởi động...</p>
      </div>
    )
  }

  // Luôn mở trực tiếp Dashboard, ẩn hoàn toàn màn hình đăng nhập/đăng ký
  return <DashboardPage session={session} onLogout={handleLogout} onSessionUpdate={handleLogin} />
}

export default App
