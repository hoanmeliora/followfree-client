import type { Page } from 'playwright'
import type { SocialAccount, StoreService } from '../store.service'
import { humanClick, humanClickPoint, humanType, randomInt, sleep } from './human-browser.utils'

export interface SidebarThreadPreview {
  href: string
  label: string
  preview: string
}

const SIDEBAR_NOISE_LINE =
  /^(đoạn chat|chats?|chưa đọc|unread|tin nhắn chưa đọc\s*:?|unread messages?\s*:?|đang hoạt động|active now|tin nhắn mới|·)$/i

const SIDEBAR_TIMESTAMP_LINE =
  /^(?:\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y)|vừa xong|just now|hôm qua|yesterday|\d{1,2}:\d{2}(?:\s*(?:am|pm|sa|ch))?)$/i

const SIDEBAR_INLINE_NOISE_PREFIX = /^(?:tin nhắn chưa đọc|unread messages?)\s*:\s*/i

/**
 * Returns true if a Messenger sidebar preview does NOT represent a new candidate message
 * (e.g. our own outgoing "Bạn:" / "You:", friend-connection notices, or message reactions).
 */
export function isOutgoingPreviewText(text: string): boolean {
  const clean = (text || '').replace(SIDEBAR_INLINE_NOISE_PREFIX, '').trim()
  if (!clean) return false
  return (
    /(?:^|•\s*)(?:bạn|you)\s*:/i.test(clean) ||
    /(?:^|•\s*)(?:bạn đã gửi|you sent|bạn đã bày tỏ cảm xúc|you reacted|bạn đã gọi|you called)\b/i.test(clean) ||
    /các bạn hiện đã kết nối trên messenger|you(?:'re| are) now connected on messenger/i.test(clean) ||
    /(?:đã bày tỏ cảm xúc|reacted\b).*(?:tin nhắn của bạn|your message)/i.test(clean) ||
    /^(?:đã bỏ cảm xúc|removed a reaction)\b/i.test(clean)
  )
}

/**
 * Parses raw sidebar row lines from Facebook Messenger into a clean candidate name,
 * clean preview snippet (stripping hidden accessibility prefixes like "Tin nhắn chưa đọc:"
 * and relative timestamps like "2 phút"), and whether the preview should be ignored.
 */
export function parseSidebarThreadPreview(
  rawLines: string[],
  avatarAlt = '',
): { label: string; preview: string; isOutgoing: boolean } {
  const cleanedLines = rawLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !SIDEBAR_NOISE_LINE.test(line))
    .map((line) => line.replace(SIDEBAR_INLINE_NOISE_PREFIX, '').trim())
    .filter((line) => line.length > 0 && !SIDEBAR_NOISE_LINE.test(line))

  const cleanAvatarAlt = avatarAlt.trim()
  const label =
    (cleanedLines[0] && !SIDEBAR_NOISE_LINE.test(cleanedLines[0]) ? cleanedLines[0] : '') ||
    (cleanAvatarAlt && !SIDEBAR_NOISE_LINE.test(cleanAvatarAlt) ? cleanAvatarAlt : '') ||
    'Ứng viên'

  const previewLines = cleanedLines
    .slice(1)
    .filter((line) => !SIDEBAR_TIMESTAMP_LINE.test(line))
    .slice(0, 2)
  const preview = previewLines.join(' • ')
  const isOutgoing = previewLines.some((l) => isOutgoingPreviewText(l)) || isOutgoingPreviewText(preview)

  return { label, preview, isOutgoing }
}

export interface ActiveChatPanelData {
  candidateName: string
  presenceStatus: string
  profileUrl: string
  messages: Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }>
}

export async function checkLoginScreen(page: Page): Promise<boolean> {
  return page
    .evaluate(
      () =>
        !!document.querySelector('input[name="email"], input[name="pass"]') ||
        /login|checkpoint/i.test(location.href),
    )
    .catch(() => false)
}

