import type { BrowserContext, Locator, Page } from 'playwright'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as https from 'https'
import type { StoreService } from './store.service'
import { humanClick, humanMoveTo, humanType, randomInt, sleep } from './messenger/human-browser.utils'
import { checkLoginScreen } from './messenger/messenger-dom.helpers'

type CreateManagedSession = (accountId: string) => Promise<{ context: BrowserContext; page: Page } | null>
type IsProfileBusy = (accountId: string) => boolean

const PAGE_NAME_POOL = [
  'Góc Nhỏ Bình Yên',
  'Chia Sẻ Cuộc Sống',
  'Chuyện Nhà Nông',
  'Thích Đi Phượt',
  'Yêu Động Vật',
  'Mê Xe Cộ',
  'Câu Lạc Bộ Sách Hay',
  'Hội Yêu Mèo',
  'Ghi Chú Hàng Ngày',
  'Khám Phá Quanh Ta',
  'Nhật Ký Mùa Thu',
  'Chuyện Quanh Ta',
  'Sống Khỏe Mỗi Ngày',
  'Bếp Nhà Ấm Áp',
  'Góc Thư Giãn',
]

const PAGE_BIO_POOL = [
  'Chia sẻ cuộc sống hàng ngày',
  'Nơi lưu giữ những kỷ niệm đẹp',
  'Sống chậm lại, nghĩ khác đi',
  'Đam mê xê dịch và khám phá',
  'Blog cá nhân của mình',
  'Lan tỏa năng lượng tích cực mỗi ngày',
  'Giao lưu và học hỏi mỗi ngày',
]

const VI_PAGE_CATEGORIES = ['Người sáng tạo nội dung số', 'Blog cá nhân', 'Cộng đồng', 'Blogger', 'Digital creator']
const EN_PAGE_CATEGORIES = ['Digital creator', 'Personal blog', 'Blogger', 'Video creator', 'Community']

/** Picks language-appropriate Facebook Page categories so the autocomplete dropdown always populates. */
export function pickPageCategoryCandidates(isVietnameseUi: boolean): string[] {
  return isVietnameseUi ? [...VI_PAGE_CATEGORIES] : [...EN_PAGE_CATEGORIES]
}

/**
 * Inspects Facebook's page-creation body text and returns a specific error message ONLY for
 * genuine Page creation blocks/validation errors — strictly ignoring footer links like
 * "Policies / Chính sách" or benign post-creation setup steps.
 */
export function detectPageCreationErrorText(bodyText: string): string | null {
  const norm = (bodyText || '').replace(/\s+/g, ' ').trim()
  if (!norm) return null
  const lower = norm.toLowerCase()

  // Post-creation wizard steps mean the Page was ALREADY created successfully
  const hasPostCreationStep =
    /hoàn tất thiết lập trang|finish setting up your page|tùy chỉnh trang|customize your page|kết nối whatsapp|connect whatsapp|xây dựng đối tượng trang|build your page audience|luôn cập nhật thông tin về trang|stay informed about your page/i.test(
      norm,
    )
  if (hasPostCreationStep) return null

  if (
    lower.includes('bạn đã tạo quá nhiều trang') ||
    lower.includes('you have created too many pages') ||
    lower.includes('created too many pages recently')
  ) {
    return 'Tài khoản này vừa tạo quá nhiều Trang gần đây — Facebook tạm giới hạn tạo thêm Page.'
  }

  if (
    lower.includes('không thể tạo trang') ||
    lower.includes('unable to create page') ||
    lower.includes("couldn't create page") ||
    lower.includes('cannot create a page') ||
    lower.includes('restricted from creating') ||
    lower.includes('bị hạn chế tạo trang')
  ) {
    return 'Facebook từ chối tạo Page (tài khoản đang bị hạn chế tạo Trang).'
  }

  if (
    /tên\s+.*không\s+hợp\s+lệ|the\s+name\s+.*is\s+invalid|tên\s+trang\s+không\s+tuân\s+thủ|doesn't follow our page name guidelines/i.test(
      norm,
    )
  ) {
    return 'Tên Trang bị Facebook báo không hợp lệ — hãy thử tạo lại để đổi tên khác.'
  }

  if (
    lower.includes('đã xảy ra lỗi khi tạo trang') ||
    lower.includes('an error occurred while creating') ||
    lower.includes('sorry, something went wrong')
  ) {
    return 'Facebook báo lỗi hệ thống khi tạo Trang. Hãy thử lại sau ít phút.'
  }

  return null
}

