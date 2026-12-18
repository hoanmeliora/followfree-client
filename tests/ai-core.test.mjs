import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  detectRegionScope,
  humanizeVietnameseMessengerText,
  sanitizeOutreachMessage,
  sanitizeLearnedRule,
  extractVietnamesePhones,
  getTodayVietnamDateLabel,
} = require('../dist-electron/services/ai.service.js')
const { normalizeThreadKey } = require('../dist-electron/services/messenger/human-browser.utils.js')
const {
  parseSidebarThreadPreview,
  isOutgoingPreviewText,
} = require('../dist-electron/services/messenger/messenger-dom.helpers.js')
const { normalizeFacebookProfileLink } = require('../dist-electron/services/store.service.js')

test('detectRegionScope classifies Ha Nam, remote provinces, and unknown regions accurately', () => {
  assert.equal(detectRegionScope('Việc làm Hà Nam 24h', 'Em cần tìm việc hành chính ạ'), 'local_hanam')
  assert.equal(detectRegionScope('Tuyển dụng KCN Đồng Văn', 'Nam 24t xin việc'), 'local_hanam')
  assert.equal(detectRegionScope('Việc làm Thanh Hóa', 'Em nam 25t tìm việc làm ngay ạ'), 'remote_province')
  assert.equal(detectRegionScope('Hội tìm việc Nghệ An - Hà Tĩnh', 'Cần tìm việc công nhân'), 'remote_province')
  assert.equal(detectRegionScope('Việc làm Hòa Bình - Sơn La - Điện Biên', 'Tìm việc đi làm luôn'), 'remote_province')
  // Remote group, but candidate explicitly asks for Dong Van - Ha Nam -> treat as local_hanam
  assert.equal(
    detectRegionScope('Việc làm Nghệ An', 'Em muốn tìm công ty ở KCN Đồng Văn Hà Nam ạ'),
    'local_hanam',
  )
  assert.equal(detectRegionScope('Tìm việc làm phổ thông toàn quốc', 'Em đang cần tìm việc gấp'), 'unknown')
})

test('humanizeVietnameseMessengerText removes AI fingerprints cleanly', () => {
  assert.equal(
    humanizeVietnameseMessengerText('"**Chào anh** – bên em ở Đồng Văn — nhắn Zalo 0888928522 nha!!"'),
    'Chào anh, bên em ở Đồng Văn, nhắn zl 0888928522 nha!',
  )
})

test('sanitizeOutreachMessage blocks links/phones and enforces concise phone-chat length bounds', () => {
  assert.equal(sanitizeOutreachMessage('Chào anh'), undefined)
  assert.equal(sanitizeOutreachMessage('Inbox Zalo 0987654321 nhé anh ơi'), undefined)
  assert.equal(sanitizeOutreachMessage('Xem việc tại https://example.com nhé'), undefined)
  assert.equal(sanitizeOutreachMessage('Nhắn qua zalo.me/0912345678 nhé chị'), undefined)

  const conciseRemoteGreeting =
    'Em chào anh ạ, mình có xuống Đồng Văn Hà Nam làm được không ạ?'
  assert.equal(sanitizeOutreachMessage(`"${conciseRemoteGreeting}"`), conciseRemoteGreeting)
  // Rambling verbose first-touch outreach (>135 chars) must be rejected so fallback uses a short natural line
  const ramblingGreeting =
    'Em chào anh ạ, bên em ở KCN Đồng Văn Hà Nam đang có cty thưởng cao, miễn phí ký túc điều hòa với xe đưa đón đi làm, không biết anh có đi xa được không ạ?'
  assert.equal(sanitizeOutreachMessage(ramblingGreeting), undefined)
  assert.equal(
    sanitizeOutreachMessage('Chào anh – bên em ở Đồng Văn — đang tuyển ạ'),
    'Chào anh, bên em ở Đồng Văn, đang tuyển ạ',
  )
  assert.equal(sanitizeOutreachMessage('a'.repeat(145)), undefined)
  // Must start with a polite greeting and must not contain blunt abbreviations
  assert.equal(sanitizeOutreachMessage('chị đang cần tìm việc lm đúng kh ạ'), undefined)
  assert.equal(sanitizeOutreachMessage('Chị đang tìm việc làm ở khu vực nào ạ?'), undefined)
  assert.equal(sanitizeOutreachMessage('Em chào chị, chị đang tìm việc lm đúng không ạ?'), undefined)
  assert.equal(sanitizeOutreachMessage('Dạ em chào chị ạ, không biết chị đang tìm việc quanh đâu thế ạ?'), 'Dạ em chào chị ạ, không biết chị đang tìm việc quanh đâu thế ạ?')
})

test('extractVietnamesePhones extracts mobile numbers and ignores salaries, years, dates, and FB IDs', () => {
  assert.deepEqual(
    extractVietnamesePhones('SĐT em là 0987.654.321, hoặc số phụ +84 38-123-4567 và 0987654321 ạ'),
    ['0987654321', '0381234567'],
  )
  assert.deepEqual(
    extractVietnamesePhones('Lương 5.600.000đ thưởng 16.550.000đ sinh năm 1998 ngày 15/12/2026 ID 61593080375248'),
    [],
  )
})

test('getTodayVietnamDateLabel converts UTC timestamp to Vietnam UTC+7 date accurately', () => {
  // 2026-12-15T18:30:00Z is 2026-12-16 01:30 in UTC+7 (Wednesday = Thứ Tư)
  const label = getTodayVietnamDateLabel(new Date('2026-12-15T18:30:00Z'))
  assert.equal(label, '16/12/2026 (Thứ Tư)')
})