export async function recoverMessengerHistory(page: Page, pin?: string): Promise<void> {
  if (!pin?.trim()) return
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await sleep(randomInt(950, 1500))
    const dialog = page.locator('[role="dialog"]:visible').last()
    if ((await dialog.count().catch(() => 0)) === 0) continue
    const dialogText = await dialog.innerText().catch(() => '')
    if (!/(nhập mã PIN để khôi phục|enter your PIN to restore|mã PIN)/i.test(dialogText)) continue
    const inputs = dialog.locator('input:visible')
    const inputCount = await inputs.count().catch(() => 0)
    const cleanPin = pin.trim()
    if (inputCount >= 6) {
      const digits = cleanPin.split('')
      for (let i = 0; i < Math.min(6, digits.length); i += 1) {
        const box = inputs.nth(i)
        await humanClick(box).catch(() => {})
        await sleep(randomInt(80, 180))
        await page.keyboard.type(digits[i], { delay: randomInt(70, 160) }).catch(() => {})
      }
    } else if (inputCount > 0) {
      await humanClick(inputs.first()).catch(() => {})
      await sleep(randomInt(180, 360))
      for (const d of cleanPin) {
        await page.keyboard.type(d, { delay: randomInt(90, 210) }).catch(() => {})
      }
    }
    await sleep(randomInt(300, 650))
    const confirmButton = dialog
      .getByRole('button', { name: /tiếp tục|khôi phục|xác nhận|continue|restore|confirm|done/i })
      .last()
    if (await confirmButton.isVisible().catch(() => false)) {
      await humanClick(confirmButton).catch(() => {})
    } else {
      await page.keyboard.press('Enter').catch(() => {})
    }
    await sleep(randomInt(3200, 4600))
    return
  }
}

export async function detectOwnFacebookName(
  page: Page,
  account: SocialAccount,
  store: StoreService,
  allowVisitMeFallback = false,
): Promise<string> {
  if (account.displayName) return account.displayName

  let detected = await page
    .evaluate(() => {
      const ignore =
        /^(facebook|messenger|tài khoản|account|trang cá nhân của bạn|your profile|menu|thông báo|notifications)$/i
      const selectors = [
        '[aria-label="Trang cá nhân của bạn"] img[alt]',
        '[aria-label="Your profile"] img[alt]',
        '[aria-label="Tài khoản"] img[alt]',
        '[aria-label="Account"] img[alt]',
        'div[role="banner"] img[alt]',
        'a[href*="/me/"] img[alt]',
      ]
      for (const sel of selectors) {
        const imgs = Array.from(document.querySelectorAll(sel)) as HTMLImageElement[]
        for (const img of imgs) {
          const alt = (img.getAttribute('alt') || '').trim()
          if (alt && alt.length >= 2 && alt.length <= 60 && !ignore.test(alt)) return alt
        }
      }
      const scripts = Array.from(document.querySelectorAll('script'))
      for (const s of scripts) {
        const txt = s.textContent || ''
        if (!txt.includes('CurrentUserInitialData')) continue
        const m = txt.match(/"NAME"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)
        if (m?.[1]) {
          try {
            const decoded = JSON.parse(`"${m[1]}"`)
            if (typeof decoded === 'string' && decoded.trim().length >= 2 && !ignore.test(decoded.trim())) {
              return decoded.trim()
            }
          } catch {
            // ignore parse error
          }
        }
      }
      return ''
    })
    .catch(() => '')

  if (!detected && allowVisitMeFallback) {
    await page.goto('https://www.facebook.com/me', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
    await sleep(2500)
    detected = await page
      .evaluate(() => {
        const h1 = document.querySelector('h1')
        const txt = (h1?.textContent || '').trim()
        if (txt && txt.length >= 2 && txt.length <= 60 && !/facebook/i.test(txt)) return txt
        const title = (document.title || '').replace(/\s*\|\s*facebook.*$/i, '').trim()
        return title && !/facebook/i.test(title) ? title : ''
      })
      .catch(() => '')
    await page
      .goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 30000 })
      .catch(() => {})
    await sleep(randomInt(2400, 3600))
  }

  if (detected) {
    store.updateAccountDisplayName(account.id, detected)
  }
  return detected
}

