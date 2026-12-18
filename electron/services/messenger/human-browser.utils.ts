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
  const baseMs = Math.min(4200, Math.max(1300, 1100 + Math.max(0, textLength) * 18))
  const jittered = Math.round(baseMs * (0.78 + Math.random() * 0.44))
  await sleep(jittered)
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
