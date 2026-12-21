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
  resolveCompetitorPageSearchTargets,
  parsePostAgeDays,
  evaluateGroupFeedAgeStep,
  MAX_CONSECUTIVE_OLD_POSTS_STOP,
  evaluatePostMatch,
  evaluateCandidateComment,
  isRecruiterCommentText,
  isAnonymousAuthorName,
  getCleanPostWords,
  parseCommentCountLabel,
  isViewCommentsButtonLabel,
  isInlineExpandCommentsLabel,
  computeGroupFeedScrollDelta,
  pickStatsBarCommentCandidateIndex,
  pickInlineActionRowCommentBadgeIndex,
  shouldInspectHrPostComments,
  MAX_HR_COMMENT_INSPECT_AGE_DAYS,
  buildOwnAccountIdentities,
  isOwnAccountAuthor,
  isOwnRecruitmentPost,
  buildCommentLeadContent,
  extractFacebookPostId,
  isExactPostUrl,
  extractPostUrlFromCandidatePayload,
  parseGroupMemberCount,
  MIN_GROUP_MEMBERS,
} = require('../dist-electron/services/scanner/scanner.service.js')
const { isSameLead } = require('../dist-electron/services/store.service.js')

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

  // Competitor page search MUST NEVER fall back to post-filter keywords or run when toggle is off
  assert.deepEqual(
    resolveCompetitorPageSearchTargets({ scanCompetitorPages: true, competitorPageKeywords: [] }),
    [],
  )
  assert.deepEqual(
    resolveCompetitorPageSearchTargets({ scanCompetitorPages: false, competitorPageKeywords: ['tuyển dụng đồng văn'] }),
    [],
  )
  assert.deepEqual(
    resolveCompetitorPageSearchTargets({
      scanCompetitorPages: true,
      competitorPageKeywords: ['  tuyển dụng qisda  ', 'ab', 'https://www.facebook.com/page1'],
    }),
    ['tuyển dụng qisda', 'https://www.facebook.com/page1'],
  )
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

  // Genuine job seekers MUST still pass (including real KCN worker age/condition/company questions)
  const candidateComments = [
    'Cho em xin 1 slot ạ',
    'Còn tuyển nam không chị',
    'Ib em ạ',
    'Quan tâm ạ',
    'Em nam 25t tìm việc ở Đồng Văn sđt 0987654321',
    'Lấy tuổi bao nhiêu vậy bạn',
    'Sinh năm 85 có nhận không ạ',
    'Có hình xăm có nhận không chị',
    'Công ty nào vậy bạn',
    'Làm đứng hay ngồi vậy ạ',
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

test('parsePostAgeDays parses Vietnamese, English, abbreviated thg/Dec, slash dates, and year-rollover accurately', () => {
  const refDec18 = new Date(2026, 11, 18, 17, 0, 0) // 18/12/2026
  assert.equal(parsePostAgeDays('Vừa xong', refDec18), 0)
  assert.equal(parsePostAgeDays('2 giờ', refDec18), 0)
  assert.equal(parsePostAgeDays('Hôm qua', refDec18), 1)
  assert.equal(parsePostAgeDays('3 ngày', refDec18), 3)
  assert.equal(parsePostAgeDays('4 ngày', refDec18), 4)
  assert.equal(parsePostAgeDays('1 tuần', refDec18), 7)
  assert.equal(parsePostAgeDays('2 tháng trước', refDec18), 60)
  assert.equal(parsePostAgeDays('1 năm', refDec18), 365)

  // Vietnamese calendar formats ("10 thg 12", full aria-label with weekday & time)
  assert.equal(parsePostAgeDays('10 thg 12', refDec18), 8)
  assert.equal(parsePostAgeDays('10 Tháng 12 lúc 14:20', refDec18), 8)
  assert.equal(parsePostAgeDays('Thứ Năm, 10 tháng 12, 2026 lúc 14:00', refDec18), 8)
  assert.equal(parsePostAgeDays('16 thg 12', refDec18), 2)

  // English calendar & slash formats
  assert.equal(parsePostAgeDays('Dec 10', refDec18), 8)
  assert.equal(parsePostAgeDays('10 December at 09:15', refDec18), 8)
  assert.equal(parsePostAgeDays('10/12/2026', refDec18), 8)

  // Year rollover: viewing a "28 thg 12" post on Jan 5, 2027 must be 8 days old, NOT 0 days!
  const refJan5 = new Date(2027, 0, 5, 10, 0, 0)
  assert.equal(parsePostAgeDays('28 thg 12', refJan5), 8)
})

test('evaluateGroupFeedAgeStep skips >3-day posts, preserves streak on unknown timestamps, and stops after 3 consecutive old posts', () => {
  // 1st old post (e.g. pinned) -> skip, streak=1, do not stop yet
  const s1 = evaluateGroupFeedAgeStep({
    ageDays: 10,
    maxAgeDays: 3,
    isPreviouslyScanned: false,
    consecutiveOldPosts: 0,
    consecutiveScannedPosts: 0,
  })
  assert.equal(s1.skipPost, true)
  assert.equal(s1.stopGroup, false)
  assert.equal(s1.nextConsecutiveOldPosts, 1)

  // Unknown timestamp (null) in the middle MUST NOT reset the consecutive old-post streak!
  const sNull = evaluateGroupFeedAgeStep({
    ageDays: null,
    maxAgeDays: 3,
    isPreviouslyScanned: false,
    consecutiveOldPosts: s1.nextConsecutiveOldPosts,
    consecutiveScannedPosts: 0,
  })
  assert.equal(sNull.skipPost, false)
  assert.equal(sNull.nextConsecutiveOldPosts, 1)

  // Confirmed fresh post (<=3 days) resets old-post streak back to 0
  const sFresh = evaluateGroupFeedAgeStep({
    ageDays: 2,
    maxAgeDays: 3,
    isPreviouslyScanned: false,
    consecutiveOldPosts: sNull.nextConsecutiveOldPosts,
    consecutiveScannedPosts: 0,
  })
  assert.equal(sFresh.skipPost, false)
  assert.equal(sFresh.nextConsecutiveOldPosts, 0)

  // 3 consecutive posts older than 3 days -> stop scrolling the group immediately
  let oldStreak = 0
  let stopped = false
  for (let i = 0; i < MAX_CONSECUTIVE_OLD_POSTS_STOP; i++) {
    const res = evaluateGroupFeedAgeStep({
      ageDays: 5 + i,
      maxAgeDays: 3,
      isPreviouslyScanned: false,
      consecutiveOldPosts: oldStreak,
      consecutiveScannedPosts: 0,
    })
    assert.equal(res.skipPost, true)
    oldStreak = res.nextConsecutiveOldPosts
    stopped = res.stopGroup
  }
  assert.equal(stopped, true)
})

test('parseCommentCountLabel & isViewCommentsButtonLabel identify comment triggers and ignore bare Comment / See more buttons', () => {
  assert.equal(parseCommentCountLabel('1 bình luận'), 1)
  assert.equal(parseCommentCountLabel('12 bình luận'), 12)
  assert.equal(parseCommentCountLabel('1,2K bình luận'), 1200)
  assert.equal(parseCommentCountLabel('1,5 nghìn bình luận'), 1500)
  assert.equal(parseCommentCountLabel('1.200 bình luận'), 1200)
  assert.equal(parseCommentCountLabel('Xem tất cả 18 bình luận'), 18)
  assert.equal(parseCommentCountLabel('Xem 4 bình luận trước'), 4)
  assert.equal(parseCommentCountLabel('15 comments'), 15)
  assert.equal(parseCommentCountLabel('2.4K comments'), 2400)
  assert.equal(parseCommentCountLabel('View all 9 comments'), 9)
  assert.equal(parseCommentCountLabel('View 3 more comments'), 3)
  assert.equal(parseCommentCountLabel('5 bình luận · 2 lượt chia sẻ'), 5)
  assert.equal(parseCommentCountLabel('Xem thêm 6 bình luận khác'), 6)

  // Bare composer buttons, share counts, replies, and "Xem thêm / See more" MUST return 0 / false
  for (const nonTrigger of [
    'Bình luận',
    'Comment',
    'Viết bình luận',
    'Leave a comment',
    'Xem thêm',
    'See more',
    '5 lượt chia sẻ',
    '5 shares',
    'Xem 2 phản hồi',
    'Phản hồi',
    'Thích',
  ]) {
    assert.equal(parseCommentCountLabel(nonTrigger), 0, `Expected 0 count for: ${nonTrigger}`)
    assert.equal(isViewCommentsButtonLabel(nonTrigger), false, `Must NOT treat as view-comments trigger: ${nonTrigger}`)
  }

  for (const trigger of [
    '5 bình luận',
    'Xem bình luận',
    'Xem thêm bình luận',
    'Xem thêm bình luận 2 / 15',
    'Xem thêm bình luận (12)',
    'Xem các bình luận trước',
    'Xem bình luận khác',
    'Xem thêm 5 bình luận khác',
    'Xem tất cả 12 bình luận',
    'Xem 3 bình luận trước',
    '5 bình luận · 2 lượt chia sẻ',
    '12 comments',
    'View comments',
    'View more comments',
    'View more comments 2 of 15',
    'View all 12 comments',
    'View previous comments',
  ]) {
    assert.equal(isViewCommentsButtonLabel(trigger), true, `Should detect view-comments trigger: ${trigger}`)
  }

  assert.equal(isInlineExpandCommentsLabel('Xem thêm bình luận'), true)
  assert.equal(isInlineExpandCommentsLabel('Xem thêm bình luận 2 / 15'), true)
  assert.equal(isInlineExpandCommentsLabel('Xem các bình luận trước'), true)
  assert.equal(isInlineExpandCommentsLabel('View all 12 comments'), true)
  assert.equal(isInlineExpandCommentsLabel('5 bình luận'), false)

  // Single-post gentle scroll delta: ~48%-64% of viewport, capped in [320, 580] so scanner never skips 2 posts at once
  assert.equal(computeGroupFeedScrollDelta(768, 0), 369)
  assert.equal(computeGroupFeedScrollDelta(768, 1), 492)
  assert.equal(computeGroupFeedScrollDelta(1080, 1), 580)
  assert.equal(computeGroupFeedScrollDelta(600, 0), 320)

  // Tier-3 Comet icon-only stats bar detection: picks "5 💬" on the right above action bar,
  // ignores left-side reactions ("12") and right-side share counts ("2 ↗")
  const iconOnlyPick = pickStatsBarCommentCandidateIndex({
    cardLeft: 300,
    cardWidth: 680,
    actionBarTop: 620,
    controls: [
      { text: '12', aria: '12 cảm xúc', left: 320, top: 584, bottom: 604, hasIcon: true }, // left reactions -> ignore
      { text: '5', aria: '', left: 820, top: 584, bottom: 604, hasIcon: true }, // right-side comment icon (leftmost on right)
      { text: '2', aria: '', left: 880, top: 584, bottom: 604, hasIcon: true }, // share icon (further right)
      { text: 'Bình luận', aria: '', left: 600, top: 620, bottom: 652, hasIcon: true }, // action bar -> below actionBarTop
    ],
  })
  assert.deepEqual(iconOnlyPick, { index: 1, count: 5 })

  // Ignores explicit share button when there are 0 comments and only shares
  const shareOnlyPick = pickStatsBarCommentCandidateIndex({
    cardLeft: 300,
    cardWidth: 680,
    actionBarTop: 620,
    controls: [
      { text: '12', aria: '', left: 320, top: 584, bottom: 604, hasIcon: true },
      { text: '3', aria: '3 lượt chia sẻ', left: 880, top: 584, bottom: 604, hasIcon: true },
    ],
  })
  assert.equal(shareOnlyPick, null)

  // Tier-4 Facebook 2026 compact left-aligned icon row: [👍 2] [💬 3] [↗️] (no text labels)
  const row2026WithComments = pickInlineActionRowCommentBadgeIndex([
    { text: '2', aria: '', left: 24, top: 610, height: 32, hasIcon: true },
    { text: '3', aria: '', left: 96, top: 610, height: 32, hasIcon: true },
    { text: '', aria: '', left: 168, top: 610, height: 32, hasIcon: true },
  ])
  assert.deepEqual(row2026WithComments, { index: 1, count: 3 })

  // Same 2026 layout with 0 comments ([👍 2] [💬] [↗️]) -> MUST return null (never click)
  const row2026ZeroComments = pickInlineActionRowCommentBadgeIndex([
    { text: '2', aria: '', left: 24, top: 610, height: 32, hasIcon: true },
    { text: '', aria: '', left: 96, top: 610, height: 32, hasIcon: true },
    { text: '', aria: '', left: 168, top: 610, height: 32, hasIcon: true },
  ])
  assert.equal(row2026ZeroComments, null)

  // Facebook 2026 4-icon / 5-icon row with right-side reaction badge & nested duplicate wrapper on Like/Comment
  // Mirrors live screenshot: [👍 2] [💬 2] [↗️] ... [👍]
  const row2026FourIconsWithNestedWrapper = pickInlineActionRowCommentBadgeIndex([
    { text: '', aria: 'Thích', left: 24, top: 610, height: 32, hasIcon: true },
    { text: '2', aria: 'Thích', left: 26, top: 610, height: 32, hasIcon: true }, // nested duplicate at same x
    { text: '', aria: 'Bình luận', left: 96, top: 610, height: 32, hasIcon: true },
    { text: '2', aria: 'Bình luận', left: 98, top: 610, height: 32, hasIcon: true }, // nested wrapper carrying count
    { text: '', aria: 'Chia sẻ', left: 168, top: 610, height: 32, hasIcon: true },
    { text: '', aria: 'Cảm xúc', left: 560, top: 610, height: 24, hasIcon: true }, // right-side blue thumb icon
    { text: '', aria: 'Gửi', left: 224, top: 610, height: 32, hasIcon: true },
  ])
  assert.deepEqual(row2026FourIconsWithNestedWrapper, { index: 3, count: 2 })

  // Label-before-count formats
  assert.equal(parseCommentCountLabel('Bình luận 2'), 2)
  assert.equal(parseCommentCountLabel('Comments (14)'), 14)
})

test('shouldInspectHrPostComments opens comments only on fresh HR posts that have comments and skips candidates/spam/old/zero-comment posts', () => {
  // 1. Fresh HR post with comments -> inspect comments (without expanding "Xem thêm")
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 1,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài viết dài bị cắt ngắn bởi nút "Xem thêm" (Bản tin tuyển dụng/bán hàng dài của HR)',
      content: 'TUYỂN GẤP CÔNG NHÂN QISDA ĐỒNG VĂN 4 THƯỞNG 16.55 TRIỆU... Xem thêm',
      industryMode: 'RECRUITMENT',
      commentCount: 8,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
    }),
    true,
  )

  // 2. Short HR post rejected as no-keyword match still recognized by KCN/recruitment signals when it has comments
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Không trùng bất kỳ từ khóa nào trong danh sách bạn đã cài đặt',
      content: 'Qisda ĐV4 thưởng 16tr55 nam nữ đi làm ngay',
      industryMode: 'RECRUITMENT',
      commentCount: 5,
      hasCommentTrigger: true,
      visibleCommentCount: 1,
    }),
    true,
  )

  // 3. HR post with 0 comments -> MUST NOT click anything
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Bài viết dài hơn 30 từ (85 từ - bản tin tuyển dụng/JD dài của HR)',
      content: 'TUYỂN GẤP NAM NỮ WNC ĐỒNG VĂN 3 LCB 5TR6 PC 1TR9...',
      industryMode: 'RECRUITMENT',
      commentCount: 0,
      hasCommentTrigger: false,
      visibleCommentCount: 0,
    }),
    false,
  )

  // 4. Stale HR post (> 3 days old) even with 40 comments -> skip completely
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 5,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Phát hiện bài đăng tuyển dụng của HR/Công ty (LCB/Tuyển gấp/Phụ cấp/Quyền lợi)',
      content: 'TUYỂN GẤP QISDA ĐV4',
      industryMode: 'RECRUITMENT',
      commentCount: 40,
      hasCommentTrigger: true,
      visibleCommentCount: 3,
    }),
    false,
  )

  // 5. Previously scanned HR post: allowed ONLY when < 24h (ageDays === 0), never when >= 24h
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: true,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Phát hiện bài đăng tuyển dụng của HR/Công ty',
      content: 'WNC Đồng Văn 3 tuyển nam nữ chính thức',
      industryMode: 'RECRUITMENT',
      commentCount: 6,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
    }),
    true,
  )
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: true,
      ageDays: 1,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Phát hiện bài đăng tuyển dụng của HR/Công ty',
      content: 'WNC Đồng Văn 3 tuyển nam nữ chính thức',
      industryMode: 'RECRUITMENT',
      commentCount: 6,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
    }),
    false,
  )

  // 6. Genuine candidate job-seeker post -> NEVER open comments (those comments are rival HRs)
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: true,
      content: 'Em nữ 2k3 tìm việc làm ngồi ĐV4 ạ',
      industryMode: 'RECRUITMENT',
      commentCount: 15,
      hasCommentTrigger: true,
      visibleCommentCount: 2,
    }),
    false,
  )

  // 7. Room rental / transport / seller / excluded-keyword / off-topic posts -> NEVER open comments
  for (const rejectCase of [
    { rejectReason: 'Phát hiện bài viết cho thuê phòng trọ/nhà trọ/ở ghép/bất động sản', content: 'Cho thuê phòng trọ ĐV4' },
    { rejectReason: 'Phát hiện bài viết dịch vụ xe ghép/taxi/nhà xe/vận chuyển hành khách', content: 'Xe ghép Hà Nam - Hà Nội' },
    { rejectReason: 'Trúng từ khóa loại trừ: "bán sim"', content: 'Bán sim tuyển cộng tác viên' },
    { rejectReason: 'Không trùng bất kỳ từ khóa nào trong danh sách bạn đã cài đặt', content: 'Hôm nay trời mưa to quá các bác ạ' },
    { rejectReason: 'Bài viết dài hơn 30 từ (85 từ - bản tin tuyển dụng/JD dài của HR)', content: 'Thanh lý chăn ga gối đệm giá rẻ freeship toàn quốc đặt hàng ngay hôm nay' },
  ]) {
    assert.equal(
      shouldInspectHrPostComments({
        scanCommentsEnabled: true,
        isPreviouslyScanned: false,
        ageDays: 0,
        maxAgeDays: 3,
        postMatchedAsCandidate: false,
        rejectReason: rejectCase.rejectReason,
        content: rejectCase.content,
        industryMode: 'RECRUITMENT',
        commentCount: 20,
        hasCommentTrigger: true,
        visibleCommentCount: 2,
      }),
      false,
      `Must skip comments for: ${rejectCase.rejectReason}`,
    )
  }

  // 8. Comment scanning disabled -> always false
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: false,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Phát hiện bài đăng tuyển dụng của HR/Công ty',
      content: 'TUYỂN GẤP QISDA',
      industryMode: 'RECRUITMENT',
      commentCount: 12,
      hasCommentTrigger: true,
      visibleCommentCount: 2,
    }),
    false,
  )

  // 9. Strict 2-day cap for opening comments: day 2 is allowed, day 3 is skipped even when maxAgeDays=3
  assert.equal(MAX_HR_COMMENT_INSPECT_AGE_DAYS, 2)
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 2,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Phát hiện bài đăng tuyển dụng của HR/Công ty',
      content: 'TUYỂN GẤP QISDA ĐV4',
      industryMode: 'RECRUITMENT',
      commentCount: 4,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
    }),
    true,
  )
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 3,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Phát hiện bài đăng tuyển dụng của HR/Công ty',
      content: 'TUYỂN GẤP QISDA ĐV4',
      industryMode: 'RECRUITMENT',
      commentCount: 10,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
    }),
    false,
  )

  // 10. Own recruitment posts: re-checked for comments up to 2 days, stopped at day 3
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: true,
      ageDays: 2,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      content: 'Tuyển gấp Qisda ĐV4 zl 0888928522',
      industryMode: 'RECRUITMENT',
      commentCount: 3,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
      isOwnPost: true,
    }),
    true,
  )
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: true,
      ageDays: 3,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      content: 'Tuyển gấp Qisda ĐV4 zl 0888928522',
      industryMode: 'RECRUITMENT',
      commentCount: 3,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
      isOwnPost: true,
    }),
    false,
  )
})

