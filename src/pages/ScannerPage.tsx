import { useCallback, useEffect, useMemo, useState } from 'react'
import './ScannerPage.css'

type LeadStatus = 'new' | 'read' | 'contacted'
type StatusFilter = 'all' | LeadStatus
type IndustryMode = 'RECRUITMENT' | 'SPA_BEAUTY'

interface DiscoveredPage {
  id: string
  name: string
  pageUrl: string
  matchedKeyword?: string
  lastPostUrl?: string
  leadsFoundCount: number
  hasActivePosts: boolean
  lastScannedAt: number
}

interface ModePreset {
  keywordsText: string
  commentKeywordsText: string
  excludeKeywordsText: string
  maxPostLength: number
  keywordsPlaceholder: string
  commentKeywordsPlaceholder: string
  excludeKeywordsPlaceholder: string
  lengthLabel: string
  lengthHint: string
}

const MODE_PRESETS: Record<IndustryMode, ModePreset> = {
  RECRUITMENT: {
    keywordsText: 'tìm việc\ncần việc\nxin việc\ncông nhân thời vụ\nviệc làm',
    commentKeywordsText: 'ib e với\nquan tâm\ncòn tuyển ko\ncó giới hạn độ tuổi không\nbao nhiêu tuổi\nnhận nam ko\nchấm\n.\nxin info\nở đâu ạ',
    excludeKeywordsText: 'tuyển dụng\ntuyển gấp\nthu nhập\nmức lương\nyêu cầu hồ sơ\nxả kho\nsẵn hàng\nlắp mạng\nlắp wifi\nfpt\nviettel\nmỗi mẫu\nsale rẻ\nthanh lý\ntrả góp\nliệt sĩ\ntai nạn\ntừ thiện\nbán\ntài xỉu\nvay vốn',
    maxPostLength: 30,
    keywordsPlaceholder: 'tìm việc\ncần việc\nxin việc\ncông nhân thời vụ',
    commentKeywordsPlaceholder: 'ib e với\nquan tâm\ncòn tuyển ko\nbao nhiêu tuổi\nnhận nam ko\nchấm\n.',
    excludeKeywordsPlaceholder: 'tuyển dụng\ntuyển gấp\nthu nhập\nmức lương\nxả kho\nsale rẻ\nthanh lý',
    lengthLabel: '📏 Giới hạn số từ tối đa của bài viết (Mặc định 30 từ):',
    lengthHint: '* Bài viết của người tìm việc thật thường ngắn (dưới 30 từ). Bài dài nhiều hơn 30 từ chắc chắn là JD tuyển dụng của HR. Mặc định 30 từ để loại bỏ toàn bộ bài tuyển dụng dài của bọn HR.'
  },
  SPA_BEAUTY: {
    keywordsText: 'trị mụn\nnặn mụn\ntriệt lông\ntắm trắng\nchăm sóc da\nda bị nám\nxin review spa\nspa nào uy tín\nlàm nail\nnối mi\ngội đầu dưỡng sinh\npeel da',
    commentKeywordsText: 'giá sao ạ\nxin giá\ninbox e\nib giá\nở đâu vậy ạ\nđịa chỉ ở đâu\ntư vấn em với\nliệu trình mấy buổi\ncó đau không',
    excludeKeywordsText: 'tuyển mẫu\ntuyển học viên\nkhóa học spa\nsỉ mỹ phẩm\nkem trộn\nthanh lý giường spa\nthanh lý máy spa\nsang nhượng spa\ntuyển dụng\ntuyển gấp',
    maxPostLength: 100,
    keywordsPlaceholder: 'trị mụn\nnặn mụn\ntriệt lông\ntắm trắng\nchăm sóc da\nxin review spa',
    commentKeywordsPlaceholder: 'giá sao ạ\nxin giá\nib giá\nở đâu vậy ạ\nđịa chỉ ở đâu\ntư vấn em với',
    excludeKeywordsPlaceholder: 'tuyển mẫu\ntuyển học viên\nkhóa học spa\nsỉ mỹ phẩm\nthanh lý máy spa',
    lengthLabel: '📏 Giới hạn số từ tối đa của bài viết (Mặc định 100 từ):',
    lengthHint: '* Khách hỏi review spa, kinh nghiệm làm đẹp thường viết bài ngắn vừa phải. Bài dài hơn 100 từ thường là bài quảng cáo dịch vụ/bài PR của Spa đối thủ.'
  }
}

interface Lead {
  id: string
  groupName?: string
  authorName: string
  authorUrl?: string
  content: string
  postUrl: string
  postTimeText?: string
  matchedKeywords: string[]
  timestamp: number
  status: LeadStatus
  suggestedComment?: string
}

interface ScannerLogEntry {
  time: string
  message: string
}

const MAX_UI_LOGS = 100
const STATUS_LABEL: Record<LeadStatus, string> = {
  new: 'Mới',
  read: 'Đã xem',
  contacted: 'Đã liên hệ',
}

const splitLines = (value: string): string[] =>
  value.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Highlight keywords as React nodes (no dangerouslySetInnerHTML -> no XSS from scraped content). */
function HighlightedText({ text, keywords }: { text: string; keywords: string[] }) {
  if (keywords.length === 0) return <>{text}</>
  const pattern = new RegExp(`(${keywords.map(escapeRegExp).join('|')})`, 'gi')
  const parts = text.split(pattern)
  return (
    <>
      {parts.map((part, index) =>
        keywords.some((k) => k.toLowerCase() === part.toLowerCase())
          ? <mark key={index} className="scanner-mark">{part}</mark>
          : <span key={index}>{part}</span>,
      )}
    </>
  )
}

function notifyNewLead(lead: Lead): void {
  if (typeof Notification === 'undefined') return
  const show = () => new Notification('🎯 Có khách mới', { body: `${lead.authorName}: ${lead.content.slice(0, 100)}` })
  if (Notification.permission === 'granted') show()
  else if (Notification.permission !== 'denied') Notification.requestPermission().then((p) => p === 'granted' && show())
}

