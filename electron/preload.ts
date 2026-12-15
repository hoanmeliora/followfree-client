import { contextBridge, ipcRenderer } from 'electron'

const listenerMap = new WeakMap<(...args: any[]) => void, (...args: any[]) => void>()

// Expose safe APIs to React renderer
contextBridge.exposeInMainWorld('electronAPI', {
  // Auth
  login: (username: string, password: string) =>
    ipcRenderer.invoke('auth:login', { username, password }),
  register: (username: string, email: string, password: string) =>
    ipcRenderer.invoke('auth:register', { username, email, password }),
  logout: () => ipcRenderer.invoke('auth:logout'),
  getSession: () => ipcRenderer.invoke('auth:getSession'),
  getMe: () => ipcRenderer.invoke('auth:getMe'),
  changePassword: (oldPassword: string, newPassword: string) =>
    ipcRenderer.invoke('auth:changePassword', { oldPassword, newPassword }),

  // Worker
  startWorker: () => ipcRenderer.invoke('worker:start'),
  stopWorker: () => ipcRenderer.invoke('worker:stop'),
  getWorkerStatus: () => ipcRenderer.invoke('worker:getStatus'),
  getAccounts: () => ipcRenderer.invoke('worker:getAccounts'),
  addAccount: (account: any) => ipcRenderer.invoke('worker:addAccount', account),
  removeAccount: (id: string) => ipcRenderer.invoke('worker:removeAccount', id),
  updateAccountProxy: (id: string, proxy: string) => ipcRenderer.invoke('account:updateProxy', { id, proxy }),
  autoLoginPlatform: (platform: string) => ipcRenderer.invoke('account:autoLogin', platform),
  importViaAccounts: (rawInput: string) => ipcRenderer.invoke('account:importVia', rawInput),
  loginGmailOAuth: () => ipcRenderer.invoke('account:loginGmailOAuth'),
  addGmailByCookie: (cookieStr: string) => ipcRenderer.invoke('account:addGmailByCookie', cookieStr),
  openBrowser: (id: string, platform: string, cookieStr: string) => ipcRenderer.invoke('account:openBrowser', { id, platform, cookieStr }),
  selectFiles: () => ipcRenderer.invoke('dialog:openFiles'),

  // Campaigns
  createCampaign: (data: any) => ipcRenderer.invoke('campaign:create', data),
  createLocalCampaign: (data: any) => ipcRenderer.invoke('campaign:local', data),
  stopLocalCampaign: (campaignId?: string) => ipcRenderer.invoke('campaign:stopLocal', campaignId),
  getCampaigns: () => ipcRenderer.invoke('campaign:list'),
  cancelCampaign: (id: string) => ipcRenderer.invoke('campaign:cancel', id),
  previewTarget: (url: string, actionType: string) => ipcRenderer.invoke('campaign:preview', url, actionType),

  // Deposits
  getDepositInfo: () => ipcRenderer.invoke('deposit:getInfo'),
  mockDeposit: (amount: number, syntax: string) => ipcRenderer.invoke('deposit:mock', { amount, syntax }),

  // Email
  getEmailConfig: () => ipcRenderer.invoke('email:getConfig'),
  connectEmail: (email: string, password: string) => ipcRenderer.invoke('email:connect', { email, password }),
  disconnectEmail: () => ipcRenderer.invoke('email:disconnect'),

  // Reg Auto
  autoRegStart: (config: any) => ipcRenderer.invoke('autoreg:start', config),
  autoRegStop: () => ipcRenderer.invoke('autoreg:stop'),
  onAutoRegLog: (callback: (e: any, msg: string) => void) => {
    ipcRenderer.on('autoreg:log', callback);
    return () => {
      ipcRenderer.removeListener('autoreg:log', callback);
    };
  },

  // Page Farm
  pageFarmStart: (accountId: string, cookieStr: string, userAgent: string) => ipcRenderer.invoke('pagefarm:start', { accountId, cookieStr, userAgent }),
  fetchAccountJoinedGroups: (accountId: string) => ipcRenderer.invoke('account:fetchJoinedGroups', accountId),

  // Scanner (Săn khách)
  scannerGetConfig: () => ipcRenderer.invoke('scanner:getConfig'),
  scannerSaveConfig: (input: {
    industryMode?: 'RECRUITMENT' | 'SPA_BEAUTY'
    groups: string[]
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
  }) => ipcRenderer.invoke('scanner:saveConfig', input),
  scannerStart: () => ipcRenderer.invoke('scanner:start'),
  scannerStop: () => ipcRenderer.invoke('scanner:stop'),
  scannerGetLeads: () => ipcRenderer.invoke('scanner:getLeads'),
  scannerUpdateLeadStatus: (id: string, status: string) => ipcRenderer.invoke('scanner:updateLeadStatus', id, status),
  scannerClearLeads: () => ipcRenderer.invoke('scanner:clearLeads'),
  scannerGetPages: () => ipcRenderer.invoke('scanner:getPages'),
  scannerRemovePage: (id: string) => ipcRenderer.invoke('scanner:removePage', id),
  scannerClearPages: () => ipcRenderer.invoke('scanner:clearPages'),
  scannerOpenExternal: (url: string) => ipcRenderer.invoke('scanner:openExternal', url),
  scannerOpenLead: (url: string) => ipcRenderer.invoke('scanner:openLead', url),

  // AutoPost
  getAutoPostConfig: () => ipcRenderer.invoke('getAutoPostConfig'),
  setAutoPostConfig: (config: any) => ipcRenderer.invoke('setAutoPostConfig', config),

  // AI Automation
  aiGetConfig: () => ipcRenderer.invoke('ai:getConfig'),
  aiSaveConfig: (config: any) => ipcRenderer.invoke('ai:saveConfig', config),
  aiGenerateLeadComment: (data: { postContent: string; authorName: string }) =>
    ipcRenderer.invoke('ai:generateLeadComment', data),
  aiReviewFacebookPolicyContent: (data: { content: string; contentType: 'post' | 'comment' | 'ad' }) =>
    ipcRenderer.invoke('ai:reviewFacebookPolicyContent', data),
  aiListModels: (config: any) => ipcRenderer.invoke('ai:listModels', config),
  aiTestConnection: (config: any) => ipcRenderer.invoke('ai:testConnection', config),
  aiStartAutomation: () => ipcRenderer.invoke('ai:startAutomation'),
  aiStopAutomation: () => ipcRenderer.invoke('ai:stopAutomation'),
  aiStartReply: () => ipcRenderer.invoke('ai:startReply'),
  aiStopReply: () => ipcRenderer.invoke('ai:stopReply'),
  aiStartOutreach: () => ipcRenderer.invoke('ai:startOutreach'),
  aiStopOutreach: () => ipcRenderer.invoke('ai:stopOutreach'),
  aiGetAutomationStatus: () => ipcRenderer.invoke('ai:getAutomationStatus'),
  facebookToggleAutomations: (enabled: boolean) => ipcRenderer.invoke('facebook:toggleAutomations', enabled),
  aiGetVerdicts: () => ipcRenderer.invoke('ai:getVerdicts'),
  aiClearVerdicts: () => ipcRenderer.invoke('ai:clearVerdicts'),
  aiGetAccounts: () => ipcRenderer.invoke('ai:getAccounts'),
  aiGetUnreadMessageCount: (id: string) => ipcRenderer.invoke('ai:getUnreadMessageCount', id),
  aiLoginAccount: () => ipcRenderer.invoke('ai:loginAccount'),
  aiImportAccount: (rawInput: string) => ipcRenderer.invoke('ai:importAccount', rawInput),
  aiOpenAccountBrowser: (id: string) => ipcRenderer.invoke('ai:openAccountBrowser', id),
  aiDebugOpenMessenger: (id: string) => ipcRenderer.invoke('ai:debugOpenMessenger', id),
  aiGetInboxItems: () => ipcRenderer.invoke('ai:getInboxItems'),
  aiMarkInboxRead: (threadKey: string) => ipcRenderer.invoke('ai:markInboxRead', threadKey),
  aiClearInboxItems: () => ipcRenderer.invoke('ai:clearInboxItems'),
  aiOpenInboxThread: (data: { accountId: string; threadUrl: string; threadKey: string }) =>
    ipcRenderer.invoke('ai:openInboxThread', data),
  aiGetTelegramInfo: () => ipcRenderer.invoke('ai:getTelegramInfo'),
  aiTestTelegram: () => ipcRenderer.invoke('ai:testTelegram'),
  aiRestartTelegram: () => ipcRenderer.invoke('ai:restartTelegram'),
  aiUpdateAccountProxy: (id: string, proxy: string) => ipcRenderer.invoke('ai:updateAccountProxy', { id, proxy }),
  aiUpdateMessengerPin: (id: string, pin: string) => ipcRenderer.invoke('ai:updateMessengerPin', { id, pin }),
  aiUpdateTelegramGroup: (id: string, groupId: string) => ipcRenderer.invoke('ai:updateTelegramGroup', { id, groupId }),
  aiRemoveAccount: (id: string) => ipcRenderer.invoke('ai:removeAccount', id),
  aiClearDmLimit: (id: string) => ipcRenderer.invoke('ai:clearDmLimit', id),
  aiGetPendingQuestions: () => ipcRenderer.invoke('ai:getPendingQuestions'),
  aiReplyPendingQuestion: (data: { id: string; answer: string; saveAsFaq: boolean }) =>
    ipcRenderer.invoke('ai:replyPendingQuestion', data),
  aiDismissPendingQuestion: (id: string) => ipcRenderer.invoke('ai:dismissPendingQuestion', id),
  aiGetPausedThreads: () => ipcRenderer.invoke('ai:getPausedThreads'),
  aiResumeThread: (threadKey: string) => ipcRenderer.invoke('ai:resumeThread', threadKey),
  aiGetFaqItems: () => ipcRenderer.invoke('ai:getFaqItems'),
  aiAddFaqItem: (data: { question: string; answer: string }) => ipcRenderer.invoke('ai:addFaqItem', data),
  aiUpdateFaqItem: (data: { id: string; question: string; answer: string }) =>
    ipcRenderer.invoke('ai:updateFaqItem', data),
  aiRemoveFaqItem: (id: string) => ipcRenderer.invoke('ai:removeFaqItem', id),
  aiSelectBackupFolder: () => ipcRenderer.invoke('ai:selectBackupFolder'),
  aiRunDriveBackupNow: () => ipcRenderer.invoke('ai:runDriveBackupNow'),
  aiExportBackupFile: () => ipcRenderer.invoke('ai:exportBackupFile'),
  aiImportBackupFile: () => ipcRenderer.invoke('ai:importBackupFile'),
  aiGetCareCandidates: () => ipcRenderer.invoke('ai:getCareCandidates'),
  aiAddCareCandidate: (input: any) => ipcRenderer.invoke('ai:addCareCandidate', input),
  aiUpdateCareCandidate: (id: string, patch: any) => ipcRenderer.invoke('ai:updateCareCandidate', { id, patch }),
  aiRemoveCareCandidate: (id: string) => ipcRenderer.invoke('ai:removeCareCandidate', id),
  aiOpenZaloQr: () => ipcRenderer.invoke('ai:openZaloQr'),
  aiRunCareNow: () => ipcRenderer.invoke('ai:runCareNow'),
  aiSendCareOne: (id: string) => ipcRenderer.invoke('ai:sendCareOne', id),

  // Window controls
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  maximizeWindow: () => ipcRenderer.send('window:maximize'),
  hideWindow: () => ipcRenderer.send('window:hide'),
  closeWindow: () => ipcRenderer.send('window:close'),
  checkUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
  installUpdate: () => ipcRenderer.invoke('app:installUpdate'),
  openReleasePage: () => ipcRenderer.invoke('app:openReleasePage'),
  getVersion: () => ipcRenderer.invoke('app:getVersion'),
  getRecentLogs: () => ipcRenderer.invoke('app:getRecentLogs'),


  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (settings: any) => ipcRenderer.invoke('settings:update', settings),
  cleanProfilesCacheNow: () => ipcRenderer.invoke('settings:cleanCacheNow'),

  // Listen to events from main process
  on: (channel: string, callback: (...args: any[]) => void) => {
    const wrapped = (_event: any, ...args: any[]) => callback(...args)
    listenerMap.set(callback, wrapped)
    ipcRenderer.on(channel, wrapped)
  },
  off: (channel: string, callback: (...args: any[]) => void) => {
    const wrapped = listenerMap.get(callback) || callback
    ipcRenderer.removeListener(channel, wrapped)
  },
  onScannerEvent: (channel: 'scanner:new_lead' | 'scanner:status' | 'scanner:log' | 'scanner:pages_updated', callback: (data: any) => void) => {
    const listener = (_event: unknown, data: any) => callback(data)
    ipcRenderer.on(channel, listener)
    return () => {
      ipcRenderer.removeListener(channel, listener)
    }
  },
})