test('isSameLead keeps ALL distinct candidate comments under the same HR post while deduplicating repeat comments by the same person', () => {
  const sharedHrPostUrl = 'https://www.facebook.com/groups/vieclamdongvan/posts/998877665544'

  const cmtA = {
    id: 'fb_cmt_aaaa1111',
    groupName: 'Việc Làm Đồng Văn',
    authorName: '💬 Nguyễn Văn A',
    authorUrl: 'https://www.facebook.com/profile.php?id=100011111111111',
    content: '[Ứng viên bình luận xin việc]: "Cho em xin một slot đi làm thời vụ Đồng Văn ngay ạ"\n\n📌 Bài viết gốc của HR: ' + sharedHrPostUrl,
    postUrl: sharedHrPostUrl,
    matchedKeywords: ['Ứng viên bình luận xin việc'],
    timestamp: 1000,
    status: 'new',
  }
  const cmtB = {
    id: 'fb_cmt_bbbb2222',
    groupName: 'Việc Làm Đồng Văn',
    authorName: '💬 Trần Thị B',
    authorUrl: 'https://www.facebook.com/profile.php?id=100022222222222',
    // Same exact long comment text from a different person on the same HR post MUST NOT collide
    content: '[Ứng viên bình luận xin việc]: "Cho em xin một slot đi làm thời vụ Đồng Văn ngay ạ"\n\n📌 Bài viết gốc của HR: ' + sharedHrPostUrl,
    postUrl: sharedHrPostUrl,
    matchedKeywords: ['Ứng viên bình luận xin việc'],
    timestamp: 1001,
    status: 'new',
  }
  const cmtASameNameDiffUid = {
    ...cmtA,
    id: 'fb_cmt_cccc3333',
    authorUrl: 'https://www.facebook.com/profile.php?id=100033333333333',
  }
  const cmtARepeat = {
    ...cmtA,
    id: 'fb_cmt_dddd4444',
    content: '[Ứng viên bình luận xin việc]: "Ib em với chị ơi"\n\n📌 Bài viết gốc của HR: ' + sharedHrPostUrl,
  }
  const hrPostShell = {
    id: 'fb_998877665544',
    groupName: 'Việc Làm Đồng Văn',
    authorName: 'HR Đối Thủ',
    authorUrl: 'https://www.facebook.com/profile.php?id=100099999999999',
    content: 'TUYỂN GẤP QISDA ĐV4 THƯỞNG 16.55TR',
    postUrl: sharedHrPostUrl,
    matchedKeywords: [],
    timestamp: 1002,
    status: 'new',
  }

  assert.equal(isSameLead(cmtA, cmtB), false, 'Different candidates commenting on the same HR post must BOTH be saved')
  assert.equal(isSameLead(cmtA, cmtASameNameDiffUid), false, 'Same name with different FB UID must BOTH be saved')
  assert.equal(isSameLead(cmtA, cmtARepeat), true, 'Same person commenting twice on the same HR post must deduplicate')
  assert.equal(isSameLead(cmtA, hrPostShell), false, 'A candidate comment must not mark the HR post shell as same-author duplicate')
  assert.equal(isSameLead(hrPostShell, { ...hrPostShell, id: 'fb_other_hash' }), true, 'Two identical root posts in the same group still deduplicate')
})