function extractPostId(url?: string): string | null {
  if (!url) return null
  const trimmed = url.trim()
  const m = trimmed.match(/\/(?:posts|permalink)\/([a-zA-Z0-9]+)/i) ||
            trimmed.match(/multi_permalinks=([a-zA-Z0-9]+)/i) ||
            trimmed.match(/story_fbid=([a-zA-Z0-9]+)/i) ||
            trimmed.match(/[?&]set=gm\.([a-zA-Z0-9]+)/i) ||
            trimmed.match(/[?&]fbid=([a-zA-Z0-9]+)/i) ||
            trimmed.match(/\/(?:videos|reel)\/([a-zA-Z0-9]+)/i) ||
            trimmed.match(/[?&]v=([a-zA-Z0-9]+)/i)
  return m ? m[1] : null
}

function normalizeContent(content?: string): string {
  if (!content) return ''
  return content
    .split(/💬\s*ỨNG VIÊN BÌNH LUẬN XIN VIỆC|\[Ứng viên bình luận xin việc\]/i)[0]
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]/g, '')
}

function normalizeAuthor(name?: string): string {
  if (!name) return ''
  return name
    .replace(/^📌\s*/, '')
    .replace(/^💬\s*/, '')
    .replace(/\s*\(\d+\s*cmt xin việc\)/i, '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]/g, '')
    .trim()
}

function extractGroup(url?: string, groupName?: string): string {
  if (url) {
    const m = url.match(/groups\/([^/?#]+)/i)
    if (m) return m[1].toLowerCase()
  }
  if (groupName && groupName !== 'Nhóm') {
    return groupName.trim().toLowerCase()
  }
  return ''
}

function isSameLead(a: Lead, b: Lead): boolean {
  if (!a || !b) return false
  if (a.id && b.id && a.id === b.id) return true

  // Kiểm tra nhóm: Nếu 2 bài thuộc 2 NHÓM KHÁC NHAU RÕ RÀNG -> Cho phép lưu cả hai (nhiều nhóm khác nhau thì được)
  const groupA = extractGroup(a.postUrl, a.groupName)
  const groupB = extractGroup(b.postUrl, b.groupName)
  if (groupA && groupB && groupA !== groupB) {
    return false
  }

  // TRONG CÙNG MỘT NHÓM: TUYỆT ĐỐI KHÔNG ĐƯỢC TRÙNG 1 BÀI VIẾT
  const pA = extractPostId(a.postUrl) || (a.id.startsWith('fb_') && !a.id.startsWith('fb_cmt_') ? a.id.replace('fb_', '') : null)
  const pB = extractPostId(b.postUrl) || (b.id.startsWith('fb_') && !b.id.startsWith('fb_cmt_') ? b.id.replace('fb_', '') : null)
  if (pA && pB && pA.toLowerCase() === pB.toLowerCase()) return true

  const urlA = (a.postUrl || '').replace(/^https?:\/\//i, '').replace(/^(?:www|m|web)\./i, '').split('?')[0].split('#')[0].replace(/\/+$/, '')
  const urlB = (b.postUrl || '').replace(/^https?:\/\//i, '').replace(/^(?:www|m|web)\./i, '').split('?')[0].split('#')[0].replace(/\/+$/, '')
  if (urlA && urlB && urlA === urlB && !urlA.endsWith('/groups')) return true

  const isCmtA = a.id.startsWith('fb_cmt_') || a.content.includes('[Ứng viên bình luận xin việc]')
  const isCmtB = b.id.startsWith('fb_cmt_') || b.content.includes('[Ứng viên bình luận xin việc]')
  if (isCmtA !== isCmtB) {
    if (pA && pB && pA.toLowerCase() === pB.toLowerCase()) return true
    if (urlA && urlB && urlA === urlB && !urlA.endsWith('/groups')) return true
  }

  const cA = normalizeContent(a.content)
  const cB = normalizeContent(b.content)
  if (cA.length >= 25 && cB.length >= 25) {
    if (cA === cB) return true
    const minLen = Math.min(cA.length, cB.length)
    if (minLen >= 40 && cA.slice(0, 50) === cB.slice(0, 50)) return true
  }

  const authA = normalizeAuthor(a.authorName)
  const authB = normalizeAuthor(b.authorName)
  const isAnonA = !authA || /nguoithamgiaandanh|thanhviennhom|anonymous|thanhvienandanh/.test(authA)
  const isAnonB = !authB || /nguoithamgiaandanh|thanhviennhom|anonymous|thanhvienandanh/.test(authB)
  if (!isAnonA && !isAnonB && authA === authB) {
    if (cA.length >= 20 && cB.length >= 20 && cA.slice(0, 25) === cB.slice(0, 25)) return true
  }

  return false
}

export function ScannerPage() {
  const [industryMode, setIndustryMode] = useState<IndustryMode>('RECRUITMENT')
  const [groupSourceMode, setGroupSourceMode] = useState<'keywords' | 'joined'>('keywords')
  const [configTab, setConfigTab] = useState<'target' | 'filters'>('target')
  const [groupsText, setGroupsText] = useState('')
  const [joinedGroupsText, setJoinedGroupsText] = useState('')
  const [keywordsText, setKeywordsText] = useState('')
  const [commentKeywordsText, setCommentKeywordsText] = useState('')
  const [excludeKeywordsText, setExcludeKeywordsText] = useState('')
  const [autoFilterSpam, setAutoFilterSpam] = useState(true)
  const [scanComments, setScanComments] = useState(true)
  const [scanCompetitorPages, setScanCompetitorPages] = useState(false)
  const [competitorPageKeywordsText, setCompetitorPageKeywordsText] = useState('')
  const [maxPostAgeDays, setMaxPostAgeDays] = useState(3)
  const [maxPostLength, setMaxPostLength] = useState(30)
  const [intervalMinutes, setIntervalMinutes] = useState(1)
  const [recipient, setRecipient] = useState('')
  const [isRunning, setIsRunning] = useState(false)
  const [isScanning, setIsScanning] = useState(false)
  const [leads, setLeads] = useState<Lead[]>([])
  const [logs, setLogs] = useState<ScannerLogEntry[]>([])
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [message, setMessage] = useState<{ text: string; kind: 'error' | 'success' } | null>(null)
  const [generatingAiId, setGeneratingAiId] = useState<string | null>(null)
  const [discoveredPages, setDiscoveredPages] = useState<DiscoveredPage[]>([])
  const [showPagesModal, setShowPagesModal] = useState(false)
  const [pageSearchQuery, setPageSearchQuery] = useState('')

  useEffect(() => {
    const api = window.electronAPI
    api.scannerGetConfig().then((config) => {
      const mode = config.industryMode || 'RECRUITMENT'
      setIndustryMode(mode)
      setGroupSourceMode(config.groupSourceMode || 'keywords')
      setGroupsText((config.groupsByKeyword ?? (config.groupSourceMode !== 'joined' ? config.groups : [])).join('\n'))
      setJoinedGroupsText((config.joinedGroups ?? (config.groupSourceMode === 'joined' ? config.groups : [])).join('\n'))
      setKeywordsText(config.keywords.join('\n'))
      setCommentKeywordsText((config.commentKeywords ?? []).join('\n'))
      setExcludeKeywordsText((config.excludeKeywords ?? []).join('\n'))
      setAutoFilterSpam(config.autoFilterSpam !== false)
      setScanComments(config.scanComments !== false)
      setScanCompetitorPages(Boolean(config.scanCompetitorPages))
      setCompetitorPageKeywordsText((config.competitorPageKeywords ?? []).join('\n'))
      setMaxPostAgeDays(config.maxPostAgeDays ?? 3)
      setMaxPostLength(config.maxPostLength ?? (mode === 'SPA_BEAUTY' ? 100 : 30))
      setIntervalMinutes(config.intervalMinutes)
      setRecipient(config.notifyRecipient ?? '')
      setIsRunning(config.isRunning)
    })
    api.scannerGetLeads().then((raw) => {
      const deduped: Lead[] = []
      for (const l of raw) {
        if (!deduped.some((existing) => isSameLead(existing, l))) {
          deduped.push(l)
        }
      }
      setLeads(deduped)
    })
    api.scannerGetPages?.().then((pages) => {
      if (Array.isArray(pages)) setDiscoveredPages(pages)
    })

    const disposers = [
      api.onScannerEvent('scanner:new_lead', (lead: Lead) => {
        setLeads((prev) => (prev.some((l) => isSameLead(l, lead)) ? prev : [lead, ...prev]))
        notifyNewLead(lead)
      }),
      api.onScannerEvent('scanner:status', (s: { isRunning: boolean; scanning: boolean }) => {
        setIsRunning(s.isRunning)
        setIsScanning(s.scanning)
      }),
      api.onScannerEvent('scanner:log', (entry: ScannerLogEntry) =>
        setLogs((prev) => [entry, ...prev].slice(0, MAX_UI_LOGS)),
      ),
      api.onScannerEvent('scanner:pages_updated', (pages: DiscoveredPage[]) => {
        if (Array.isArray(pages)) setDiscoveredPages(pages)
      }),
    ]
    return () => disposers.forEach((dispose) => dispose())
  }, [])

  const saveConfig = useCallback(async (): Promise<boolean> => {
    const result = await window.electronAPI.scannerSaveConfig({
      industryMode,
      groupSourceMode,
      groups: splitLines(groupSourceMode === 'joined' ? joinedGroupsText : groupsText),
      groupsByKeyword: splitLines(groupsText),
      joinedGroups: splitLines(joinedGroupsText),
      keywords: splitLines(keywordsText),
      commentKeywords: splitLines(commentKeywordsText),
      excludeKeywords: splitLines(excludeKeywordsText),
      autoFilterSpam,
      scanComments,
      scanCompetitorPages,
      competitorPageKeywords: splitLines(competitorPageKeywordsText),
      maxPostAgeDays,
      maxPostLength,
      intervalMinutes,
      notifyRecipient: recipient,
    })
    if (!result.success) {
      setMessage({ text: result.error ?? 'Lưu thất bại', kind: 'error' })
      return false
    }
    const saved = await window.electronAPI.scannerGetConfig()
    setIndustryMode(saved.industryMode || 'RECRUITMENT')
    setGroupSourceMode(saved.groupSourceMode || 'keywords')
    setGroupsText((saved.groupsByKeyword ?? (saved.groupSourceMode !== 'joined' ? saved.groups : [])).join('\n'))
    setJoinedGroupsText((saved.joinedGroups ?? (saved.groupSourceMode === 'joined' ? saved.groups : [])).join('\n'))
    setKeywordsText(saved.keywords.join('\n'))
    setCommentKeywordsText((saved.commentKeywords ?? []).join('\n'))
    setExcludeKeywordsText((saved.excludeKeywords ?? []).join('\n'))
    setAutoFilterSpam(saved.autoFilterSpam !== false)
    setScanComments(saved.scanComments !== false)
    setScanCompetitorPages(Boolean(saved.scanCompetitorPages))
    setCompetitorPageKeywordsText((saved.competitorPageKeywords ?? []).join('\n'))
    setMaxPostAgeDays(saved.maxPostAgeDays ?? 3)
    setMaxPostLength(saved.maxPostLength ?? (saved.industryMode === 'SPA_BEAUTY' ? 100 : 30))
    setIntervalMinutes(saved.intervalMinutes)
    setRecipient(saved.notifyRecipient ?? '')
    setMessage({
      text: `Đã lưu cấu hình [${saved.industryMode === 'SPA_BEAUTY' ? '💆 Spa & Làm Đẹp' : '🎯 Tuyển Dụng & Việc Làm'}]`,
      kind: 'success',
    })
    return true
  }, [industryMode, groupSourceMode, groupsText, joinedGroupsText, keywordsText, commentKeywordsText, excludeKeywordsText, autoFilterSpam, scanComments, scanCompetitorPages, competitorPageKeywordsText, maxPostAgeDays, maxPostLength, intervalMinutes, recipient])

  const switchIndustryMode = (targetMode: IndustryMode) => {
    if (targetMode === industryMode) return

    // 1. Lưu cấu hình hiện tại của mode cũ vào localStorage để tránh mất dữ liệu
    try {
      const currentDraft = {
        groupsText,
        keywordsText,
        commentKeywordsText,
        excludeKeywordsText,
        competitorPageKeywordsText,
        maxPostLength,
      }
      localStorage.setItem(`scanner_draft_${industryMode}`, JSON.stringify(currentDraft))
    } catch { }

    // 2. Nạp bản nháp đã lưu của targetMode hoặc nạp Preset chuẩn
    try {
      const savedTarget = localStorage.getItem(`scanner_draft_${targetMode}`)
      if (savedTarget) {
        const parsed = JSON.parse(savedTarget)
        if (parsed.keywordsText !== undefined) setKeywordsText(parsed.keywordsText)
        if (parsed.commentKeywordsText !== undefined) setCommentKeywordsText(parsed.commentKeywordsText)
        if (parsed.excludeKeywordsText !== undefined) setExcludeKeywordsText(parsed.excludeKeywordsText)
        if (parsed.competitorPageKeywordsText !== undefined) setCompetitorPageKeywordsText(parsed.competitorPageKeywordsText)
        if (parsed.maxPostLength !== undefined) setMaxPostLength(parsed.maxPostLength)
        if (parsed.groupsText !== undefined && parsed.groupsText.trim()) setGroupsText(parsed.groupsText)
      } else {
        const preset = MODE_PRESETS[targetMode]
        setKeywordsText(preset.keywordsText)
        setCommentKeywordsText(preset.commentKeywordsText)
        setExcludeKeywordsText(preset.excludeKeywordsText)
        setMaxPostLength(preset.maxPostLength)
      }
    } catch {
      const preset = MODE_PRESETS[targetMode]
      setKeywordsText(preset.keywordsText)
      setCommentKeywordsText(preset.commentKeywordsText)
      setExcludeKeywordsText(preset.excludeKeywordsText)
      setMaxPostLength(preset.maxPostLength)
    }

    setIndustryMode(targetMode)
    setMessage({
      text: `Đã chuyển sang chế độ: ${targetMode === 'SPA_BEAUTY' ? '💆 Spa & Làm Đẹp' : '🎯 Tuyển Dụng & Việc Làm'}`,
      kind: 'success',
    })
  }

  const toggleScanner = async () => {
    if (isRunning) {
      await window.electronAPI.scannerStop()
      return
    }
    if (!(await saveConfig())) return
    const result = await window.electronAPI.scannerStart()
    if (!result.success) setMessage({ text: result.error ?? 'Không thể bắt đầu', kind: 'error' })
  }

  const changeStatus = async (id: string, status: LeadStatus) => {
    await window.electronAPI.scannerUpdateLeadStatus(id, status)
    setLeads((prev) => prev.map((l) => (l.id === id ? { ...l, status } : l)))
  }

  const openPost = async (lead: Lead) => {
    const result = await window.electronAPI.scannerOpenLead(lead.postUrl)
    if (!result.success) {
      setMessage({ text: result.error ?? 'Không mở được bài viết bằng tài khoản Facebook AI', kind: 'error' })
      return
    }
    if (lead.status === 'new') await changeStatus(lead.id, 'read')
  }

  const clearAll = async () => {
    if (!window.confirm('Xóa toàn bộ danh sách khách đã bắt?')) return
    await window.electronAPI.scannerClearLeads()
    setLeads([])
  }

  const handleAiSuggest = async (lead: Lead) => {
    setGeneratingAiId(lead.id)
    try {
      const res = await window.electronAPI.aiGenerateLeadComment({
        postContent: lead.content,
        authorName: lead.authorName,
      })
      if (res.success && res.comment) {
        setLeads((prev) =>
          prev.map((l) => (l.id === lead.id ? { ...l, suggestedComment: res.comment } : l))
        )
      } else {
        alert(res.error || 'Lỗi tạo bình luận AI. Bạn đã cấu hình API Key và nạp việc bên Tab Trợ Lý AI chưa?')
      }
    } catch (err: any) {
      alert(err.message || 'Lỗi gọi AI')
    } finally {
      setGeneratingAiId(null)
    }
  }

  const dedupedLeads = useMemo(() => {
    const result: Lead[] = []
    for (const l of leads) {
      if (!result.some((existing) => isSameLead(existing, l))) {
        result.push(l)
      }
    }
    return result
  }, [leads])

  const visibleLeads = useMemo(
    () => (filter === 'all' ? dedupedLeads : dedupedLeads.filter((l) => l.status === filter)),
    [dedupedLeads, filter],
  )
  const newCount = useMemo(() => dedupedLeads.filter((l) => l.status === 'new').length, [dedupedLeads])

  const filteredPages = useMemo(() => {
    const q = pageSearchQuery.trim().toLowerCase()
    if (!q) return discoveredPages
    return discoveredPages.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.matchedKeyword || '').toLowerCase().includes(q) ||
        p.pageUrl.toLowerCase().includes(q),
    )
  }, [discoveredPages, pageSearchQuery])

  const openAdLibrary = (queryText?: string, pageUrl?: string) => {
    const idMatch = pageUrl?.match(/facebook\.com\/(\d{6,})(?:\/|$)/i)
    if (idMatch) {
      const url = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=VN&view_all_page_id=${idMatch[1]}`
      window.electronAPI.scannerOpenExternal(url)
      return
    }
    const q = (queryText || splitLines(competitorPageKeywordsText)[0] || splitLines(keywordsText)[0] || 'tuyển dụng').trim()
    const url = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=VN&q=${encodeURIComponent(q)}&search_type=keyword_unordered`
    window.electronAPI.scannerOpenExternal(url)
  }

  return (
    <div className="scanner-page">
      <div className="scanner-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '6px' }}>
          <h2 style={{ margin: 0 }}>🎯 Săn Nhân Sự</h2>
          <button
            type="button"
            onClick={() => setShowPagesModal(true)}
            style={{
              background: '#ffffff',
              color: '#1d4ed8',
              border: '1px solid #bfdbfe',
              borderRadius: '10px',
              padding: '7px 12px',
              fontSize: '13px',
              fontWeight: 600,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
              whiteSpace: 'nowrap',
            }}
          >
            <span>📢 Page Tiềm Năng &amp; Chạy Ads</span>
            <span style={{ background: '#eff6ff', color: '#1d4ed8', padding: '2px 8px', borderRadius: '999px', fontSize: '12px' }}>
              {discoveredPages.length}
            </span>
          </button>
        </div>
        <p>Quét bài viết và bình luận trong nhóm Facebook theo ngành nghề, hỗ trợ lọc khách hàng thật và né triệt để bài rác/đối thủ.</p>
      </div>

      <div className="scanner-layout">
        <section className="scanner-panel">
          <div className="scanner-industry-box">
            <span className="scanner-industry-title">Ngành Nghề Quét Khách</span>
            <div className="scanner-industry-switch">
              <button
                type="button"
                className={`scanner-industry-btn ${industryMode === 'RECRUITMENT' ? 'active' : ''}`}
                onClick={() => switchIndustryMode('RECRUITMENT')}
                disabled={isRunning}
              >
                🎯 Tuyển Dụng & Việc Làm
              </button>
              <button
                type="button"
                className={`scanner-industry-btn ${industryMode === 'SPA_BEAUTY' ? 'active' : ''}`}
                onClick={() => switchIndustryMode('SPA_BEAUTY')}
                disabled={isRunning}
              >
                💆 Spa & Làm Đẹp
              </button>
            </div>
          </div>

          <div className="scanner-tab-bar">
            <button
              className={`scanner-tab-btn ${configTab === 'target' ? 'active' : ''}`}
              onClick={() => setConfigTab('target')}
            >
              🎯 Mục tiêu & Từ khóa
            </button>
            <button
              className={`scanner-tab-btn ${configTab === 'filters' ? 'active' : ''}`}
              onClick={() => setConfigTab('filters')}
            >
              🛡️ Bình Luận & Né Bài
            </button>
          </div>

          {configTab === 'target' && (
            <div className="scanner-tab-content">
              <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
                <button type="button" className={`scanner-tab-btn ${groupSourceMode === 'keywords' ? 'active' : ''}`} disabled={isRunning} onClick={() => setGroupSourceMode('keywords')}>🔎 Quét nhóm theo danh sách chỉ định</button>
                <button type="button" className={`scanner-tab-btn ${groupSourceMode === 'joined' ? 'active' : ''}`} disabled={isRunning} onClick={() => setGroupSourceMode('joined')}>👥 Quét nhóm đã tham gia</button>
              </div>
              <label className="scanner-label">{groupSourceMode === 'keywords' ? 'Danh sách URL/ID nhóm hoặc từ khóa tìm nhóm' : 'Danh sách nhóm đã tham gia (URL hoặc ID, mỗi dòng một nhóm)'}</label>
              <textarea
                id="scanner-groups"
                className="scanner-textarea"
                rows={5}
                placeholder={groupSourceMode === 'keywords' ? 'https://www.facebook.com/groups/123456789\n123456789\nViệc làm KCN Đồng Văn' : 'https://www.facebook.com/groups/123456789\n987654321'}
                value={groupSourceMode === 'joined' ? joinedGroupsText : groupsText}
                disabled={isRunning}
                onChange={(e) => groupSourceMode === 'joined' ? setJoinedGroupsText(e.target.value) : setGroupsText(e.target.value)}
              />
              {groupSourceMode === 'joined' && <div className="scanner-hint">Chế độ này chỉ quét các URL/ID bạn nhập, không tìm thêm nhóm bằng từ khóa. Hãy nhập nhóm mà tài khoản quét đã tham gia.</div>}

              <label className="scanner-label">
                Từ khóa quét BÀI VIẾT ({industryMode === 'SPA_BEAUTY' ? 'Trị mụn, triệt lông, tắm trắng, nail, review spa...' : 'Tìm việc, xin việc, công nhân...'} - mỗi dòng 1 từ)
              </label>
              <textarea
                id="scanner-keywords"
                className="scanner-textarea"
                rows={5}
                placeholder={MODE_PRESETS[industryMode].keywordsPlaceholder}
                value={keywordsText}
                disabled={isRunning}
                onChange={(e) => setKeywordsText(e.target.value)}
              />

              <label className="scanner-label" style={{ marginTop: '10px' }}>
                🎯 Quét Page đối thủ (Từ khóa tìm Page hoặc Link Fanpage - mỗi dòng 1 mục)
              </label>
              <textarea
                id="scanner-competitor-pages"
                className="scanner-textarea"
                rows={4}
                placeholder={industryMode === 'SPA_BEAUTY'
                  ? 'thẩm mỹ viện\nspa trị mụn\nhttps://www.facebook.com/tenpage'
                  : 'tuyển dụng KCN\nviệc làm Bắc Ninh\nhttps://www.facebook.com/tenpage'}
                value={competitorPageKeywordsText}
                disabled={isRunning}
                onChange={(e) => {
                  const val = e.target.value
                  setCompetitorPageKeywordsText(val)
                  if (val.trim().length > 0 && !scanCompetitorPages) {
                    setScanCompetitorPages(true)
                  }
                }}
              />
              <span className="scanner-hint-text">
                * Cài từ khóa riêng để tự tìm Fanpage/bài công khai của đối thủ hoặc dán thẳng link Fanpage vào đây để cào bình luận khách hàng.
              </span>

              <label className="scanner-label">Chỉ quét bài đăng trong vòng (ngày, mặc định 3 ngày đổ lại)</label>
              <input
                id="scanner-max-age"
                className="scanner-input"
                type="number"
                min={1}
                max={30}
                value={maxPostAgeDays}
                disabled={isRunning}
                onChange={(e) => setMaxPostAgeDays(Math.max(1, Math.min(30, Number(e.target.value) || 3)))}
              />
              <span className="scanner-hint-text">
                * Bỏ qua bài đăng cũ hơn {maxPostAgeDays} ngày. Khi gặp 5 bài cũ liên tiếp, tool sẽ tự dừng cuộn nhóm để chuyển sang nhóm kế tiếp.
              </span>

              <label className="scanner-label">Quét lại mỗi (phút, ví dụ: 120p = 2 tiếng, 600p = 10 tiếng)</label>
              <input
                id="scanner-interval"
                className="scanner-input"
                type="number"
                min={1}
                value={intervalMinutes}
                disabled={isRunning}
                onChange={(e) => setIntervalMinutes(Math.max(1, Number(e.target.value) || 1))}
              />
              <span className="scanner-hint-text">
                {intervalMinutes <= 3
                  ? '* Chế độ quét liên tục: tự động nghỉ ngẫu nhiên 1 – 3 phút sau mỗi lượt để tránh checkpoint Facebook.'
                  : `* Chu kỳ quét lặp lại: ${intervalMinutes} phút (${intervalMinutes >= 60 ? `${Math.floor(intervalMinutes / 60)} giờ ${intervalMinutes % 60} phút` : `${intervalMinutes} phút`}, tự động xê dịch ±15%).`}
              </span>

              <label className="scanner-label">Báo khách qua Messenger (Link Nhóm chat Messenger hoặc link cá nhân / ID)</label>
              <input
                id="scanner-recipient"
                className="scanner-input"
                type="text"
                placeholder="https://www.facebook.com/messages/t/123456789012345 (Link Nhóm chat hoặc cá nhân)"
                value={recipient}
                disabled={isRunning}
                onChange={(e) => setRecipient(e.target.value)}
              />
              <span className="scanner-hint-text">
                * Dán link Nhóm chat Messenger (dạng facebook.com/messages/t/ID) để bot tự động gửi danh sách ứng viên vào nhóm chat ngay khi vừa tìm thấy.
              </span>
            </div>
          )}

          {configTab === 'filters' && (
            <div className="scanner-tab-content">
              {/* Comment Keywords Box (Ô quét riêng cho bình luận) */}
              <label className="scanner-label">
                💬 Từ khóa quét BÌNH LUẬN ({industryMode === 'SPA_BEAUTY' ? 'Khách hỏi giá, xin tư vấn, địa chỉ...' : 'Ứng viên xin việc, hỏi ca, chấm...'} - mỗi dòng 1 từ)
              </label>
              <textarea
                id="scanner-comment-keywords"
                className="scanner-textarea"
                rows={5}
                placeholder={MODE_PRESETS[industryMode].commentKeywordsPlaceholder}
                value={commentKeywordsText}
                disabled={isRunning}
                onChange={(e) => {
                  const val = e.target.value
                  setCommentKeywordsText(val)
                  if (val.trim().length > 0 && !scanComments) {
                    setScanComments(true)
                  }
                }}
              />
              <span className="scanner-hint-text">
                * Chỉ bóc tách những bình luận khớp với các từ khóa này. Tự động bật chế độ quét bình luận khi có từ khóa.
              </span>

              {/* Exclude Keywords Box */}
              <label className="scanner-label" style={{ marginTop: '10px' }}>
                🚫 Từ khóa LOẠI TRỪ ({industryMode === 'SPA_BEAUTY' ? 'Né Spa đối thủ / Bán máy / Khóa học / Mỹ phẩm' : 'Né bài đối thủ / HR / Bán buôn / Spam'} - mỗi dòng 1 từ)
              </label>
              <textarea
                id="scanner-exclude-keywords"
                className="scanner-textarea"
                rows={5}
                placeholder={MODE_PRESETS[industryMode].excludeKeywordsPlaceholder}
                value={excludeKeywordsText}
                disabled={isRunning}
                onChange={(e) => setExcludeKeywordsText(e.target.value)}
              />

              <div className="scanner-option-box">
                <label className="scanner-checkbox-label">
                  <input
                    type="checkbox"
                    checked={scanComments}
                    disabled={isRunning}
                    onChange={(e) => setScanComments(e.target.checked)}
                  />
                  <span>
                    <strong>Quét cả Bình Luận (Comment Listening)</strong>
                    <small>Bắt bình luận khớp với ô từ khóa bình luận bên trên để không bỏ sót khách</small>
                  </span>
                </label>

                <label className="scanner-checkbox-label" style={{ marginTop: '8px' }}>
                  <input
                    type="checkbox"
                    checked={scanCompetitorPages}
                    disabled={isRunning}
                    onChange={(e) => setScanCompetitorPages(e.target.checked)}
                  />
                  <span>
                    <strong>🎯 Tự tìm Fanpage &amp; Bài viết đối thủ theo từ khóa</strong>
                    <small>Tự động tìm Fanpage và bài viết công khai khớp từ khóa của bạn để cào bình luận khách hàng tiềm năng</small>
                  </span>
                </label>

                <label className="scanner-checkbox-label">
                  <input
                    type="checkbox"
                    checked={autoFilterSpam}
                    disabled={isRunning}
                    onChange={(e) => setAutoFilterSpam(e.target.checked)}
                  />
                  <span>
                    <strong>Tự động né bài quảng cáo / Shop</strong>
                    <small>Né các bài có Hotline, Zalo, STK, địa chỉ shop hoặc link Shopee/Lazada/TikTok</small>
                  </span>
                </label>
              </div>

              <div style={{ marginTop: '12px' }}>
                <label className="scanner-label" htmlFor="scanner-max-post-len">
                  {MODE_PRESETS[industryMode].lengthLabel}
                </label>
                <input
                  id="scanner-max-post-len"
                  type="number"
                  min={0}
                  max={1000}
                  step={5}
                  className="scanner-input"
                  style={{ width: '100%', marginTop: '4px' }}
                  value={maxPostLength}
                  disabled={isRunning}
                  onChange={(e) => setMaxPostLength(Math.max(0, parseInt(e.target.value, 10) || 0))}
                />
                <span className="scanner-hint-text">
                  {MODE_PRESETS[industryMode].lengthHint}
                </span>
              </div>
            </div>
          )}

          {message && <div className={`scanner-message ${message.kind}`}>{message.text}</div>}

          <div className="scanner-actions">
            <button id="scanner-save" className="scanner-btn secondary" disabled={isRunning} onClick={saveConfig}>
              Lưu cấu hình
            </button>
            <button id="scanner-toggle" className={`scanner-btn ${isRunning ? 'danger' : 'primary'}`} onClick={toggleScanner}>
              {isRunning ? '⏹ Dừng quét' : '▶ Bắt đầu quét'}
            </button>
          </div>

          <div className="scanner-state">
            <span className={`scanner-dot ${isRunning ? (isScanning ? 'scanning' : 'on') : 'off'}`} />
            {isRunning ? (isScanning ? 'Đang quét nhóm...' : 'Đang chờ lượt quét kế tiếp') : 'Đã dừng'}
          </div>

          <div className="scanner-log">
            {logs.length === 0 && <div className="scanner-log-empty">Chưa có nhật ký</div>}
            {logs.map((entry, index) => (
              <div key={index}><span className="scanner-log-time">{entry.time}</span> {entry.message}</div>
            ))}
          </div>
        </section>

        <section className="scanner-results">
          <div className="scanner-toolbar">
            <div className="scanner-filters">
              {(['all', 'new', 'read', 'contacted'] as StatusFilter[]).map((f) => (
                <button
                  key={f}
                  className={`scanner-chip ${filter === f ? 'active' : ''}`}
                  onClick={() => setFilter(f)}
                >
                  {f === 'all' ? `Tất cả (${leads.length})` : f === 'new' ? `Mới (${newCount})` : STATUS_LABEL[f]}
                </button>
              ))}
            </div>
            <button className="scanner-btn ghost" onClick={clearAll} disabled={leads.length === 0}>🗑 Xóa hết</button>
          </div>

          {visibleLeads.length === 0 && <div className="scanner-empty">Chưa có khách nào. Bấm "Bắt đầu quét" để tool đi tìm.</div>}

          {visibleLeads.map((lead) => (
            <article key={lead.id} className={`scanner-card ${lead.status}`}>
              <div className="scanner-card-head">
                <div>
                  <strong>{lead.authorName}</strong>
                  <span className="scanner-meta">
                    {lead.postTimeText ? ` · 🕒 ${lead.postTimeText}` : ''} · {lead.groupName || 'Nhóm'} · {new Date(lead.timestamp).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <span className={`scanner-badge ${lead.status}`}>{STATUS_LABEL[lead.status]}</span>
              </div>
              <p className="scanner-content"><HighlightedText text={lead.content} keywords={lead.matchedKeywords} /></p>

              {lead.suggestedComment && (
                <div style={{
                  background: '#f8fafc',
                  border: '1px dashed #38bdf8',
                  padding: '8px 12px',
                  borderRadius: '6px',
                  margin: '8px 0',
                  fontSize: '13px',
                  color: '#0369a1'
                }}>
                  💡 <strong>Gợi ý AI:</strong> "{lead.suggestedComment}"
                  <button
                    style={{
                      marginLeft: '8px',
                      background: 'none',
                      border: 'none',
                      color: '#0284c7',
                      cursor: 'pointer',
                      fontSize: '12px',
                      textDecoration: 'underline'
                    }}
                    onClick={() => {
                      navigator.clipboard.writeText(lead.suggestedComment || '')
                      alert('Đã copy câu trả lời của AI vào clipboard!')
                    }}
                  >
                    Copy
                  </button>
                </div>
              )}

              <div className="scanner-card-foot">
                <button className="scanner-btn primary small" onClick={() => openPost(lead)}>Mở bài viết</button>
                <button
                  className="scanner-btn secondary small"
                  disabled={generatingAiId === lead.id}
                  onClick={() => handleAiSuggest(lead)}
                  style={{ background: 'rgba(147, 51, 234, 0.1)', color: '#9333ea', borderColor: '#d8b4fe' }}
                >
                  {generatingAiId === lead.id ? '⏳ Đang nghĩ...' : '🧠 AI gợi ý việc'}
                </button>
                {lead.authorUrl && (
                  <button className="scanner-btn secondary small" onClick={() => window.electronAPI.scannerOpenExternal(lead.authorUrl as string)}>
                    Trang người đăng
                  </button>
                )}
                <button className="scanner-btn secondary small" disabled={lead.status === 'contacted'} onClick={() => changeStatus(lead.id, 'contacted')}>
                  ✓ Đã liên hệ
                </button>
              </div>
            </article>
          ))}
        </section>
      </div>

      {showPagesModal && (
        <div
          onClick={() => setShowPagesModal(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.45)',
            zIndex: 9999,
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            padding: '20px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: '#ffffff',
              color: '#111827',
              width: '100%',
              maxWidth: '780px',
              maxHeight: '85vh',
              borderRadius: '14px',
              border: '1px solid #e5e7eb',
              boxShadow: '0 20px 50px rgba(0,0,0,0.18)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <div style={{ padding: '16px 20px', borderBottom: '1px solid #e5e7eb', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', background: '#ffffff' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 700, color: '#111827' }}>
                  📢 Kho Page Đối Thủ Hoạt Động &amp; Soi Ads ({discoveredPages.length})
                </h3>
                <p style={{ margin: '4px 0 0', fontSize: '12px', color: '#4b5563' }}>
                  Các Fanpage còn hoạt động đã quét được. Bấm &quot;Soi Ads&quot; để kiểm tra ngay Page đó có đang chạy quảng cáo hay không.
                </p>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  type="button"
                  onClick={() => openAdLibrary()}
                  style={{
                    background: '#eff6ff',
                    color: '#1d4ed8',
                    border: '1px solid #bfdbfe',
                    borderRadius: '8px',
                    padding: '7px 12px',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  🔍 Mở Ad Library VN
                </button>
                {discoveredPages.length > 0 && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (!confirm('Xóa toàn bộ danh sách Page đã lưu?')) return
                      await window.electronAPI.scannerClearPages?.()
                      setDiscoveredPages([])
                    }}
                    style={{
                      background: '#fef2f2',
                      color: '#dc2626',
                      border: '1px solid #fecaca',
                      borderRadius: '8px',
                      padding: '7px 10px',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    Xóa hết
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowPagesModal(false)}
                  style={{
                    background: '#f3f4f6',
                    color: '#374151',
                    border: 'none',
                    borderRadius: '8px',
                    padding: '7px 11px',
                    fontSize: '13px',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  ✕
                </button>
              </div>
            </div>

            <div style={{ padding: '12px 20px', borderBottom: '1px solid #f3f4f6', background: '#ffffff' }}>
              <input
                type="text"
                placeholder="Tìm nhanh theo tên Fanpage hoặc từ khóa..."
                value={pageSearchQuery}
                onChange={(e) => setPageSearchQuery(e.target.value)}
                style={{
                  width: '100%',
                  padding: '9px 12px',
                  borderRadius: '8px',
                  border: '1px solid #d1d5db',
                  fontSize: '13px',
                  background: '#ffffff',
                  color: '#111827',
                  outline: 'none',
                }}
              />
            </div>

            <div style={{ padding: '14px 20px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '10px', background: '#ffffff' }}>
              {filteredPages.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px 16px', color: '#6b7280', fontSize: '13px' }}>
                  Chưa có Page nào được lưu. Hãy nhập từ khóa vào ô <strong>&quot;Quét Page đối thủ&quot;</strong> và bấm Bắt đầu săn khách để bot tự thu thập và lưu lại tại đây.
                </div>
              ) : (
                filteredPages.map((pg) => (
                  <div
                    key={pg.id}
                    style={{
                      background: '#ffffff',
                      border: '1px solid #e5e7eb',
                      borderRadius: '10px',
                      padding: '12px 14px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '12px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ minWidth: '220px', flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '14px', color: '#111827' }}>{pg.name}</strong>
                        <span style={{ fontSize: '11px', background: '#ecfdf5', color: '#047857', padding: '2px 7px', borderRadius: '999px', fontWeight: 600 }}>
                          🟢 Còn hoạt động
                        </span>
                        {pg.leadsFoundCount > 0 && (
                          <span style={{ fontSize: '11px', background: '#eff6ff', color: '#1d4ed8', padding: '2px 7px', borderRadius: '999px', fontWeight: 600 }}>
                            🎯 {pg.leadsFoundCount} khách
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '12px', color: '#6b7280', marginTop: '4px', wordBreak: 'break-all' }}>
                        {pg.pageUrl}
                      </div>
                      {pg.lastPostUrl && (
                        <div style={{ fontSize: '11px', color: '#2563eb', marginTop: '2px', wordBreak: 'break-all' }}>
                          Bài đã quét: {pg.lastPostUrl}
                        </div>
                      )}
                      <div style={{ fontSize: '11px', color: '#6b7280', marginTop: '4px', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                        {pg.matchedKeyword && <span>Từ khóa: <strong>{pg.matchedKeyword}</strong></span>}
                        <span>Quét lúc: {new Date(pg.lastScannedAt).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}</span>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <button
                        type="button"
                        onClick={() => window.electronAPI.scannerOpenExternal(pg.pageUrl)}
                        style={{
                          background: '#f8fafc',
                          color: '#1f2937',
                          border: '1px solid #cbd5e1',
                          borderRadius: '6px',
                          padding: '6px 10px',
                          fontSize: '12px',
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        🌐 Mở Page
                      </button>
                      {pg.lastPostUrl && (
                        <button
                          type="button"
                          onClick={() => window.electronAPI.scannerOpenExternal(pg.lastPostUrl as string)}
                          style={{
                            background: '#fefce8',
                            color: '#a16207',
                            border: '1px solid #fde047',
                            borderRadius: '6px',
                            padding: '6px 10px',
                            fontSize: '12px',
                            fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          📝 Bài viết
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openAdLibrary(pg.name, pg.pageUrl)}
                        style={{
                          background: '#eff6ff',
                          color: '#1d4ed8',
                          border: '1px solid #bfdbfe',
                          borderRadius: '6px',
                          padding: '6px 10px',
                          fontSize: '12px',
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        📢 Soi Ads
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const existing = splitLines(competitorPageKeywordsText)
                          if (!existing.includes(pg.pageUrl)) {
                            setCompetitorPageKeywordsText((prev) => (prev.trim() ? `${prev.trim()}\n${pg.pageUrl}` : pg.pageUrl))
                            setScanCompetitorPages(true)
                          }
                          setMessage({ text: `Đã thêm "${pg.name}" vào danh sách quét Page đối thủ`, kind: 'success' })
                        }}
                        style={{
                          background: '#f0fdf4',
                          color: '#15803d',
                          border: '1px solid #bbf7d0',
                          borderRadius: '6px',
                          padding: '6px 10px',
                          fontSize: '12px',
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        ➕ Theo dõi
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await window.electronAPI.scannerRemovePage?.(pg.id)
                          setDiscoveredPages((prev) => prev.filter((item) => item.id !== pg.id))
                        }}
                        title="Xóa Page này"
                        style={{
                          background: '#fef2f2',
                          color: '#dc2626',
                          border: '1px solid #fecaca',
                          borderRadius: '6px',
                          padding: '6px 8px',
                          fontSize: '12px',
                          cursor: 'pointer',
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
