import type { Page } from 'playwright'
import type { AiConfig } from '../store.service'

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const randomInt = (min: number, max: number): number =>
  Math.floor(Math.random() * (max - min + 1)) + min

const pageMousePositions = new WeakMap<Page, { x: number; y: number }>()

export async function humanMoveTo(page: Page, targetX: number, targetY: number): Promise<void> {
  const start = pageMousePositions.get(page) ?? { x: randomInt(180, 420), y: randomInt(160, 360) }
  const steps = randomInt(8, 16)
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
    const jitterX = i < steps ? randomInt(-4, 4) : 0
    const jitterY = i < steps ? randomInt(-4, 4) : 0
    const x = Math.round(start.x + (targetX - start.x) * ease + jitterX)
    const y = Math.round(start.y + (targetY - start.y) * ease + jitterY)
    await page.mouse.move(x, y).catch(() => {})
    await sleep(randomInt(12, 32))
  }
  pageMousePositions.set(page, { x: targetX, y: targetY })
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
  for (const ch of text) {
    await page.keyboard.type(ch, { delay: randomInt(45, 130) })
    count++
    if (count % randomInt(9, 18) === 0) {
      await sleep(randomInt(180, 450))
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
  return clean.replace(/^https?:\/\/(?:web|m|mbasic|touch)\.facebook\.com/i, 'https://www.facebook.com')
}