test('own account identities, own recruitment post detection, and context-enriched comment lead content work cleanly', () => {
  const own = buildOwnAccountIdentities([
    { displayName: 'Maii Thanhh', username: 'maii@example.com' },
    { displayName: 'Quỳnh Mai', username: '1000888777666' },
  ])

  assert.equal(isOwnAccountAuthor('Maii Thanhh', undefined, own), true)
  assert.equal(isOwnAccountAuthor('💬 Quỳnh Mai', undefined, own), true)
  assert.equal(isOwnAccountAuthor('Nick Khác', 'https://www.facebook.com/profile.php?id=1000888777666', own), true)
  assert.equal(isOwnAccountAuthor('Nguyễn Văn Hùng', 'https://www.facebook.com/profile.php?id=1000123456789', own), false)

  // Detects both personal own account posts AND Pro5 Page posts carrying our contact phone
  assert.equal(
    isOwnRecruitmentPost({
      authorName: 'Tuyển Dụng KCN Hà Nam Pro5',
      content: 'Qisda ĐV4 thưởng 16,55tr liên hệ zl 0888.928.522',
      ownIdentities: own,
      ownPhones: ['0888928522'],
    }),
    true,
  )
  assert.equal(
    isOwnRecruitmentPost({
      authorName: 'HR Đối Thủ',
      content: 'Tuyển gấp Đồng Văn 3 lh 0912345678',
      ownIdentities: own,
      ownPhones: ['0888928522'],
    }),
    false,
  )

  const ownCommentContent = buildCommentLeadContent({
    commentText: 'Cho em xin 1 slot ạ',
    postUrl: 'https://www.facebook.com/groups/dv/posts/123',
    postContent: 'TUYỂN GẤP QISDA ĐV4 THƯỞNG 16.55 TRIỆU Xem thêm',
    isOwnPost: true,
  })
  assert.match(ownCommentContent, /^\[Ứng viên bình luận bài nhà mình\]: "Cho em xin 1 slot ạ"/)
  assert.match(ownCommentContent, /📋 Ngữ cảnh bài gốc: "TUYỂN GẤP QISDA ĐV4 THƯỞNG 16\.55 TRIỆU"/)
})