/** Returns true when the current URL or DOM shows Facebook moved past creation into the new Page or setup wizard. */
export function isPageCreationSucceeded(currentUrl: string, bodyText: string): boolean {
  const url = (currentUrl || '').toLowerCase()
  const text = bodyText || ''

  if (
    /hoàn tất thiết lập trang|finish setting up your page|tùy chỉnh trang|customize your page|kết nối whatsapp|connect whatsapp|xây dựng đối tượng trang|build your page audience|luôn cập nhật thông tin về trang|stay informed about your page|đã tạo trang|page was created/i.test(
      text,
    )
  ) {
    return true
  }

  if (
    url.includes('facebook.com/') &&
    !url.includes('/pages/creation') &&
    !url.includes('/login') &&
    !url.includes('/checkpoint') &&
    (/profile\.php\?id=\d+/i.test(url) || /facebook\.com\/[a-z0-9._-]+/i.test(url)) &&
    !/facebook\.com\/?(\?.*)?$/i.test(url)
  ) {
    return true
  }

  return false
}

export class PageFarmService {
  private readonly onLog?: (msg: string) => void
  private readonly storeService?: StoreService
  private readonly createManagedSession?: CreateManagedSession
  private readonly isProfileBusy?: IsProfileBusy

  constructor(
    onLogCallback?: (msg: string) => void,
    storeService?: StoreService,
    createManagedSession?: CreateManagedSession,
    isProfileBusy?: IsProfileBusy,
  ) {
    this.onLog = onLogCallback
    this.storeService = storeService
    this.createManagedSession = createManagedSession
    this.isProfileBusy = isProfileBusy
  }

  private log(msg: string) {
    console.log(`[PageFarm] ${msg}`)
    this.onLog?.(`[PageFarm] ${msg}`)
  }

