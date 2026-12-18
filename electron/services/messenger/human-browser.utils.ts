import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { Page } from 'playwright'
import type { AiConfig } from '../store.service'

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const randomInt = (min: number, max: number): number =>
  Math.floor(Math.random() * (max - min + 1)) + min

const pageMousePositions = new WeakMap<Page, { x: number; y: number }>()

const NEARBY_ASCII_KEYS: Record<string, string> = {
  a: 's',
  s: 'a',
  d: 'f',
  e: 'r',
  i: 'o',
  n: 'm',
  o: 'i',
  t: 'r',
  u: 'i',
}

/**
 * Moves the mouse along a natural quadratic Bezier curve with wrist-like arc,
 * ease-in-out acceleration, and subtle hand micro-jitter.
 */
export async function humanMoveTo(page: Page, targetX: number, targetY: number): Promise<void> {
  const vp = page.viewportSize()
  const clampX = (v: number) => (vp ? Math.max(2, Math.min(vp.width - 2, Math.round(v))) : Math.max(2, Math.round(v)))
  const clampY = (v: number) => (vp ? Math.max(2, Math.min(vp.height - 2, Math.round(v))) : Math.max(2, Math.round(v)))

  const endX = clampX(targetX)
  const endY = clampY(targetY)
  const start = pageMousePositions.get(page) ?? {
    x: clampX(randomInt(160, 460)),
    y: clampY(randomInt(140, 380)),
  }
  const dx = endX - start.x
  const dy = endY - start.y
  const dist = Math.hypot(dx, dy)
  const steps = dist > 260 ? randomInt(14, 24) : randomInt(7, 13)

  // Compute a gentle perpendicular curve control point (like a natural wrist arc)
  const arcMag = Math.min(85, Math.max(12, dist * (0.08 + Math.random() * 0.14)))
  const arcSign = Math.random() < 0.5 ? -1 : 1
  const nx = dist > 1 ? (-dy / dist) * arcMag * arcSign : 0
  const ny = dist > 1 ? (dx / dist) * arcMag * arcSign : 0
  const ctrlX = clampX((start.x + endX) / 2 + nx)
  const ctrlY = clampY((start.y + endY) / 2 + ny)

  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps
    const t = rawT < 0.5 ? 2 * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 2) / 2
    const inv = 1 - t
    const bx = inv * inv * start.x + 2 * inv * t * ctrlX + t * t * endX
    const by = inv * inv * start.y + 2 * inv * t * ctrlY + t * t * endY
    const jitterX = i < steps ? randomInt(-2, 2) : 0
    const jitterY = i < steps ? randomInt(-2, 2) : 0
    const x = clampX(bx + jitterX)
    const y = clampY(by + jitterY)
    await page.mouse.move(x, y).catch(() => {})
    await sleep(randomInt(10, 28))
  }
  pageMousePositions.set(page, { x: endX, y: endY })
}

/** Moves the mouse naturally to a screen coordinate and performs a real trusted click. */
export async function humanClickPoint(page: Page, x: number, y: number): Promise<void> {
  const targetX = Math.round(x + randomInt(-3, 3))
  const targetY = Math.round(y + randomInt(-2, 2))
  await humanMoveTo(page, targetX, targetY)
  await sleep(randomInt(160, 410))
  await page.mouse.down().catch(() => {})
  await sleep(randomInt(50, 130))
  await page.mouse.up().catch(() => {})
}

/** Waits a natural human reading pause proportional to incoming message length. */
export async function humanReadDelay(textLength: number): Promise<void> {
  const baseMs = Math.min(4600, Math.max(1400, 1150 + Math.max(0, textLength) * 19))
  const jittered = Math.round(baseMs * (0.78 + Math.random() * 0.44))
  await sleep(jittered)
}

/** Brief natural pause after finishing typing before pressing Enter (re-reading own draft). */
export async function humanPauseBeforeSend(replyLength: number): Promise<void> {
  const minMs = replyLength > 70 ? 750 : 420
  const maxMs = replyLength > 70 ? 1550 : 960
  await sleep(randomInt(minMs, maxMs))
}

/** Natural pacing delay between switching from one candidate conversation to the next. */
export async function humanSwitchThreadPause(): Promise<void> {
  // Most transitions take 2.2-4.8s; occasionally (~18%) pause longer like a real HR taking a breather
  if (Math.random() < 0.18) {
    await sleep(randomInt(5200, 8800))
    return
  }
  await sleep(randomInt(2200, 4800))
}