test('short HR posts with phone/zalo/dotted phone stay eligible for comment inspection while true shop spam stays blocked', () => {
  const scannerCfg = {
    keywords: ['tìm việc', 'xin việc', 'cần việc'],
    intentKeywords: [],
    excludeKeywords: [],
    autoFilterSpam: true,
    maxPostLength: 30,
    industryMode: 'RECRUITMENT',
  }

  // Exact live screenshot #2 HR post ("Linh Hoàng · 42 phút")
  const linhHoangPost = 'cty mys tối nay cân 10 thời vụ in màu( k cần phỏng vấn ) nhắn e hỗ trợ ạ 0828931362'
  const linhEval = evaluatePostMatch(linhHoangPost, scannerCfg, 'Linh Hoàng', 'Việc Làm Đồng Văn')
  assert.equal(linhEval.matched, false)
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: linhEval.matched,
      rejectReason: linhEval.rejectReason,
      content: linhHoangPost,
      industryMode: 'RECRUITMENT',
      commentCount: 2,
      hasCommentTrigger: true,
      visibleCommentCount: 1,
    }),
    true,
  )

  // Short HR post with "lh 09..." and dotted phone "0828.931.362" MUST NOT be misclassified as shop spam
  for (const hrText of [
    'cty mys tối nay cần 10 thời vụ in màu ko cần pv lh 0828931362',
    'Qisda ĐV4 thời vụ làm ngay đi làm luôn 0828.931.362',
    'WNC Đồng Văn 3 nhận nam nữ chính thức zalo 0987.654.321',
  ]) {
    const res = evaluatePostMatch(hrText, scannerCfg, 'Ngọc Anh', 'Việc Làm Đồng Văn')
    assert.equal(res.matched, false)
    assert.equal(
      shouldInspectHrPostComments({
        scanCommentsEnabled: true,
        isPreviouslyScanned: false,
        ageDays: 0,
        maxAgeDays: 3,
        postMatchedAsCandidate: res.matched,
        rejectReason: res.rejectReason,
        content: hrText,
        industryMode: 'RECRUITMENT',
        commentCount: 3,
        hasCommentTrigger: true,
        visibleCommentCount: 0,
      }),
      true,
      `HR post with phone must remain comment-inspectable: ${hrText}`,
    )
  }

  // Real commercial shop post with hotline/freeship MUST STILL stay blocked from comment inspection
  const shopPost = 'Thanh lý chăn ga gối đệm giá rẻ freeship toàn quốc hotline 0987654321'
  const shopEval = evaluatePostMatch(shopPost, scannerCfg, 'Shop Chăn Ga', 'Việc Làm Đồng Văn')
  assert.equal(shopEval.matched, false)
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: shopEval.matched,
      rejectReason: shopEval.rejectReason,
      content: shopPost,
      industryMode: 'RECRUITMENT',
      commentCount: 9,
      hasCommentTrigger: true,
      visibleCommentCount: 2,
    }),
    false,
  )
})