export async function switchToUnreadTab(page: Page, skipIfAlreadySelected = false): Promise<boolean> {
  const located = await page
    .evaluate((skipSelected: boolean) => {
      const candidates = Array.from(
        document.querySelectorAll('[role="button"], [role="tab"], button, a, span'),
      ) as HTMLElement[]
      for (const el of candidates) {
        if (el.closest('div[role="main"]')) continue
        const txt = (el.innerText || el.textContent || '').trim().toLowerCase()
        if (txt !== 'chưa đọc' && txt !== 'unread') continue
        const rect = el.getBoundingClientRect()
        if (rect.width < 20 || rect.height < 16 || rect.left > window.innerWidth * 0.45 || rect.top > 320) continue
        const target = (el.closest('[role="button"], [role="tab"], button, a') as HTMLElement) || el
        if (skipSelected) {
          const pressed =
            target.getAttribute('aria-selected') === 'true' || target.getAttribute('aria-pressed') === 'true'
          if (pressed) return { alreadySelected: true, point: null as { x: number; y: number } | null }
        }
        const tRect = target.getBoundingClientRect()
        return {
          alreadySelected: false,
          point: { x: tRect.left + tRect.width * 0.5, y: tRect.top + tRect.height * 0.5 },
        }
      }
      return { alreadySelected: false, point: null as { x: number; y: number } | null }
    }, skipIfAlreadySelected)
    .catch(() => ({ alreadySelected: false, point: null as { x: number; y: number } | null }))

  if (located.alreadySelected) return true
  if (!located.point) return false
  await humanClickPoint(page, located.point.x, located.point.y)
  return true
}