  /**
   * Downloads a random AI face avatar with timeout, redirect support, and strict image validation
   * so an HTML error response from an upstream CDN is never uploaded to Facebook.
   */
  private async downloadRandomAvatar(url = 'https://thispersondoesnotexist.com/', redirectsLeft = 3): Promise<string> {
    return new Promise((resolve, reject) => {
      const dest = path.join(os.tmpdir(), `avatar_${Date.now()}_${randomInt(100, 999)}.jpg`)
      const req = https.get(
        url,
        {
          timeout: 10_000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
            Accept: 'image/jpeg,image/png,image/*;q=0.9',
          },
        },
        (response) => {
          const status = response.statusCode ?? 0
          if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirectsLeft > 0) {
            response.resume()
            const nextUrl = new URL(response.headers.location, url).toString()
            this.downloadRandomAvatar(nextUrl, redirectsLeft - 1).then(resolve).catch(reject)
            return
          }
          const contentType = String(response.headers['content-type'] || '').toLowerCase()
          if (status !== 200 || !contentType.startsWith('image/')) {
            response.resume()
            reject(new Error(`Avatar upstream returned HTTP ${status} (${contentType || 'unknown'})`))
            return
          }
          const file = fs.createWriteStream(dest)
          response.pipe(file)
          file.on('finish', () => {
            file.close(() => {
              try {
                const stat = fs.statSync(dest)
                if (stat.size < 2048) {
                  fs.unlinkSync(dest)
                  reject(new Error('Downloaded avatar too small'))
                  return
                }
                resolve(dest)
              } catch (err) {
                reject(err)
              }
            })
          })
          file.on('error', (err) => {
            fs.unlink(dest, () => {})
            reject(err)
          })
        },
      )
      req.on('timeout', () => {
        req.destroy(new Error('Avatar download timed out'))
      })
      req.on('error', (err) => {
        fs.unlink(dest, () => {})
        reject(err)
      })
    })
  }

  private async isBlockedByPageContext(page: Page): Promise<boolean> {
    const blockedTextVisible = await page
      .getByText(/Bạn hiện không xem được nội dung này|This content isn't available right now|Chuyển sang trang cá nhân để tạo Trang|Switch into your main profile/i)
      .first()
      .isVisible({ timeout: 1500 })
      .catch(() => false)
    if (blockedTextVisible) return true

    // If neither a Page name input nor a "Get started / Bắt đầu" wizard button is visible after loading /pages/creation
    const hasNameInput = Boolean(await this.findPageNameInput(page))
    if (hasNameInput) return false
    const hasStartWizardBtn = await page
      .locator('div[role="button"], button')
      .filter({ hasText: /^\s*(?:Bắt đầu|Get started|Tạo Trang mới|Create new Page)\s*$/i })
      .first()
      .isVisible({ timeout: 800 })
      .catch(() => false)
    return !hasStartWizardBtn
  }

  private async switchBackToMainProfile(page: Page, attemptIndex: number): Promise<boolean> {
    await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
    await sleep(randomInt(2200, 3400))

    const avatarSelectors = [
      'svg[aria-label="Trang cá nhân của bạn"]',
      'svg[aria-label="Your profile"]',
      'div[role="button"][aria-label="Trang cá nhân của bạn"]',
      'div[role="button"][aria-label="Your profile"]',
      'div[aria-label="Tài khoản"]',
      'div[aria-label="Account"]',
      'svg[aria-label="Tài khoản"]',
      'svg[aria-label="Account"]',
    ]

    let openedMenu = false
    for (const sel of avatarSelectors) {
      const loc = page.locator(sel).last()
      if (await loc.isVisible({ timeout: 900 }).catch(() => false)) {
        if (await humanClick(loc)) {
          openedMenu = true
          break
        }
      }
    }
    if (!openedMenu) return false
    await sleep(randomInt(1400, 2200))

    const seeAllBtn = page
      .locator('div[role="dialog"] div[role="button"], div[role="menu"] div[role="button"], div[role="button"]')
      .filter({ hasText: /Xem tất cả trang cá nhân|Xem tất cả trang|See all profiles/i })
      .first()
    let isSubMenuOpen = false
    if (await seeAllBtn.isVisible({ timeout: 1400 }).catch(() => false)) {
      if (await humanClick(seeAllBtn)) {
        await sleep(randomInt(1500, 2300))
        isSubMenuOpen = true
      }
    }

    const menuCandidates = page.locator(
      'div[role="dialog"] div[role="button"], div[role="dialog"] div[role="radio"], div[role="dialog"] div[role="menuitemradio"], div[role="menu"] div[role="button"], div[role="menu"] div[role="menuitem"]',
    )
    const count = Math.min(30, await menuCandidates.count().catch(() => 0))
    const validProfiles: Locator[] = []
    const seenLabels = new Set<string>()
    const excludedTextRe =
      /tạo trang|create page|xem tất cả|see all|cài đặt|settings|đăng xuất|log out|trợ giúp|help|phản hồi|feedback|màn hình|display|tìm kiếm|search|quảng cáo|meta business|chuyển trang cá nhân|select profile|chọn trang/i

    for (let i = 0; i < count; i++) {
      const loc = menuCandidates.nth(i)
      if (!(await loc.isVisible({ timeout: 250 }).catch(() => false))) continue
      const text = ((await loc.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim()
      if (!text || text.length > 60 || excludedTextRe.test(text)) continue
      if (/^\d+\s*(?:thông báo|tin nhắn|notification|unseen|update)/i.test(text)) continue
      const box = await loc.boundingBox().catch(() => null)
      if (!box || box.x < 300 || box.height < 30 || box.height > 125 || box.width < 110 || box.width > 520) continue
      const firstLine = text.split('\n')[0].trim().toLowerCase()
      if (!firstLine || seenLabels.has(firstLine)) continue
      seenLabels.add(firstLine)
      validProfiles.push(loc)
    }

    const targetIndex = isSubMenuOpen ? attemptIndex : attemptIndex - 1
    if (validProfiles.length <= targetIndex) return false

    this.log(`Thử chuyển sang hồ sơ vị trí #${targetIndex + 1} để về Nick Chính...`)
    if (!(await humanClick(validProfiles[targetIndex]))) return false
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {})
    await sleep(randomInt(2600, 3800))
    return true
  }

  private async findPageNameInput(page: Page): Promise<Locator | null> {
    const selectors = [
      page.getByLabel(/Tên Trang|Tên trang|Page name/i).first(),
      page.locator('input[aria-label*="Tên Trang" i], input[aria-label*="Tên trang" i], input[aria-label*="Page name" i]').first(),
      page.locator('input[placeholder*="Tên Trang" i], input[placeholder*="Page name" i]').first(),
      page.locator('div[role="main"] input[type="text"], form input[type="text"]').first(),
    ]
    for (const loc of selectors) {
      if (await loc.isVisible({ timeout: 900 }).catch(() => false)) {
        const aria = ((await loc.getAttribute('aria-label').catch(() => '')) || '').toLowerCase()
        if (aria.includes('tìm kiếm') || aria.includes('search') || aria.includes('hạng mục') || aria.includes('category')) {
          continue
        }
        return loc
      }
    }
    return null
  }

  private async findPageCategoryInput(page: Page): Promise<Locator | null> {
    const selectors = [
      page.getByLabel(/Hạng mục|Category/i).first(),
      page.locator('input[aria-label*="Hạng mục" i], input[aria-label*="Category" i]').first(),
      page.locator('input[placeholder*="Hạng mục" i], input[placeholder*="Category" i]').first(),
      page.locator('div[role="main"] input[role="combobox"], form input[role="combobox"]').first(),
    ]
    for (const loc of selectors) {
      if (await loc.isVisible({ timeout: 900 }).catch(() => false)) {
        return loc
      }
    }
    return null
  }

  private async findPageBioInput(page: Page): Promise<Locator | null> {
    const selectors = [
      page.getByLabel(/Tiểu sử|Bio/i).first(),
      page.locator('textarea[aria-label*="Tiểu sử" i], textarea[aria-label*="Bio" i]').first(),
      page.locator('div[role="main"] textarea, form textarea').first(),
    ]
    for (const loc of selectors) {
      if (await loc.isVisible({ timeout: 800 }).catch(() => false)) {
        return loc
      }
    }
    return null
  }

  private async selectPageCategory(page: Page, catInput: Locator, candidates: string[]): Promise<string | null> {
    for (const category of candidates) {
      if (!(await humanClick(catInput))) continue
      await sleep(randomInt(300, 600))
      // Clear any previous failed query cleanly
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => {})
      await page.keyboard.press('Backspace').catch(() => {})
      await sleep(randomInt(200, 400))

      await humanType(page, category)
      await sleep(randomInt(2200, 3200))

      // Strictly match autocomplete listbox options (NEVER generic sidebar [role="listitem"]!)
      const optionSelectors = [
        'ul[role="listbox"] li[role="option"]',
        'div[role="listbox"] div[role="option"]',
        'div[role="listbox"] [role="option"]',
        'ul[role="listbox"] li',
        '[role="option"]',
      ]
      let picked = false
      for (const sel of optionSelectors) {
        const opt = page.locator(sel).first()
        if (await opt.isVisible({ timeout: 1400 }).catch(() => false)) {
          const box = await opt.boundingBox().catch(() => null)
          if (box && box.width > 40 && box.height > 16) {
            if (await humanClick(opt)) {
              picked = true
              break
            }
          }
        }
      }

      if (!picked) {
        await page.keyboard.press('ArrowDown').catch(() => {})
        await sleep(randomInt(250, 450))
        await page.keyboard.press('Enter').catch(() => {})
      }

      await sleep(randomInt(900, 1400))

      // Verify category actually got selected (input cleared into a chip or submit button enabled)
      const remainingVal = ((await catInput.inputValue().catch(() => '')) || '').trim()
      const submitBtn = await this.findCreatePageButton(page)
      const submitDisabled = submitBtn
        ? (await submitBtn.getAttribute('aria-disabled').catch(() => '')) === 'true'
        : false
      if (picked || remainingVal === '' || (submitBtn && !submitDisabled)) {
        this.log(`Đã chọn hạng mục "${category}" thành công!`)
        return category
      }
    }
    return null
  }

  private async findCreatePageButton(page: Page): Promise<Locator | null> {
    const candidates = page
      .locator('div[role="button"], button')
      .filter({ hasText: /^\s*(?:Tạo Trang|Create Page|Tạo trang|Tiếp|Next)\s*$/i })
    const count = Math.min(10, await candidates.count().catch(() => 0))
    let fallback: Locator | null = null
    for (let i = 0; i < count; i++) {
      const loc = candidates.nth(i)
      if (!(await loc.isVisible({ timeout: 300 }).catch(() => false))) continue
      const box = await loc.boundingBox().catch(() => null)
      if (!box || box.width < 80 || box.height < 28 || box.y < 80) continue
      const text = ((await loc.innerText().catch(() => '')) || '').trim()
      if (/^(?:tạo trang|create page)$/i.test(text)) {
        return loc
      }
      if (!fallback) fallback = loc
    }
    return fallback
  }

  /**
   * Advances through Facebook's post-creation setup wizard (Bio/Contact -> Avatar -> WhatsApp Skip ->
   * Invite Friends Next -> Done/Save) in both Vietnamese and English UIs.
   */
  private async completePostCreationWizard(page: Page, avatarPath: string | null): Promise<void> {
    let avatarUploaded = false
    for (let step = 0; step < 6; step++) {
      if (page.isClosed()) break
      await sleep(randomInt(1500, 2400))

      if (avatarPath && !avatarUploaded) {
        const fileInput = page.locator('input[type="file"][accept*="image"], input[type="file"]').first()
        if ((await fileInput.count().catch(() => 0)) > 0) {
          try {
            await fileInput.setInputFiles(avatarPath)
            avatarUploaded = true
            this.log('Đã tải ảnh đại diện (Avatar) cho Page mới!')
            await sleep(randomInt(4200, 6000))
          } catch {
            // Optional step: keep going even if avatar input is hidden
          }
        }
      }

      const actionBtn = page
        .locator('div[role="button"], button')
        .filter({ hasText: /^\s*(?:Bỏ qua|Skip|Tiếp|Next|Lưu|Save|Xong|Done)\s*$/i })
        .last()
      if (!(await actionBtn.isVisible({ timeout: 1500 }).catch(() => false))) {
        break
      }
      const disabled = (await actionBtn.getAttribute('aria-disabled').catch(() => '')) === 'true'
      if (disabled) break

      const btnLabel = ((await actionBtn.innerText().catch(() => '')) || '').trim()
      this.log(`Hoàn tất bước thiết lập Page (${btnLabel})...`)
      if (!(await humanClick(actionBtn))) break
      await sleep(randomInt(2200, 3400))
      if (/^(?:xong|done|lưu|save)$/i.test(btnLabel)) {
        break
      }
    }
  }

  /**
   * Creates 1 Facebook Page safely using the account's managed OmniLogin session
   * (preserving fingerprint, fixed proxy/IPv6 LocalProxy, and profile lock).
   */
  public async createSinglePage(
    accountId: string,
    _accountCookieStr?: string,
    _userAgent?: string,
  ): Promise<{ success: boolean; msg: string; pageName?: string }> {
    if (!accountId) {
      return { success: false, msg: 'Thiếu mã tài khoản để tạo Page.' }
    }
    if (!this.createManagedSession) {
      return { success: false, msg: 'Dịch vụ trình duyệt chưa sẵn sàng, hãy khởi động lại ứng dụng.' }
    }
    if (this.isProfileBusy?.(accountId)) {
      return {
        success: false,
        msg: 'Tài khoản này đang bận chạy tác vụ tự động (quét/đăng/nuôi nick). Hãy đợi xong hoặc tạm dừng rồi tạo Page.',
      }
    }

    const account = this.storeService?.findAccountById(accountId)
    if (!account) {
      return { success: false, msg: 'Không tìm thấy tài khoản trong danh sách.' }
    }

    let context: BrowserContext | null = null
    let page: Page | null = null
    let avatarPath: string | null = null
    let accountCheckpointed = false

    try {
      this.log(`Bắt đầu tạo Page cho nick "${account.displayName || account.username}" bằng profile OmniLogin chuẩn...`)
      const session = await this.createManagedSession(accountId)
      if (!session) {
        return {
          success: false,
          msg: 'Không mở được trình duyệt cho tài khoản này (profile đang bận hoặc lỗi mạng/proxy).',
        }
      }
      context = session.context
      page = session.page

      // 1. Vào trang chủ kiểm tra đăng nhập & lướt làm ấm tự nhiên
      this.log('Đang vào Facebook kiểm tra phiên đăng nhập và làm ấm tự nhiên...')
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await sleep(randomInt(2400, 3800))

      if (await checkLoginScreen(page)) {
        accountCheckpointed = true
        this.storeService?.updateAccountStatus(accountId, 'CHECKPOINT')
        this.log('🚨 Tài khoản đã hết phiên đăng nhập / dính CHECKPOINT -> không thể tạo Page.')
        return {
          success: false,
          msg: 'Tài khoản đã hết phiên đăng nhập (CHECKPOINT). Vui lòng đăng nhập lại tài khoản này trước khi tạo Page.',
        }
      }

      const vp = page.viewportSize() ?? { width: 1280, height: 720 }
      await humanMoveTo(page, randomInt(250, Math.round(vp.width * 0.65)), randomInt(180, 420)).catch(() => {})
      for (let i = 0; i < 2; i++) {
        await page.mouse.wheel(0, randomInt(240, 480)).catch(() => {})
        await sleep(randomInt(1500, 2600))
      }

      // 2. Tải ảnh Avatar AI an toàn (không chặn tạo Page nếu lỗi mạng)
      try {
        avatarPath = await this.downloadRandomAvatar()
        this.log('Tải ảnh đại diện mẫu thành công!')
      } catch (err: any) {
        this.log(`Không tải được ảnh đại diện (${err?.message || 'lỗi mạng'}), tiếp tục tạo Page bình thường.`)
      }

      // 3. Mở trang tạo Page (tự động chuyển về Nick Chính nếu đang kẹt ở tư cách Page)
      this.log('Đang mở trang tạo Page của Facebook...')
      await page.goto('https://www.facebook.com/pages/creation/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await sleep(randomInt(2600, 3800))

      if (await checkLoginScreen(page)) {
        accountCheckpointed = true
        this.storeService?.updateAccountStatus(accountId, 'CHECKPOINT')
        return { success: false, msg: 'Tài khoản hết phiên đăng nhập khi vào trang tạo Page.' }
      }

      let blockedByPage = await this.isBlockedByPageContext(page)
      for (let attempt = 1; blockedByPage && attempt <= 4; attempt++) {
        this.log(`Phát hiện đang ở tư cách Page (lần ${attempt}/4) -> tự chuyển về Nick Chính...`)
        const switched = await this.switchBackToMainProfile(page, attempt)
        if (!switched) break
        await page.goto('https://www.facebook.com/pages/creation/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
        await sleep(randomInt(2600, 3800))
        blockedByPage = await this.isBlockedByPageContext(page)
      }

      // Bấm nút "Bắt đầu / Get started" nếu Facebook hiển thị màn chào tạo Page mới
      const startBtn = page
        .locator('div[role="button"], button')
        .filter({ hasText: /^\s*(?:Bắt đầu|Get started|Tạo Trang mới|Create new Page)\s*$/i })
        .first()
      if (await startBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
        this.log('Bấm "Bắt đầu" trên giao diện tạo Trang mới...')
        await humanClick(startBtn)
        await sleep(randomInt(1800, 2800))
      }

      const nameInput = await this.findPageNameInput(page)
      if (!nameInput) {
        const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '')
        const explicitError = detectPageCreationErrorText(bodyText)
        return {
          success: false,
          msg:
            explicitError ||
            'Không mở được form tạo Page (tài khoản có thể đang bị kẹt tư cách Page hoặc bị Facebook hạn chế tạo Trang).',
        }
      }

      // 4. Điền Tên Trang, Hạng mục & Tiểu sử như người thật
      const randomName = `${PAGE_NAME_POOL[randomInt(0, PAGE_NAME_POOL.length - 1)]} ${randomInt(100, 9999)}`
      const randomBio = PAGE_BIO_POOL[randomInt(0, PAGE_BIO_POOL.length - 1)]

      this.log(`Đang nhập tên Trang: "${randomName}"...`)
      await humanClick(nameInput)
      await sleep(randomInt(350, 700))
      await humanType(page, randomName)
      await sleep(randomInt(700, 1300))

      // Trường hợp wizard nhiều bước (Tên -> bấm Tiếp -> Hạng mục)
      let catInput = await this.findPageCategoryInput(page)
      if (!catInput) {
        const nextBtn = page
          .locator('div[role="button"], button')
          .filter({ hasText: /^\s*(?:Tiếp|Next)\s*$/i })
          .first()
        if (await nextBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
          await humanClick(nextBtn)
          await sleep(randomInt(1600, 2600))
          catInput = await this.findPageCategoryInput(page)
        }
      }

      if (catInput) {
        const pageBodySample = await page.evaluate(() => (document.body?.innerText || '').slice(0, 1500)).catch(() => '')
        const isVietnameseUi = /tạo trang|hạng mục|tiểu sử|trang cá nhân/i.test(pageBodySample)
        const categoryCandidates = pickPageCategoryCandidates(isVietnameseUi)
        const pickedCategory = await this.selectPageCategory(page, catInput, categoryCandidates)
        if (!pickedCategory) {
          return {
            success: false,
            msg: 'Không chọn được Hạng mục (Category) trên form tạo Page của Facebook. Hãy thử lại.',
          }
        }
      }

      const bioInput = await this.findPageBioInput(page)
      if (bioInput) {
        this.log(`Đang nhập tiểu sử: "${randomBio}"...`)
        if (await humanClick(bioInput)) {
          await sleep(randomInt(300, 600))
          await humanType(page, randomBio)
          await sleep(randomInt(500, 900))
        }
      }

      // 5. Bấm nút Tạo Trang & chờ kết quả thực tế (polling thay vì ngủ mù)
      const createBtn = await this.findCreatePageButton(page)
      if (!createBtn) {
        return { success: false, msg: 'Không tìm thấy nút "Tạo Trang" trên màn hình.' }
      }
      const isBtnDisabled = (await createBtn.getAttribute('aria-disabled').catch(() => '')) === 'true'
      if (isBtnDisabled) {
        return {
          success: false,
          msg: 'Nút "Tạo Trang" đang bị khóa (chưa đủ Tên Trang hoặc Hạng mục hợp lệ).',
        }
      }

      this.log('Đang bấm nút "Tạo Trang" và chờ Facebook xử lý...')
      await humanClick(createBtn)

      let createdOk = false
      let creationError: string | null = null
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && !page.isClosed()) {
        await sleep(1800)
        const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '')
        if (isPageCreationSucceeded(page.url(), bodyText)) {
          createdOk = true
          break
        }
        const errText = detectPageCreationErrorText(bodyText)
        if (errText) {
          creationError = errText
          break
        }
      }

      if (creationError) {
        this.log(`❌ ${creationError}`)
        return { success: false, msg: creationError }
      }

      if (!createdOk) {
        return {
          success: false,
          msg: 'Đã bấm "Tạo Trang" nhưng Facebook chưa chuyển sang bước hoàn tất (tài khoản có thể đang bị giới hạn tạo Page).',
        }
      }

      // 6. Hoàn tất bước Avatar + Wizard (Tiếp / Bỏ qua / Lưu / Xong)
      this.log('Tạo Page thành công! Đang hoàn tất bước thiết lập & ảnh đại diện...')
      await this.completePostCreationWizard(page, avatarPath)

      // 7. Dắt Page mới lướt Watch nhẹ tăng độ tự nhiên
      this.log('Đang lướt nhẹ Facebook vài giây để làm ấm Page mới...')
      await page.goto('https://www.facebook.com/watch/', { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {})
      await sleep(randomInt(2000, 3200))
      for (let i = 0; i < 2; i++) {
        await page.mouse.wheel(0, randomInt(260, 520)).catch(() => {})
        await sleep(randomInt(2000, 3200))
      }

      this.log(`✅ Hoàn thành tạo Page: "${randomName}"!`)
      return { success: true, msg: 'Tạo Page thành công', pageName: randomName }
    } catch (e: any) {
      const shortErr = String(e?.message || e || 'Lỗi không xác định').split('\n')[0]
      this.log(`❌ Lỗi tạo Page: ${shortErr}`)
      return { success: false, msg: shortErr }
    } finally {
      if (avatarPath && fs.existsSync(avatarPath)) {
        try {
          fs.unlinkSync(avatarPath)
        } catch {}
      }
      if (context) {
        if (!accountCheckpointed && page && !page.isClosed()) {
          const latestCookies = await context.cookies().catch(() => [])
          if (latestCookies.length > 0) {
            this.storeService?.updateAccountCookie(accountId, JSON.stringify(latestCookies))
          }
        }
        await context.close().catch(() => {})
      }
    }
  }
}