test('evaluateCandidateComment matches short KCN shift-availability teencode questions like "lm 2 đêm dc k c"', () => {
  for (const workerComment of [
    'lm 2 đêm dc k c',
    'làm 1 tuần đc ko ạ',
    'tối nay đi làm luôn dc k b',
    'mai đi lm đc ko ạ',
    'cho e đi làm với ạ',
    'pv mấy giờ vậy chị',
    'nam 35 tuổi làm đc k',
  ]) {
    const res = evaluateCandidateComment(workerComment, 'Yen Do', [], 'RECRUITMENT')
    assert.equal(res.matched, true, `Should match genuine KCN worker comment: ${workerComment}`)
  }

  // Rival recruiter comments remain strictly rejected
  assert.equal(evaluateCandidateComment('Ib mình nhé 0867623893', 'Ngọc Lan', [], 'RECRUITMENT').matched, false)
  assert.equal(evaluateCandidateComment('Còn phòng khép kín ko ạ', 'Minh Anh', [], 'RECRUITMENT').matched, false)
})

test('extractPostUrlFromCandidatePayload and set=pcb links recover exact post URLs without mistaking group/comment IDs', () => {
  // Multi-photo group post URL (set=pcb.<postId>)
  const pcbUrl = 'https://www.facebook.com/photo/?fbid=111222333&set=pcb.987654321012345'
  assert.equal(extractFacebookPostId(pcbUrl), '987654321012345')
  assert.equal(isExactPostUrl(pcbUrl), true)

  // React Fiber props with wwwURL
  assert.equal(
    extractPostUrlFromCandidatePayload(
      {
        story: {
          __typename: 'Story',
          wwwURL: 'https://www.facebook.com/groups/vieclamdongvan/posts/2567890123456789/?__cft__[0]=abc',
        },
      },
      'vieclamdongvan',
    ),
    'https://www.facebook.com/groups/vieclamdongvan/posts/2567890123456789',
  )

  // React Fiber props with post_id only (no wwwURL)
  assert.equal(
    extractPostUrlFromCandidatePayload(
      {
        feedUnit: {
          story: {
            post_id: '2567890123456789',
            group_id: '1000999888777666',
          },
        },
      },
      '1000999888777666',
    ),
    'https://www.facebook.com/groups/1000999888777666/posts/2567890123456789',
  )

  // MUST ignore comment objects and generic id/group_id/actor_id fields
  assert.equal(
    extractPostUrlFromCandidatePayload(
      {
        __typename: 'Comment',
        post_id: '9999999999999999',
        wwwURL: 'https://www.facebook.com/groups/dv/posts/9999999999999999',
      },
      'dv',
    ),
    null,
  )
  assert.equal(
    extractPostUrlFromCandidatePayload(
      {
        id: '1000123456789012',
        group_id: '1000999888777666',
        actor_id: '1000555444333222',
        post_id: '1000999888777666', // equals currentGroupSlug -> must reject!
      },
      '1000999888777666',
    ),
    null,
  )
})

