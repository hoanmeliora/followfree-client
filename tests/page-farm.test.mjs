import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  PageFarmService,
  pickPageCategoryCandidates,
  detectPageCreationErrorText,
  isPageCreationSucceeded,
} = require('../dist-electron/services/page-farm.service.js')
const {
  classifyBrowserLaunchError,
  isRecoverableBrowserLaunchError,
} = require('../dist-electron/services/worker.service.js')

test('pickPageCategoryCandidates matches Vietnamese and English Facebook UIs', () => {
  const vi = pickPageCategoryCandidates(true)
  assert.ok(vi.includes('Người sáng tạo nội dung số'))
  assert.ok(vi.includes('Blog cá nhân'))

  const en = pickPageCategoryCandidates(false)
  assert.ok(en.includes('Digital creator'))
  assert.ok(en.includes('Personal blog'))
})

test('detectPageCreationErrorText flags real Facebook blocks while ignoring footer Policies links', () => {
  // Footer links containing "Policies" or generic wording must NOT trigger false policy errors
  assert.equal(
    detectPageCreationErrorText('Tạo Trang · Quyền riêng tư · Điều khoản · Policies · Meta © 2026'),
    null,
  )
  // Post-creation wizard means creation ALREADY succeeded
  assert.equal(
    detectPageCreationErrorText('Hoàn tất thiết lập Trang của bạn · Liên hệ · Đã xảy ra lỗi nhỏ ở bản xem trước'),
    null,
  )

  // Real Facebook Page creation blocks MUST be detected with actionable messages
  assert.match(
    detectPageCreationErrorText('Bạn đã tạo quá nhiều Trang gần đây. Vui lòng thử lại sau.'),
    /quá nhiều Trang/i,
  )
  assert.match(
    detectPageCreationErrorText('You have created too many Pages recently. Please try again later.'),
    /quá nhiều Trang/i,
  )
  assert.match(
    detectPageCreationErrorText('Không thể tạo Trang lúc này do tài khoản bị hạn chế.'),
    /từ chối tạo Page|hạn chế/i,
  )
  assert.match(
    detectPageCreationErrorText('The name "Test 123" is invalid. Please choose another name.'),
    /không hợp lệ/i,
  )
  assert.match(
    detectPageCreationErrorText('An error occurred while creating your Page.'),
    /lỗi hệ thống/i,
  )
})

test('isPageCreationSucceeded detects setup wizard steps and new Page URLs while rejecting login/creation URLs', () => {
  assert.equal(
    isPageCreationSucceeded(
      'https://www.facebook.com/pages/creation/',
      'Hoàn tất thiết lập Trang của bạn · Trang web · Số điện thoại',
    ),
    true,
  )
  assert.equal(
    isPageCreationSucceeded(
      'https://www.facebook.com/pages/creation/',
      'Customize your Page · Add profile picture',
    ),
    true,
  )
  assert.equal(
    isPageCreationSucceeded('https://www.facebook.com/profile.php?id=6158899001122', 'Góc Nhỏ Bình Yên 2026'),
    true,
  )
  assert.equal(
    isPageCreationSucceeded('https://www.facebook.com/pages/creation/', 'Tạo Trang · Tên Trang (bắt buộc)'),
    false,
  )
  assert.equal(
    isPageCreationSucceeded('https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2Fpages%2Fcreation%2F', 'Đăng nhập Facebook'),
    false,
  )
  assert.equal(
    isPageCreationSucceeded('https://www.facebook.com/checkpoint/12345/', 'Kiểm tra bảo mật'),
    false,
  )
})

test('PageFarmService guards busy profiles and missing accounts without launching a browser', async () => {
  let sessionCalled = false
  const fakeStore = {
    findAccountById: (id) => (id === 'acc_1' ? { id: 'acc_1', username: 'Clone 1', platform: 'FACEBOOK', status: 'ACTIVE' } : undefined),
  }
  const service = new PageFarmService(
    undefined,
    fakeStore,
    async () => {
      sessionCalled = true
      return null
    },
    (id) => id === 'acc_1',
  )

  const busyRes = await service.createSinglePage('acc_1')
  assert.equal(busyRes.success, false)
  assert.match(busyRes.msg, /đang bận/i)
  assert.equal(sessionCalled, false)

  const missingRes = await service.createSinglePage('acc_missing')
  assert.equal(missingRes.success, false)
  assert.match(missingRes.msg, /Không tìm thấy tài khoản/i)
  assert.equal(sessionCalled, false)
})

test('classifyBrowserLaunchError distinguishes Windows Chrome sudden close from real proxy/network errors', () => {
  // Exact Telegram screenshot error: Chrome closed on launch while --proxy-server= appeared in Browser logs
  const chromeClosedWithProxyFlag = [
    'browserType.launchPersistentContext: Target page, context or browser has been closed',
    'Browser logs:',
    '',
    '<launching> C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe --no-sandbox --proxy-server=http://127.0.0.1:45123 --user-data-dir=C:\\Users\\Admin\\AppData\\Roaming\\followfree\\profiles\\acc_1',
    '<launched> pid=14820',
  ].join('\n')

  const classifiedClosed = classifyBrowserLaunchError(chromeClosedWithProxyFlag)
  assert.equal(classifiedClosed.kind, 'browser_closed')
  assert.equal(isRecoverableBrowserLaunchError(chromeClosedWithProxyFlag), true)
  assert.equal(classifiedClosed.summary.includes('<launching>'), false)

  // Genuine proxy/network failures MUST still classify as proxy_network and NOT be treated as browser_closed
  const realProxyErr = 'page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://www.facebook.com/'
  assert.equal(classifyBrowserLaunchError(realProxyErr).kind, 'proxy_network')
  assert.equal(isRecoverableBrowserLaunchError(realProxyErr), false)

  const realConnRefused = 'Error: connect ECONNREFUSED 127.0.0.1:8888'
  assert.equal(classifyBrowserLaunchError(realConnRefused).kind, 'proxy_network')
})