export async function scanUnreadSidebarThreads(
  page: Page,
  inUnreadTab: boolean,
  allowClickFallback = false,
): Promise<SidebarThreadPreview[]> {
  const rawThreads = await page
    .evaluate((isInUnreadTab: boolean) => {
      const results: Array<{
        href: string
        rawLines: string[]
        avatarAlt: string
        hasUnreadSignal: boolean
        seenIndex: number
      }> = []
      const links = Array.from(
        document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]'),
      ) as HTMLAnchorElement[]
      let seenIndex = 0

      for (const a of links) {
        if (a.closest('div[role="main"]')) continue
        const rect = a.getBoundingClientRect()
        if (rect.width < 40 || rect.height < 20 || rect.left > window.innerWidth * 0.45) continue

        const href = (a.href || '').split('?')[0]
        // BẮT BUỘC phải có ID đoạn chat phía sau /messages/t/ hoặc /messages/e2ee/t/, bỏ qua link chung /messages/t/
        if (!href || !/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(href)) continue

        const row = a.closest('[role="row"]') || a
        const rawText = (row as HTMLElement).innerText || a.innerText || ''
        const rawLines = rawText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        const avatarAlt = (row.querySelector('img[alt]')?.getAttribute('alt') || '').trim()

        if (isInUnreadTab) {
          results.push({ href, rawLines, avatarAlt, hasUnreadSignal: true, seenIndex })
          seenIndex += 1
          continue
        }

        const aria = (a.getAttribute('aria-label') || row.getAttribute('aria-label') || '').toLowerCase()
        const hasUnreadBadge = Boolean(row.querySelector('[aria-label*="chưa đọc" i], [aria-label*="unread" i]'))

        let hasBoldOrDot = false
        const spans = Array.from(row.querySelectorAll('span')) as HTMLElement[]
        for (const sp of spans) {
          const fw = parseInt(window.getComputedStyle(sp).fontWeight || '400', 10)
          if (!Number.isNaN(fw) && fw >= 600 && (sp.innerText || '').trim().length > 0) {
            if (spans.indexOf(sp) > 0) {
              hasBoldOrDot = true
              break
            }
          }
        }
        if (!hasBoldOrDot) {
          const divs = Array.from(row.querySelectorAll('div, span')) as HTMLElement[]
          for (const d of divs) {
            const r = d.getBoundingClientRect()
            if (r.width >= 6 && r.width <= 14 && r.height >= 6 && r.height <= 14) {
              const bg = window.getComputedStyle(d).backgroundColor
              if (
                bg &&
                (bg.includes('0, 132, 255') ||
                  bg.includes('8, 102, 255') ||
                  bg.includes('24, 119, 242') ||
                  bg.includes('0, 100, 224'))
              ) {
                hasBoldOrDot = true
                break
              }
            }
          }
        }

        const hasUnreadSignal = aria.includes('chưa đọc') || aria.includes('unread') || hasUnreadBadge || hasBoldOrDot
        results.push({ href, rawLines, avatarAlt, hasUnreadSignal, seenIndex })
        seenIndex += 1
      }
      return results
    }, inUnreadTab)
    .catch(() => [] as Array<{ href: string; rawLines: string[]; avatarAlt: string; hasUnreadSignal: boolean; seenIndex: number }>)

  const unique = new Map<string, SidebarThreadPreview>()
  for (const item of rawThreads) {
    const parsed = parseSidebarThreadPreview(item.rawLines, item.avatarAlt)
    // Bỏ qua các hội thoại mà tin nhắn mới nhất là do chính nick mình gửi ("Bạn: ..." / "You: ...")
    if (parsed.isOutgoing) continue
    const isTopIncoming = !inUnreadTab && item.seenIndex < 3 && parsed.preview.length > 0
    if (!inUnreadTab && !item.hasUnreadSignal && !isTopIncoming) continue
    if (!unique.has(item.href)) {
      unique.set(item.href, {
        href: item.href,
        label: parsed.label,
        preview: parsed.preview || 'Có tin nhắn mới',
      })
    }
  }
  const unreadThreads = Array.from(unique.values())

  // Fallback nếu Facebook dùng click JS trên [role="row"] thay vì gắn URL đầy đủ vào thẻ <a>
  if (allowClickFallback && inUnreadTab && unreadThreads.length === 0) {
    const rowTexts = await page
      .evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[role="row"], [role="listitem"]')) as HTMLElement[]
        const out: Array<{ idx: number; rawLines: string[] }> = []
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]
          if (r.closest('div[role="main"]')) continue
          const rect = r.getBoundingClientRect()
          if (rect.left > window.innerWidth * 0.45 || rect.top < 110 || rect.height < 44 || rect.width < 120) continue
          const rawLines = (r.innerText || '')
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
          if (rawLines.length === 0) continue
          out.push({ idx: i, rawLines })
          if (out.length >= 6) break
        }
        return out
      })
      .catch(() => [] as Array<{ idx: number; rawLines: string[] }>)

    for (const item of rowTexts) {
      const parsed = parseSidebarThreadPreview(item.rawLines)
      if (parsed.isOutgoing) continue
      const rowPoint = await page
        .evaluate((idx: number) => {
          const rows = Array.from(document.querySelectorAll('[role="row"], [role="listitem"]')) as HTMLElement[]
          const target = rows[idx]
          if (!target) return null
          const clickable = (target.querySelector('a, [role="link"], [role="button"]') as HTMLElement) || target
          const rect = clickable.getBoundingClientRect()
          if (rect.width < 10 || rect.height < 10) return null
          return { x: rect.left + rect.width * 0.45, y: rect.top + rect.height * 0.5 }
        }, item.idx)
        .catch(() => null)
      if (rowPoint) {
        await humanClickPoint(page, rowPoint.x, rowPoint.y)
      }
      await sleep(randomInt(1500, 2400))
      const currentUrl = page.url().split('?')[0]
      if (/\/messages\/(?:e2ee\/)?t\/[a-zA-Z0-9._-]+/i.test(currentUrl)) {
        unreadThreads.push({ href: currentUrl, label: parsed.label, preview: parsed.preview || 'Có tin nhắn mới' })
        if (unreadThreads.length >= 4) break
      }
    }
  }

  return unreadThreads
}

