import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  normalizeLocalProxyUrl,
  isSellerOrSpamRejectReason,
  shouldRescanHrPostComments,
  selectNextScannerAccount,
  computeNextGroupCursor,
  parsePostAgeDays,
  evaluateCandidateComment,
  isRecruiterCommentText,
  isAnonymousAuthorName,
  getCleanPostWords,
} = require('../dist-electron/services/scanner/scanner.service.js')

test('normalizeLocalProxyUrl keeps full proxy URL intact without double-prefixing', () => {
  assert.equal(normalizeLocalProxyUrl('http://127.0.0.1:8890'), 'http://127.0.0.1:8890')
  assert.equal(normalizeLocalProxyUrl('  http://127.0.0.1:8891  '), 'http://127.0.0.1:8891')
  assert.equal(normalizeLocalProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080')
  assert.equal(normalizeLocalProxyUrl('8890'), 'http://127.0.0.1:8890')
  assert.equal(normalizeLocalProxyUrl(8892), 'http://127.0.0.1:8892')
  assert.equal(normalizeLocalProxyUrl(''), undefined)
  assert.equal(normalizeLocalProxyUrl(null), undefined)
  assert.equal(normalizeLocalProxyUrl('http://127.0.0.1:http://127.0.0.1:8890'), undefined)
  assert.equal(normalizeLocalProxyUrl('99999'), undefined)
})

test('selectNextScannerAccount prioritizes pendingQueue without mutating it and rotates fairly otherwise', () => {
  const accounts = [
    { id: 'acc_busy', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'acc_cp', platform: 'FACEBOOK', status: 'CHECKPOINT' },
    { id: 'acc_tt', platform: 'TIKTOK', status: 'ACTIVE' },
    { id: 'acc_1', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'acc_2', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'acc_queued', platform: 'FACEBOOK', status: 'ACTIVE' },
  ]
  const pendingQueue = ['acc_busy', 'acc_queued']

  const fromQueue = selectNextScannerAccount({
    accounts,
    pendingQueue,
    isBusy: (id) => id === 'acc_busy',
    getStats: () => ({ scansToday: 5, lastActiveAt: 100 }),
  })
  assert.equal(fromQueue?.account.id, 'acc_queued')
  assert.equal(fromQueue?.fromQueue, true)
  // Pure helper must never mutate caller queue
  assert.deepEqual(pendingQueue, ['acc_busy', 'acc_queued'])

  const rotated = selectNextScannerAccount({
    accounts,
    pendingQueue: [],
    isBusy: (id) => id === 'acc_busy',
    getStats: (id) => {
      if (id === 'acc_1') return { scansToday: 2, lastActiveAt: 500 }
      if (id === 'acc_2') return { scansToday: 1, lastActiveAt: 900 }
      return { scansToday: 1, lastActiveAt: 300 }
    },
  })
  assert.equal(rotated?.account.id, 'acc_queued')
  assert.equal(rotated?.fromQueue, false)

  // Avoids repeating the account that just finished a 3-6 group batch when another eligible account exists
  const switched = selectNextScannerAccount({
    accounts,
    pendingQueue: ['acc_queued'],
    isBusy: (id) => id === 'acc_busy',
    getStats: () => ({ scansToday: 0, lastActiveAt: 0 }),
    lastUsedAccountId: 'acc_queued',
  })
  assert.notEqual(switched?.account.id, 'acc_queued')

  // Falls back to the same account when it is the only eligible account
  const solo = selectNextScannerAccount({
    accounts: [{ id: 'only_one', platform: 'FACEBOOK', status: 'ACTIVE' }],
    pendingQueue: [],
    isBusy: () => false,
    getStats: () => ({ scansToday: 3, lastActiveAt: 1000 }),
    lastUsedAccountId: 'only_one',
  })
  assert.equal(solo?.account.id, 'only_one')
})

test('computeNextGroupCursor advances across 3-6 group batches and wraps cleanly at round end', () => {
  const turn1 = computeNextGroupCursor(12, 0, 4)
  assert.deepEqual(turn1, { nextCursor: 4, roundCompleted: false, remainingGroups: 8 })

  const turn2 = computeNextGroupCursor(12, turn1.nextCursor, 5)
  assert.deepEqual(turn2, { nextCursor: 9, roundCompleted: false, remainingGroups: 3 })

  const turn3 = computeNextGroupCursor(12, turn2.nextCursor, 3)
  assert.deepEqual(turn3, { nextCursor: 0, roundCompleted: true, remainingGroups: 0 })

  // Shrinks list safely when startCursor exceeds new totalGroups
  const shrunk = computeNextGroupCursor(5, 10, 3)
  assert.deepEqual(shrunk, { nextCursor: 3, roundCompleted: false, remainingGroups: 2 })

  // Empty list completes immediately
  assert.deepEqual(computeNextGroupCursor(0, 0, 0), { nextCursor: 0, roundCompleted: true, remainingGroups: 0 })
})

test('shouldRescanHrPostComments only allows fresh (<24h) HR posts and never rescans 24h+ or spam posts', () => {
  // Fresh HR post (<24h) with comments enabled -> allowed to pick up new comments
  assert.equal(
    shouldRescanHrPostComments({
      isPreviouslyScanned: true,
      ageDays: parsePostAgeDays('2 giờ'),
      scanCommentsEnabled: true,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài tuyển dụng HR dài hơn 30 từ',
    }),
    true,
  )

  // HR post 24h+ old ("Hôm qua", "1 ngày", "2 ngày") -> NEVER re-scanned
  assert.equal(
    shouldRescanHrPostComments({
      isPreviouslyScanned: true,
      ageDays: parsePostAgeDays('Hôm qua'),
      scanCommentsEnabled: true,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài tuyển dụng HR dài hơn 30 từ',
    }),
    false,
  )
  assert.equal(
    shouldRescanHrPostComments({
      isPreviouslyScanned: true,
      ageDays: parsePostAgeDays('1 ngày'),
      scanCommentsEnabled: true,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài tuyển dụng HR dài hơn 30 từ',
    }),
    false,
  )

  // Unknown timestamp (null) -> do not re-scan
  assert.equal(
    shouldRescanHrPostComments({
      isPreviouslyScanned: true,
      ageDays: null,
      scanCommentsEnabled: true,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài tuyển dụng HR',
    }),
    false,
  )

  // Spam / seller / room rental / transport posts -> never re-scan even when <24h
  assert.equal(isSellerOrSpamRejectReason('Bài cho thuê phòng trọ'), true)
  assert.equal(
    shouldRescanHrPostComments({
      isPreviouslyScanned: true,
      ageDays: 0,
      scanCommentsEnabled: true,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài cho thuê phòng trọ',
    }),
    false,
  )

  // Candidate post already matched directly or comment scanning disabled -> do not re-scan
  assert.equal(
    shouldRescanHrPostComments({
      isPreviouslyScanned: true,
      ageDays: 0,
      scanCommentsEnabled: true,
      postMatchedAsCandidate: true,
    }),
    false,
  )
  assert.equal(
    shouldRescanHrPostComments({
      isPreviouslyScanned: true,
      ageDays: 0,
      scanCommentsEnabled: false,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài tuyển dụng HR',
    }),
    false,
  )
})

test('evaluateCandidateComment and isRecruiterCommentText block rival HR comments with inbox/phone while keeping real job seekers', () => {
  const hrComments = [
    'Ib mình nhé 0867623893',
    'Ib em nhé 0867623893',
    'Ib 0867623893',
    'Kb zalo 0867623893',
    'Zalo mình 0867623893',
    'Lh 0867623893 đi làm luôn',
    '0867623893',
    'Ib mình nhé',
    'Check ib nhé bạn',
    'Đã ib ạ',
    'Bên mình đang tuyển KCN Đồng Văn ib',
  ]
  for (const cmt of hrComments) {
    assert.equal(isRecruiterCommentText(cmt, 'Nguyễn Lan'), true, `Should detect HR: ${cmt}`)
    assert.equal(evaluateCandidateComment(cmt, 'Nguyễn Lan').matched, false, `Should reject HR comment: ${cmt}`)
  }

  // Genuine job seekers MUST still pass
  const candidateComments = [
    'Cho em xin 1 slot ạ',
    'Còn tuyển nam không chị',
    'Ib em ạ',
    'Quan tâm ạ',
    'Em nam 25t tìm việc ở Đồng Văn sđt 0987654321',
  ]
  for (const cmt of candidateComments) {
    assert.equal(isRecruiterCommentText(cmt, 'Trần Minh'), false, `Must NOT flag candidate as HR: ${cmt}`)
    assert.equal(evaluateCandidateComment(cmt, 'Trần Minh').matched, true, `Should match candidate comment: ${cmt}`)
  }
})

test('isAnonymousAuthorName and getCleanPostWords handle anonymous Facebook group job-seeker posts cleanly', () => {
  for (const name of [
    'Thành viên ẩn danh',
    'Người tham gia ẩn danh',
    'Người tham gia ẩn danh 123',
    'Anonymous participant',
    'Anonymous member',
    'Thành viên nhóm',
    '',
  ]) {
    assert.equal(isAnonymousAuthorName(name), true, `Should detect anonymous author: ${name}`)
  }

  assert.equal(isAnonymousAuthorName('Nguyễn Văn Hùng'), false)
  assert.equal(isAnonymousAuthorName('Trần Lan Anh'), false)

  const words = getCleanPostWords('Người tham gia ẩn danh Em nữ 24t cần tìm việc làm KCN Đồng Văn', 'Thành viên ẩn danh')
  assert.equal(words.join(' ').toLowerCase().includes('ẩn danh'), false)
  assert.ok(words.length >= 6)
})