test('normalizeThreadKey and normalizeFacebookProfileLink produce canonical keys', () => {
  assert.equal(
    normalizeThreadKey('https://web.facebook.com/messages/e2ee/t/904866952559583/?ref=notif'),
    'https://www.facebook.com/messages/e2ee/t/904866952559583',
  )
  assert.equal(
    normalizeFacebookProfileLink('https://www.facebook.com/groups/12345/user/61593228383840/?__cft__=abc'),
    'https://www.facebook.com/profile.php?id=61593228383840',
  )
})

test('initial-jobs.json seed file is valid and prioritizes Qisda and WNC', () => {
  const seedPath = path.resolve('dist-electron/data/initial-jobs.json')
  const jobs = JSON.parse(fs.readFileSync(seedPath, 'utf8'))
  assert.equal(Array.isArray(jobs), true)
  assert.equal(jobs.length, 5)
  assert.match(jobs[0].title, /\[ƯU TIÊN\].*QISDA/i)
  assert.match(jobs[0].salary || '', /35k\/giờ/i)
  assert.match(jobs[1].title, /\[ƯU TIÊN\].*WNC/i)
  assert.match(jobs[1].salary || '', /1\.900\.000đ/i)
  assert.match(jobs[4].title, /QUẢN LÝ|DL-OF/i)
  assert.match(jobs[4].description || '', /Risuntek/i)
  assert.match(jobs[4].description || '', /KTV EE/i)
  assert.match(jobs[4].requirements || '', /CV/i)
  for (const job of jobs) {
    assert.ok(job.id && job.title && job.status === 'active')
    assert.equal(job.contactInfo, '0888928522')
    assert.equal(/phỏng vấn hằng ngày/i.test(job.interviewSchedule || ''), false)
  }
})

test('sanitizeLearnedRule keeps tactical advice and rejects volatile money/phone/URL rules', () => {
  const validRule =
    'Khi ứng viên tỉnh xa băn khoăn về chi phí, nhấn mạnh KTX điều hòa miễn phí và xe đưa đón trước khi chốt lịch phỏng vấn.'
  assert.equal(sanitizeLearnedRule(`- "${validRule}"`), validRule)
  assert.equal(sanitizeLearnedRule('Luôn hứa thưởng 16.550.000đ cho mọi ứng viên mới'), undefined)
  assert.equal(sanitizeLearnedRule('Cam kết thưởng 9 triệu khi làm đủ 6 tháng'), undefined)
  assert.equal(sanitizeLearnedRule('Nhắn khách gọi số 0987654321 để đăng ký'), undefined)
  assert.equal(sanitizeLearnedRule('Gửi link https://zalo.me/g/abc cho ứng viên'), undefined)
  assert.equal(sanitizeLearnedRule('Quá ngắn'), undefined)
})

test('initial-faqs.json seed file is emitted and contains 16 expert KCN recruitment scenarios', () => {
  const faqSeedPath = path.resolve('dist-electron/data/initial-faqs.json')
  const faqs = JSON.parse(fs.readFileSync(faqSeedPath, 'utf8'))
  assert.equal(Array.isArray(faqs), true)
  assert.equal(faqs.length, 16)
  for (const item of faqs) {
    assert.ok(item.id && item.question && item.answer)
    assert.ok(item.answer.length <= 170, `FAQ answer too verbose (${item.answer.length} chars): ${item.id}`)
    assert.equal(/zalo/i.test(item.answer), false, `FAQ answer must not use full word "Zalo": ${item.id}`)
    assert.equal(/[–—]/.test(item.answer), false)
    assert.equal(/tuyệt đối miễn phí 100%|thu nhập thực nhận|quý ứng viên/i.test(item.answer), false)
  }
})

test('parseSidebarThreadPreview strips unread accessibility labels and detects outgoing "Bạn:" previews', () => {
  const outgoingCase = parseSidebarThreadPreview([
    'Đồng P.Anh',
    'Tin nhắn chưa đọc:',
    'Bạn: chị đang cần tìm việc lm đúng kh ạ',
  ])
  assert.equal(outgoingCase.label, 'Đồng P.Anh')
  assert.equal(outgoingCase.preview, 'Bạn: chị đang cần tìm việc lm đúng kh ạ')
  assert.equal(outgoingCase.isOutgoing, true)
  assert.equal(isOutgoingPreviewText('Tin nhắn chưa đọc: • Bạn: chị đang cần tìm việc lm đúng kh ạ'), true)

  const incomingCase = parseSidebarThreadPreview([
    'Minh Tuấn',
    'Tin nhắn chưa đọc:',
    'Em ở Nghệ An muốn xin việc Đồng Văn',
    '2 phút',
  ])
  assert.equal(incomingCase.label, 'Minh Tuấn')
  assert.equal(incomingCase.preview, 'Em ở Nghệ An muốn xin việc Đồng Văn')
  assert.equal(incomingCase.isOutgoing, false)
  assert.equal(isOutgoingPreviewText(incomingCase.preview), false)

  const englishOutgoing = parseSidebarThreadPreview(['John Doe', 'Unread message:', 'You: Hi there'])
  assert.equal(englishOutgoing.isOutgoing, true)

  const connectedNotice = parseSidebarThreadPreview([
    'Lan Anh',
    'Các bạn hiện đã kết nối trên Messenger',
    'Vừa xong',
  ])
  assert.equal(connectedNotice.isOutgoing, true)

  const reactionNotice = parseSidebarThreadPreview([
    'Huy Hoàng',
    'Đã bày tỏ cảm xúc 👍 về tin nhắn của bạn',
    '5 phút',
  ])
  assert.equal(reactionNotice.isOutgoing, true)
})