/**
 * Subtle idle cursor drift or gentle scroll while waiting on an open Messenger window
 * during a live stay-open session, so the browser never stays pixel-frozen for minutes.
 */
export async function humanIdleMicroAction(page: Page): Promise<void> {
  if (page.isClosed()) return
  const roll = Math.random()
  if (roll > 0.38) return
  const vp = page.viewportSize() ?? { width: 1280, height: 800 }
  if (roll < 0.26) {
    // Drift mouse naturally inside the chat reading area or sidebar without clicking anything
    const targetX = randomInt(Math.round(vp.width * 0.12), Math.round(vp.width * 0.72))
    const targetY = randomInt(Math.round(vp.height * 0.22), Math.round(vp.height * 0.74))
    await humanMoveTo(page, targetX, targetY)
    return
  }
  // Gentle tiny scroll up then back down inside the open chat panel (like glancing at earlier messages)
  const chatX = randomInt(Math.round(vp.width * 0.48), Math.round(vp.width * 0.68))
  const chatY = randomInt(Math.round(vp.height * 0.35), Math.round(vp.height * 0.62))
  await humanMoveTo(page, chatX, chatY)
  await sleep(randomInt(160, 340))
  const delta = randomInt(80, 190)
  await page.mouse.wheel(0, -delta).catch(() => {})
  await sleep(randomInt(550, 1250))
  await page.mouse.wheel(0, delta + randomInt(20, 60)).catch(() => {})
}

/**
 * Executes the full human sequence for sending a Messenger reply:
 * read incoming text -> natural glance -> click composer -> type with human cadence
 * -> quick review pause -> Enter -> post-send settle.
 */
export async function humanSendMessage(
  page: Page,
  inputBox: ReturnType<Page['locator']>,
  replyText: string,
  incomingTextLength = 40,
): Promise<boolean> {
  if (page.isClosed()) return false
  if (!(await inputBox.isVisible({ timeout: 3000 }).catch(() => false))) return false

  await humanReadDelay(incomingTextLength)

  // Occasionally move cursor lightly over the chat history area before moving down to the input box
  if (Math.random() < 0.35) {
    const vp = page.viewportSize() ?? { width: 1280, height: 800 }
    await humanMoveTo(
      page,
      randomInt(Math.round(vp.width * 0.45), Math.round(vp.width * 0.68)),
      randomInt(Math.round(vp.height * 0.42), Math.round(vp.height * 0.64)),
    )
    await sleep(randomInt(220, 560))
  }

  if (!(await humanClick(inputBox))) return false
  await sleep(randomInt(340, 760))
  await humanType(page, replyText)
  await humanPauseBeforeSend(replyText.length)
  await page.keyboard.press('Enter')
  await sleep(randomInt(1500, 2800))
  return true
}

/**
 * Creates a temporary copy of an image with random trailing padding bytes so every upload
 * gets a unique SHA-256/MD5 file hash (anti-spam protection on Facebook Messenger)
 * without altering a single pixel of the visible JPEG/PNG/WebP image.
 */
export function createHashRandomizedImageCopy(sourcePath: string): string | null {
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) return null
    const raw = fs.readFileSync(sourcePath)
    if (raw.length < 128) return null
    const ext = path.extname(sourcePath).toLowerCase() || '.jpg'
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg'
    const nonce = crypto.randomBytes(randomInt(8, 16))
    const destPath = path.join(os.tmpdir(), `ff_msg_${Date.now()}_${randomInt(1000, 9999)}${safeExt}`)
    fs.writeFileSync(destPath, Buffer.concat([raw, nonce]))
    return destPath
  } catch {
    return null
  }
}

/**
 * Attaches and sends a single image in the currently open Messenger chat thread naturally,
 * randomizing its file hash beforehand and cleaning up the temp copy afterwards.
 */