export async function readActiveChatPanel(
  page: Page,
  fallbackLabel: string,
  includeMediaAndFallbackNodes = false,
): Promise<ActiveChatPanelData> {
  return page
    .evaluate(
      ({ fbLabel, withMedia }: { fbLabel: string; withMedia: boolean }) => {
        const invalidNames =
          /^(đoạn chat|chats?|messenger|facebook|bạn|you|ứng viên|trang cá nhân|profile|đang hoạt động|active now|thông tin về đoạn chat)$/i
        let headerName = ''
        for (const sel of [
          'div[role="main"] h1',
          'div[role="main"] h2 span',
          'div[role="main"] h2',
          'div[role="main"] a[role="link"] span',
          'div[role="main"] [role="button"] span',
        ]) {
          for (const n of Array.from(document.querySelectorAll(sel)) as HTMLElement[]) {
            if (n.getBoundingClientRect().top > 240) continue
            const txt = (n.innerText || n.textContent || '').trim()
            if (txt && txt.length >= 2 && txt.length <= 60 && !invalidNames.test(txt)) {
              headerName = txt
              break
            }
          }
          if (headerName) break
        }
        if (!headerName) {
          const titleClean = (document.title || '')
            .replace(/^\(\d+\)\s*/, '')
            .replace(/\s*\|\s*(messenger|facebook).*$/i, '')
            .trim()
          if (titleClean && !invalidNames.test(titleClean)) headerName = titleClean
        }
        if (!headerName) headerName = fbLabel && !invalidNames.test(fbLabel) ? fbLabel : 'Ứng viên'

        let presenceStatus = '⚫ Offline / Ẩn trạng thái'
        const headerNodes = Array.from(document.querySelectorAll('div[role="main"] span, div[role="main"] div')) as HTMLElement[]
        for (const hn of headerNodes) {
          const r = hn.getBoundingClientRect()
          if (r.top > 180 || r.height > 40) continue
          const txt = (hn.innerText || '').trim()
          if (!txt || txt.length > 50) continue
          const low = txt.toLowerCase()
          if (low === 'đang hoạt động' || low === 'active now') {
            presenceStatus = '🟢 Đang online'
            break
          }
          if (/^(hoạt động|active)\s+.+(trước|ago)/i.test(txt)) {
            presenceStatus = `🟡 ${txt}`
            break
          }
        }
        if (presenceStatus.startsWith('⚫')) {
          const greenDot = Array.from(
            document.querySelectorAll(
              'div[role="main"] [aria-label*="Đang hoạt động" i], div[role="main"] [aria-label*="Active now" i]',
            ),
          )[0]
          if (greenDot) presenceStatus = '🟢 Đang online'
        }

        let profileUrl = ''
        const profileLinks = Array.from(
          document.querySelectorAll('div[role="main"] a[href], div[role="complementary"] a[href]'),
        ) as HTMLAnchorElement[]
        for (const a of profileLinks) {
          const rawHref = a.getAttribute('href') || a.href || ''
          if (!rawHref) continue
          const full = rawHref.startsWith('http')
            ? rawHref
            : `https://www.facebook.com${rawHref.startsWith('/') ? '' : '/'}${rawHref}`
          if (
            !full.includes('facebook.com/') ||
            /\/(messages|groups|watch|marketplace|help|settings|policies|privacy|l\.php)\b/i.test(full)
          ) {
            continue
          }
          const cleaned = full.split('?')[0].includes('profile.php')
            ? full.replace(/&.*$/, '')
            : full.split('?')[0].replace(/\/+$/, '')
          const rect = a.getBoundingClientRect()
          const linkTxt = (a.innerText || a.getAttribute('aria-label') || '').trim().toLowerCase()
          if (
            rect.top < 240 ||
            linkTxt.includes('trang cá nhân') ||
            linkTxt.includes('profile') ||
            linkTxt === headerName.toLowerCase()
          ) {
            profileUrl = cleaned
            break
          }
          if (!profileUrl) profileUrl = cleaned
        }

        const messages: Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }> = []
        const mainEl = document.querySelector('div[role="main"]')
        const midX = mainEl
          ? mainEl.getBoundingClientRect().left + mainEl.getBoundingClientRect().width / 2
          : window.innerWidth * 0.65
        const noisePattern =
          /^(đã xem|đã gửi|đã nhận|sent|delivered|seen|you sent|bạn đã gửi|đang nhập|\d{1,2}:\d{2}(\s*(am|pm|sa|ch))?|hôm nay|hôm qua|enter)$/i
        const msgRows = Array.from(document.querySelectorAll('div[role="main"] div[role="row"]')) as HTMLElement[]

        for (const row of msgRows.slice(withMedia ? -20 : -15)) {
          let pickedText = ''
          let pickedEl: HTMLElement | null = null
          for (const node of Array.from(row.querySelectorAll('div[dir="auto"], span[dir="auto"]')) as HTMLElement[]) {
            const t = (node.innerText || '').trim()
            if (!t || t.length > 800 || noisePattern.test(t) || t === headerName) continue
            if (t.length > pickedText.length) {
              pickedText = t
              pickedEl = node
            }
          }
          if (pickedText && pickedEl) {
            const rect = pickedEl.getBoundingClientRect()
            messages.push({ sender: rect.left + rect.width / 2 > midX ? 'me' : 'them', text: pickedText })
            continue
          }
          if (withMedia) {
            const mediaEl = row.querySelector('img, video, audio, svg[aria-label]') as HTMLElement | null
            if (mediaEl) {
              const rect = mediaEl.getBoundingClientRect()
              if (rect.width > 16) {
                const sender: 'them' | 'me' = rect.left + rect.width / 2 > midX ? 'me' : 'them'
                messages.push({ sender, text: '', isNonText: true })
              }
            }
          }
        }

        if (withMedia && messages.length === 0) {
          const fallbackNodes = Array.from(document.querySelectorAll('div[role="main"] [dir="auto"]')) as HTMLElement[]
          for (const node of fallbackNodes.slice(-25)) {
            if (node.closest('[role="textbox"]')) continue
            const rect = node.getBoundingClientRect()
            if (rect.top < 120 || rect.bottom > window.innerHeight - 65 || rect.height < 12) continue
            const t = (node.innerText || '').trim()
            if (!t || t.length > 800 || noisePattern.test(t) || t === headerName) continue
            if (messages.length > 0 && messages[messages.length - 1].text === t) continue
            const sender: 'them' | 'me' = rect.left + rect.width / 2 > midX ? 'me' : 'them'
            messages.push({ sender, text: t })
          }
        }

        return { candidateName: headerName, presenceStatus, profileUrl, messages }
      },
      { fbLabel: fallbackLabel, withMedia: includeMediaAndFallbackNodes },
    )
    .catch(() => ({
      candidateName: fallbackLabel || 'Ứng viên',
      presenceStatus: '⚫ Offline / Ẩn trạng thái',
      profileUrl: '',
      messages: [] as Array<{ sender: 'them' | 'me'; text: string; isNonText?: boolean }>,
    }))
}