test('shouldInspectHrPostComments still opens comments for HR posts rejected by HR excludeKeywords', () => {
  for (const kw of ['tuyển dụng', 'tuyển gấp', 'thu nhập', 'mức lương', 'yêu cầu hồ sơ', 'lcb', 'phụ cấp', 'quyền lợi']) {
    assert.equal(
      shouldInspectHrPostComments({
        scanCommentsEnabled: true,
        isPreviouslyScanned: false,
        ageDays: 0,
        maxAgeDays: 3,
        postMatchedAsCandidate: false,
        rejectReason: `Trúng từ khóa loại trừ: "${kw}"`,
        content: 'Công ty KCN Đồng Văn cần công nhân nam nữ đi làm ngay',
        industryMode: 'RECRUITMENT',
        commentCount: 5,
        hasCommentTrigger: true,
        visibleCommentCount: 0,
      }),
      true,
      `Should still open comments when rejected by HR keyword: ${kw}`,
    )
  }

  // Must still block room rental, transport, shop posts even if rejected by an HR keyword
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Trúng từ khóa loại trừ: "tuyển dụng"',
      content: 'Cho thuê phòng trọ khép kín gần KCN, điện 4k nước 25k',
      industryMode: 'RECRUITMENT',
      commentCount: 5,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
    }),
    false,
  )

  // Non-HR exclude keyword stays blocked
  assert.equal(
    shouldInspectHrPostComments({
      scanCommentsEnabled: true,
      isPreviouslyScanned: false,
      ageDays: 0,
      maxAgeDays: 3,
      postMatchedAsCandidate: false,
      rejectReason: 'Trúng từ khóa loại trừ: "xả kho"',
      content: 'Xả kho quần áo tuyển cộng tác viên bán hàng',
      industryMode: 'RECRUITMENT',
      commentCount: 5,
      hasCommentTrigger: true,
      visibleCommentCount: 0,
    }),
    false,
  )
})