export async function humanSendMessengerImage(page: Page, sourceImagePath: string): Promise<boolean> {
  if (page.isClosed()) return false
  const tempPath = createHashRandomizedImageCopy(sourceImagePath)
  if (!tempPath) return false

  try {
    let uploaded = false
    const mainFileInputs = page.locator('div[role="main"] input[type="file"]')
    const mainInputCount = await mainFileInputs.count().catch(() => 0)

    if (mainInputCount > 0) {
      await mainFileInputs.last().setInputFiles(tempPath)
      uploaded = true
    } else {
      const attachBtn = page
        .locator(
          'div[role="main"] div[role="button"][aria-label*="Đính kèm" i], div[role="main"] div[role="button"][aria-label*="Attach" i], div[role="main"] div[role="button"][aria-label*="Thêm ảnh" i], div[role="main"] div[role="button"][aria-label*="Add photo" i]',
        )
        .first()
      if (await attachBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        const chooserPromise = page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null)
        await humanClick(attachBtn)
        const chooser = await chooserPromise
        if (chooser) {
          await chooser.setFiles(tempPath)
          uploaded = true
        }
      }
    }

    if (!uploaded) {
      const anyImageInput = page.locator('input[type="file"][accept*="image"]').last()
      if ((await anyImageInput.count().catch(() => 0)) > 0) {
        await anyImageInput.setInputFiles(tempPath)
        uploaded = true
      }
    }

    if (!uploaded) return false

    // Wait for Messenger to finish rendering the image preview thumbnail before pressing send
    await sleep(randomInt(1600, 2600))

    // Prefer clicking the genuine Send button (excluding "Send a like / Gửi lượt thích")
    const sendBtns = page.locator(
      'div[role="main"] div[role="button"][aria-label*="Nhấn Enter để gửi" i], div[role="main"] div[role="button"][aria-label*="Press enter to send" i], div[role="main"] div[role="button"][aria-label="Gửi"], div[role="main"] div[role="button"][aria-label="Send"]',
    )
    const sendCount = await sendBtns.count().catch(() => 0)
    let clickedSend = false
    for (let i = sendCount - 1; i >= 0; i--) {
      const btn = sendBtns.nth(i)
      if (!(await btn.isVisible({ timeout: 500 }).catch(() => false))) continue
      const aria = ((await btn.getAttribute('aria-label').catch(() => '')) || '').toLowerCase()
      if (aria.includes('thích') || aria.includes('like') || aria.includes('biểu tượng')) continue
      if (await humanClick(btn)) {
        clickedSend = true
        break
      }
    }

    if (!clickedSend) {
      const chatInput = page.locator('div[role="main"] div[role="textbox"][contenteditable="true"]').last()
      if (await chatInput.isVisible({ timeout: 1200 }).catch(() => false)) {
        await humanClick(chatInput)
        await sleep(randomInt(250, 520))
      }
      await page.keyboard.press('Enter')
    }

    await sleep(randomInt(2200, 3400))
    return true
  } catch {
    return false
  } finally {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
    } catch {}
  }
}

/**
 * Smoothly scrolls back toward the top of a page using natural mouse wheel bursts
 * instead of an instantaneous JS `window.scrollTo({ top: 0 })` jump.
 */
export async function humanScrollUpToTop(page: Page, maxBursts = 8): Promise<void> {
  if (page.isClosed()) return
  for (let i = 0; i < maxBursts; i++) {
    const scrollY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
    if (scrollY <= 30) break
    const delta = Math.min(scrollY + randomInt(40, 120), randomInt(320, 620))
    await page.mouse.wheel(0, -delta).catch(() => {})
    await sleep(randomInt(240, 520))
  }
}

/**
 * Enters a Facebook group/profile post naturally into a Lexical contenteditable editor:
 * - Short posts (<= 140 chars): typed organically via `humanType`.
 * - Longer recruitment posts: types the first headline naturally, then inserts remaining
 *   paragraphs block-by-block with realistic HR copy/paste pauses (avoiding instant 0ms `.fill()`).
 */