export async function typeAndSendReplyOnPage(
  page: Page,
  account: SocialAccount,
  item: { threadKey: string; threadUrl: string; candidateName: string },
  cleanText: string,
  deps: { store: StoreService; pushEvent: (channel: string, data: unknown) => void; log: (message: string) => void },
): Promise<{ success: boolean; error?: string }> {
  try {
    const threadIdMatch = item.threadUrl.match(/\/messages\/(?:e2ee\/)?t\/([a-zA-Z0-9._-]+)/i)
    const threadId = threadIdMatch?.[1] || ''
    const alreadyInThread = Boolean(threadId && page.url().includes(`/t/${threadId}`))

    const composerSelectors = [
      'div[role="main"] div[role="textbox"][contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Tin nhắn" i]',
      'div[role="textbox"][contenteditable="true"][aria-label*="Message" i]',
      'div[role="main"] [data-lexical-editor="true"]',
      'div[role="textbox"][contenteditable="true"]',
    ]

    let inputBox = page.locator(composerSelectors[0]).last()
    let foundBox = false
    const tryFindComposer = async (waitMs = 1200) => {
      for (const sel of composerSelectors) {
        const loc = page.locator(sel).last()
        if (await loc.isVisible({ timeout: waitMs }).catch(() => false)) {
          inputBox = loc
          foundBox = true
          return true
        }
      }
      return false
    }

    if (alreadyInThread) {
      await tryFindComposer(1200)
    }

    if (!foundBox && page.url().includes('/messages/') && threadId) {
      const leftLink = page.locator(`a[href*="/t/${threadId}"]`).first()
      if (await leftLink.isVisible({ timeout: 1200 }).catch(() => false)) {
        await humanClick(leftLink)
        await sleep(randomInt(1600, 2500))
        await recoverMessengerHistory(page, account.messengerPin)
        await tryFindComposer(1200)
      }
    }

    if (!foundBox) {
      await page.goto(item.threadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page
        .waitForSelector('div[role="main"], div[role="textbox"][contenteditable="true"]', { timeout: 10000 })
        .catch(() => {})
      await sleep(randomInt(1800, 2900))
      await recoverMessengerHistory(page, account.messengerPin)
      await sleep(randomInt(650, 1200))

      if (await checkLoginScreen(page)) {
        deps.store.updateAccountStatus(account.id, 'CHECKPOINT')
        return { success: false, error: `Nick ${account.username} bị hết phiên đăng nhập (CHECKPOINT).` }
      }
      await tryFindComposer(1200)
    }

    // Nếu vào thẳng URL (nhất là link E2EE) chưa hiện khung chat/ô nhập -> đi từ /messages/t/ rồi bấm thẳng vào người nhận hoặc tìm kiếm theo tên
    if (!foundBox) {
      deps.log(
        `🔎 [${account.displayName || account.username}] Vào /messages/t/ để mở đúng đoạn chat của "${item.candidateName}"...`,
      )
      await page.goto('https://www.facebook.com/messages/t/', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await sleep(randomInt(2800, 4200))
      await recoverMessengerHistory(page, account.messengerPin)

      const leftPoint = await page
        .evaluate(
          ({ tid, targetName }: { tid: string; targetName: string }) => {
            if (tid) {
              const byId = document.querySelector(`a[href*="/t/${tid}"]`) as HTMLElement | null
              if (byId && !byId.closest('div[role="main"]')) {
                const r = byId.getBoundingClientRect()
                if (r.width > 10 && r.height > 10) {
                  return { x: r.left + r.width * 0.45, y: r.top + r.height * 0.5 }
                }
              }
            }
            const cleanTarget = targetName.trim().toLowerCase()
            if (cleanTarget && cleanTarget !== 'ứng viên') {
              const rows = Array.from(document.querySelectorAll('[role="row"], a[href*="/messages/"]')) as HTMLElement[]
              for (const r of rows) {
                if (r.closest('div[role="main"]')) continue
                const rect = r.getBoundingClientRect()
                if (rect.left > window.innerWidth * 0.45 || rect.height < 30) continue
                const txt = (r.innerText || '').toLowerCase()
                if (txt.includes(cleanTarget)) {
                  const target = (r.querySelector('a') as HTMLElement) || r
                  const tr = target.getBoundingClientRect()
                  if (tr.width > 10 && tr.height > 10) {
                    return { x: tr.left + tr.width * 0.45, y: tr.top + tr.height * 0.5 }
                  }
                }
              }
            }
            return null
          },
          { tid: threadId, targetName: item.candidateName },
        )
        .catch(() => null)

      if (leftPoint) {
        await humanClickPoint(page, leftPoint.x, leftPoint.y)
        await sleep(randomInt(2000, 3100))
        await recoverMessengerHistory(page, account.messengerPin)
        await tryFindComposer(1500)
      }

      if (!foundBox && item.candidateName && item.candidateName !== 'Ứng viên') {
        const searchInput = page
          .locator('input[type="search"], input[placeholder*="Tìm kiếm" i], input[placeholder*="Search" i]')
          .first()
        if (await humanClick(searchInput)) {
          await sleep(randomInt(260, 520))
          await humanType(page, item.candidateName)
          await sleep(randomInt(1800, 2800))
          const searchOptPoint = await page
            .evaluate((targetName: string) => {
              const cleanTarget = targetName.trim().toLowerCase()
              const options = Array.from(
                document.querySelectorAll('[role="option"], [role="listbox"] a, [role="listbox"] [role="row"], ul li a'),
              ) as HTMLElement[]
              for (const opt of options) {
                const txt = (opt.innerText || '').toLowerCase()
                if (txt.includes(cleanTarget)) {
                  const r = opt.getBoundingClientRect()
                  if (r.width > 10 && r.height > 10) {
                    return { x: r.left + r.width * 0.45, y: r.top + r.height * 0.5 }
                  }
                }
              }
              return null
            }, item.candidateName)
            .catch(() => null)
          if (searchOptPoint) {
            await humanClickPoint(page, searchOptPoint.x, searchOptPoint.y)
            await sleep(randomInt(2000, 3000))
            await recoverMessengerHistory(page, account.messengerPin)
            await tryFindComposer(1500)
          }
        }
      }
    }

    if (!foundBox) {
      await page
        .waitForSelector('div[role="textbox"][contenteditable="true"], [data-lexical-editor="true"]', { timeout: 4000 })
        .catch(() => {})
      await tryFindComposer(1000)
    }

    if (!foundBox || !(await humanClick(inputBox))) {
      return {
        success: false,
        error: `Không mở được khung chat của "${item.candidateName}" trên nick ${account.displayName || account.username}.`,
      }
    }

    await sleep(randomInt(300, 600))
    await humanType(page, cleanText)
    await sleep(randomInt(350, 750))
    await page.keyboard.press('Enter')
    await sleep(randomInt(1000, 1600))

    deps.store.recordAiSentText(item.threadKey, cleanText)
    deps.store.appendAiInboxMessage(item.threadKey, { sender: 'me', text: cleanText })
    deps.store.pauseAiThread({
      threadKey: item.threadKey,
      threadUrl: item.threadUrl,
      candidateName: item.candidateName,
      reason: 'owner_takeover',
    })
    deps.pushEvent('ai:data_updated', {})
    deps.log(
      `📱 [Telegram -> ${account.displayName || account.username}] Chủ vừa nhắn tới "${item.candidateName}": "${cleanText}"`,
    )
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Lỗi khi gửi tin nhắn qua trình duyệt' }
  }
}

export async function countUnreadMessengerBadges(page: Page): Promise<number> {
  return page
    .evaluate(() => {
      const isBlueDot = (element: Element): boolean => {
        const el = element as HTMLElement
        const style = window.getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        const match = (style.backgroundColor || style.color).match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
        if (!match) return false
        const red = Number(match[1])
        const green = Number(match[2])
        const blue = Number(match[3])
        return (
          blue > red * 1.4 &&
          blue > green * 1.25 &&
          rect.width >= 5 &&
          rect.width <= 20 &&
          rect.height >= 5 &&
          rect.height <= 20 &&
          (style.borderRadius === '50%' || Math.abs(rect.width - rect.height) <= 2)
        )
      }

      const blueDots = new Set<Element>()
      for (const dot of Array.from(document.querySelectorAll('*'))) {
        if (isBlueDot(dot)) blueDots.add(dot)
      }
      if (blueDots.size > 0) return blueDots.size

      const unreadNodes = Array.from(document.querySelectorAll('[aria-label], [role="row"]')) as HTMLElement[]
      const rows = new Set<HTMLElement>()
      for (const node of unreadNodes) {
        const label = (node.getAttribute('aria-label') || '').toLowerCase()
        if (!/(chưa đọc|unread|tin nhắn mới|new message)/i.test(label)) continue
        const row = node.closest('[role="row"]') as HTMLElement | null
        const link = (row || node).querySelector('a[href*="/messages/"]') as HTMLAnchorElement | null
        if (link) rows.add(row || node)
      }
      if (rows.size > 0) return rows.size

      const links = Array.from(document.querySelectorAll('a[href*="/messages/"]')) as HTMLAnchorElement[]
      const badgeRows = new Set<HTMLElement>()
      for (const link of links) {
        const row = (link.closest('[role="row"]') || link.parentElement) as HTMLElement | null
        const badge = row?.querySelector('[role="status"], [data-visualcompletion="ignore"], span') as HTMLElement | null
        if (badge && /^\s*\d{1,3}\+?\s*$/.test(badge.textContent || '')) badgeRows.add(row || link)
        const hasBlueDot = Array.from((row || link).querySelectorAll('*')).some((element) => isBlueDot(element))
        if (hasBlueDot) badgeRows.add(row || link)
      }
      return badgeRows.size
    })
    .catch(() => 0)
}