test('evaluateCandidateComment uses teencode and short-word boundary matching for customKeywords', () => {
  assert.equal(evaluateCandidateComment('e dang tim vc ca toi a', 'Minh Anh', ['tìm việc'], 'RECRUITMENT').matched, true)
  assert.equal(evaluateCandidateComment('bai nay vibe tot qua', 'Minh Anh', ['ib'], 'RECRUITMENT').matched, false)
  assert.equal(evaluateCandidateComment('giá 10.000đ', 'Minh Anh', ['.'], 'RECRUITMENT').matched, false)
  assert.equal(evaluateCandidateComment('.', 'Minh Anh', ['.'], 'RECRUITMENT').matched, true)
})

test('parseGroupMemberCount parses Vietnamese/English member counts accurately for 10k filter', () => {
  assert.equal(MIN_GROUP_MEMBERS, 10000)
  assert.equal(parseGroupMemberCount('4,2K thành viên'), 4200)
  assert.equal(parseGroupMemberCount('4.500 thành viên'), 4500)
  assert.equal(parseGroupMemberCount('9.9K members'), 9900)
  assert.equal(parseGroupMemberCount('10K thành viên'), 10000)
  assert.equal(parseGroupMemberCount('12.5K members'), 12500)
  assert.equal(parseGroupMemberCount('1,2 triệu thành viên'), 1200000)
  assert.equal(parseGroupMemberCount('Nhóm Công khai'), null)
})