export async function humanInsertPostText(
  page: Page,
  editorLoc: ReturnType<Page['locator']>,
  postText: string,
): Promise<boolean> {
  if (page.isClosed()) return false
  if (!(await humanClick(editorLoc))) return false
  await sleep(randomInt(420, 880))

  const normalized = (postText || '').replace(/\r\n/g, '\n')
  if (!normalized.trim()) return true

  if (Array.from(normalized).length <= 140) {
    await humanType(page, normalized)
    await sleep(randomInt(850, 1650))
    return true
  }

  const lines = normalized.split('\n')
  const firstLine = lines[0] || ''
  const headChars = Array.from(firstLine)
  if (headChars.length > 0 && headChars.length <= 75) {
    await humanType(page, firstLine)
  } else {
    const typedLead = headChars.slice(0, 48).join('')
    const restLead = headChars.slice(48).join('')
    if (typedLead) await humanType(page, typedLead)
    if (restLead) {
      await sleep(randomInt(350, 720))
      await page.keyboard.insertText(restLead)
    }
  }

  for (let i = 1; i < lines.length; i++) {
    await sleep(randomInt(260, 640))
    await page.keyboard.down('Shift')
    await page.keyboard.press('Enter')
    await page.keyboard.up('Shift')
    const line = lines[i]
    if (line.length > 0) {
      await sleep(randomInt(160, 420))
      await page.keyboard.insertText(line)
    }
  }

  // Natural brief re-read pause after composing a long post
  await sleep(randomInt(1100, 2200))
  return true
}

export const getVietnamTimeParts = (): { hour: number; minute: number } => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date())
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0)
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0)
  return { hour, minute }
}

export const isWithinConfiguredHours = (config: AiConfig): boolean => {
  if (config.activeHoursEnabled === false) return true
  const startHour = Math.max(0, Math.min(23, Math.floor(config.activeStartHour ?? 8)))
  const endHour = Math.max(1, Math.min(24, Math.floor(config.activeEndHour ?? 21)))
  if (startHour === endHour) return true
  const { hour } = getVietnamTimeParts()
  return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour
}

export async function humanType(page: Page, text: string): Promise<void> {
  let count = 0
  let didTypoCorrection = false
  const chars = Array.from(text)
  const allowTypo = chars.length >= 22

  for (let idx = 0; idx < chars.length; idx++) {
    const ch = chars[idx]
    if (ch === '\r') continue
    if (ch === '\n') {
      await page.keyboard.down('Shift')
      await page.keyboard.press('Enter')
      await page.keyboard.up('Shift')
      await sleep(randomInt(120, 260))
      continue
    }
    // Occasional human typo + immediate Backspace (ASCII lowercase only so Vietnamese IME/diacritics stay 100% intact)
    if (
      allowTypo &&
      !didTypoCorrection &&
      idx > 4 &&
      idx < chars.length - 4 &&
      NEARBY_ASCII_KEYS[ch] &&
      Math.random() < 0.025
    ) {
      didTypoCorrection = true
      await page.keyboard.type(NEARBY_ASCII_KEYS[ch], { delay: randomInt(50, 110) })
      await sleep(randomInt(140, 290))
      await page.keyboard.press('Backspace')
      await sleep(randomInt(90, 185))
    }

    await page.keyboard.type(ch, { delay: randomInt(42, 125) })
    count++
    if (ch === ',' || ch === '.' || ch === '?' || ch === '!') {
      await sleep(randomInt(95, 240))
    } else if (ch === ' ') {
      await sleep(randomInt(18, 65))
    } else if (count % randomInt(10, 19) === 0) {
      await sleep(randomInt(160, 420))
    }
  }
}

export async function humanClick(locator: ReturnType<Page['locator']>): Promise<boolean> {
  if (!(await locator.isVisible({ timeout: 3000 }).catch(() => false))) return false
  await locator.scrollIntoViewIfNeeded().catch(() => {})
  await sleep(randomInt(350, 800))
  const page = locator.page()
  const box = await locator.boundingBox().catch(() => null)
  if (box && box.width > 4 && box.height > 4) {
    const targetX = Math.round(box.x + box.width * (0.35 + Math.random() * 0.3))
    const targetY = Math.round(box.y + box.height * (0.35 + Math.random() * 0.3))
    await humanMoveTo(page, targetX, targetY)
    await sleep(randomInt(220, 520))
    await page.mouse.down().catch(() => {})
    await sleep(randomInt(55, 135))
    await page.mouse.up().catch(() => {})
    return true
  }
  await locator.hover().catch(() => {})
  await sleep(randomInt(220, 480))
  await locator.click().catch(async () => {
    await locator.click({ force: true }).catch(() => {})
  })
  return true
}

export function normalizeThreadKey(url: string): string {
  const clean = (url || '').split('?')[0].split('#')[0].replace(/\/+$/, '')
  return clean
    .replace(/^https?:\/\/(?:web|m|mbasic|touch)\.facebook\.com/i, 'https://www.facebook.com')
    .replace(/\/messages\/requests\/t\//i, '/messages/t/')
}
