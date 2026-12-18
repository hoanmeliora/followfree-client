import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  buildReplyMessageSignature,
  pickReplyAccountsForCycle,
  shouldContinueLiveMessengerHold,
  computeAdaptiveReplyDelayMs,
  HOT_ACCOUNT_WINDOW_MS,
} = require('../dist-electron/services/ai-messenger.service.js')
const {
  cleanLeadAuthorName,
  resolvePersonalProfileUrl,
  isCommentLeadFromOtherPost,
  isOwnManagedAccountLead,
  computeLeadOutreachPriority,
  rankLeadsForOutreach,
  isMessengerComposerLabel,
  isRecruiterOutreachLead,
  isAnonymousLead,
  isPostCommentComposerLabel,
  formatOutreachCommentText,
  sanitizePublicCommentText,
  extractGroupRootUrlFromPostUrl,
  canAccountJoinGroupNow,
  getDailyGroupJoinCapForAccount,
  computeAnonymousLeadDeferPlan,
  MIN_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY,
  MAX_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY,
  MIN_MAIN_ACCOUNT_GROUP_JOIN_INTERVAL_MS,
  MAX_ANONYMOUS_LEAD_DEFER_ATTEMPTS,
  PENDING_GROUP_APPROVAL_RETRY_MS,
  RATE_LIMITED_GROUP_JOIN_RETRY_MS,
} = require('../dist-electron/services/messenger/outreach.runner.js')
const {
  DEFAULT_OUTREACH_COMMENT_TEMPLATES,
  normalizeFacebookPostDedupKey,
} = require('../dist-electron/services/store.service.js')
const {
  parseSidebarTimestampDays,
  parseSidebarThreadPreview,
  selectHumanPriorityThreads,
  looksLikeRecruitmentText,
  shouldFollowUpSeenThread,
  evaluateInterviewFollowUpAction,
} = require('../dist-electron/services/messenger/messenger-dom.helpers.js')
const { normalizeThreadKey } = require('../dist-electron/services/messenger/human-browser.utils.js')
const { formatInterviewScheduleReport } = require('../dist-electron/services/telegram-bridge.service.js')
const { AiService } = require('../dist-electron/services/ai.service.js')

test('buildReplyMessageSignature distinguishes repeated short replies after different AI questions', () => {
  const threadKey = 'https://www.facebook.com/messages/t/123456'

  const firstYes = buildReplyMessageSignature(threadKey, [
    { sender: 'me', text: 'Em chào chị ạ, chị đang tìm việc làm đúng không ạ?' },
    { sender: 'them', text: 'Vâng ạ' },
  ])
  const sameFirstYesAgain = buildReplyMessageSignature(threadKey, [
    { sender: 'me', text: 'Em chào chị ạ, chị đang tìm việc làm đúng không ạ?' },
    { sender: 'them', text: '  Vâng   ạ ' },
  ])
  assert.equal(firstYes, sameFirstYesAgain)

  // Later in the same conversation, AI asks about interview schedule and candidate replies "Vâng ạ" again
  const secondYesAfterInterviewPrompt = buildReplyMessageSignature(threadKey, [
    { sender: 'me', text: 'Em chào chị ạ, chị đang tìm việc làm đúng không ạ?' },
    { sender: 'them', text: 'Vâng ạ' },
    { sender: 'me', text: 'Mai 8h30 chị qua phỏng vấn Qisda Đồng Văn 3 được không ạ?' },
    { sender: 'them', text: 'Vâng ạ' },
  ])
  assert.notEqual(secondYesAfterInterviewPrompt, firstYes)

  // Candidate sends a follow-up message right after "Vâng ạ"
  const followUpAdded = buildReplyMessageSignature(threadKey, [
    { sender: 'me', text: 'Mai 8h30 chị qua phỏng vấn Qisda Đồng Văn 3 được không ạ?' },
    { sender: 'them', text: 'Vâng ạ' },
    { sender: 'them', text: 'Em đi 2 người có được ở chung KTX không chị' },
  ])
  assert.notEqual(followUpAdded, secondYesAfterInterviewPrompt)
})

test('pickReplyAccountsForCycle checks all idle main accounts in auto mode and rotates start index', () => {
  const accounts = [
    { id: 'main_1', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_2', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_3', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_watch', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_busy', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_cp', platform: 'FACEBOOK', status: 'CHECKPOINT' },
  ]

  const first = pickReplyAccountsForCycle({
    accounts,
    replyAccountId: 'auto',
    rotationIndex: 0,
    isBusy: (id) => id === 'main_busy',
    isWatching: (id) => id === 'main_watch',
  })
  assert.deepEqual(
    first.targets.map((a) => a.id),
    ['main_1', 'main_2', 'main_3'],
  )
  assert.equal(first.nextRotationIndex, 1)

  const second = pickReplyAccountsForCycle({
    accounts,
    replyAccountId: 'auto',
    rotationIndex: first.nextRotationIndex,
    isBusy: (id) => id === 'main_busy',
    isWatching: (id) => id === 'main_watch',
  })
  assert.deepEqual(
    second.targets.map((a) => a.id),
    ['main_2', 'main_3', 'main_1'],
  )

  const pinned = pickReplyAccountsForCycle({
    accounts,
    replyAccountId: 'main_2',
    rotationIndex: 0,
    isBusy: () => false,
    isWatching: () => false,
  })
  assert.deepEqual(
    pinned.targets.map((a) => a.id),
    ['main_2'],
  )
})

test('outreach helpers clean author names, resolve personal profiles, and block competitor page comments', () => {
  assert.equal(cleanLeadAuthorName('📌 Nguyễn Lan Anh (3 cmt xin việc)'), 'Nguyễn Lan Anh')
  assert.equal(cleanLeadAuthorName('💬 Trần Văn Nam'), 'Trần Văn Nam')
  assert.equal(cleanLeadAuthorName('Lê Thị Hoa'), 'Lê Thị Hoa')

  assert.equal(
    resolvePersonalProfileUrl('https://www.facebook.com/groups/987654321/user/1000888999/'),
    'https://www.facebook.com/profile.php?id=1000888999',
  )
  assert.equal(
    resolvePersonalProfileUrl('https://m.facebook.com/groups/hanam/user/lan.anh.99/'),
    'https://www.facebook.com/lan.anh.99',
  )
  assert.equal(
    resolvePersonalProfileUrl('https://www.facebook.com/profile.php?id=100012345'),
    'https://www.facebook.com/profile.php?id=100012345',
  )

  assert.equal(isCommentLeadFromOtherPost('fb_cmt_abc123'), true)
  assert.equal(isCommentLeadFromOtherPost('fb_page_cmt_def456'), true)
  assert.equal(isCommentLeadFromOtherPost('fb_1234567890'), false)

  // Messenger composer recognition (supports Vietnamese popup label "Tin nhắn" / "Aa" on locked profiles)
  assert.equal(isMessengerComposerLabel('Tin nhắn', ''), true)
  assert.equal(isMessengerComposerLabel('Nhắn tin', ''), true)
  assert.equal(isMessengerComposerLabel('Message', ''), true)
  assert.equal(isMessengerComposerLabel('', 'Aa'), true)
  assert.equal(isMessengerComposerLabel('Nhập tin nhắn cho Lan Anh', ''), true)
  assert.equal(isMessengerComposerLabel('Viết bình luận công khai...', ''), false)
  assert.equal(isMessengerComposerLabel('Write a comment...', ''), false)
  assert.equal(isMessengerComposerLabel('Bạn đang nghĩ gì thế?', ''), false)
  assert.equal(isMessengerComposerLabel('Tìm kiếm trên Facebook', ''), false)

  // Deterministic HR/broker outreach pre-filter blocks even previously queued comment leads
  assert.equal(
    isRecruiterOutreachLead('[Ứng viên bình luận xin việc]: "Ib mình nhé 0867623893"\n\n📌 Bài viết gốc: https://fb.com/1', 'Mai Anh'),
    true,
  )
  assert.equal(isRecruiterOutreachLead('Ib em nhé 0987654321', 'Hương'), true)
  assert.equal(isRecruiterOutreachLead('Check ib bạn ơi', 'Lan'), true)
  assert.equal(isRecruiterOutreachLead('Xin 1 slot ạ', 'Tuyển Dụng KCN Đồng Văn'), true)
  assert.equal(
    isRecruiterOutreachLead('[Ứng viên bình luận xin việc]: "Cho em xin 1 slot với ạ"\n\n📌 Bài viết gốc: https://fb.com/1', 'Nguyễn Hùng'),
    false,
  )
  assert.equal(isRecruiterOutreachLead('Em nam 24t cần tìm việc làm KCN Đồng Văn 0987654321', 'Lê Nam'), false)
})

test('parseSidebarTimestampDays and parseSidebarThreadPreview extract message age accurately', () => {
  const refFriDec18 = new Date(2026, 11, 18, 9, 0, 0) // Friday, 18 Dec 2026
  assert.equal(parseSidebarTimestampDays('Vừa xong', refFriDec18), 0)
  assert.equal(parseSidebarTimestampDays('15 phút', refFriDec18), 0)
  assert.equal(parseSidebarTimestampDays('3 giờ', refFriDec18), 0)
  assert.equal(parseSidebarTimestampDays('14:25', refFriDec18), 0)
  assert.equal(parseSidebarTimestampDays('Hôm qua', refFriDec18), 1)
  assert.equal(parseSidebarTimestampDays('2 ngày', refFriDec18), 2)
  assert.equal(parseSidebarTimestampDays('1 tuần', refFriDec18), 7)
  assert.equal(parseSidebarTimestampDays('T4', refFriDec18), 2)
  assert.equal(parseSidebarTimestampDays('15 thg 11', refFriDec18), 33)

  const parsed = parseSidebarThreadPreview(['Nguyễn Hoa', 'Chị ơi còn tuyển không ạ · 2 giờ'])
  assert.equal(parsed.label, 'Nguyễn Hoa')
  assert.equal(parsed.preview, 'Chị ơi còn tuyển không ạ')
  assert.equal(parsed.isOutgoing, false)
  assert.equal(parsed.timeText, '2 giờ')
  assert.equal(parsed.ageDays, 0)
})

test('selectHumanPriorityThreads prioritizes unread -> recent unanswered (<=3d) -> message requests and skips old/paused', () => {
  assert.equal(
    normalizeThreadKey('https://www.facebook.com/messages/requests/t/999001/'),
    'https://www.facebook.com/messages/t/999001',
  )

  const chosen = selectHumanPriorityThreads({
    unreadThreads: [
      { href: 'https://www.facebook.com/messages/t/100', label: 'Unread A', preview: 'Chị ơi' },
    ],
    recentInboxThreads: [
      // Duplicate of unread -> ignored
      { href: 'https://www.facebook.com/messages/t/100', label: 'Unread A', preview: 'Chị ơi', ageDays: 0 },
      // Paused thread (owner_takeover/hard_question) -> ignored
      { href: 'https://www.facebook.com/messages/t/200', label: 'Paused B', preview: 'Dạ vâng', ageDays: 0 },
      // Too old (>3 days) -> ignored
      { href: 'https://www.facebook.com/messages/t/300', label: 'Old C', preview: 'Hỏi việc', ageDays: 7 },
      // Eligible recent unanswered (2 days ago vs today -> today comes first)
      { href: 'https://www.facebook.com/messages/t/400', label: 'Recent 2d', preview: 'Lương sao chị', ageDays: 2 },
      { href: 'https://www.facebook.com/messages/t/401', label: 'Recent 0d', preview: 'Còn tuyển k ạ', ageDays: 0 },
    ],
    requestThreads: [
      { href: 'https://www.facebook.com/messages/requests/t/500', label: 'Req Fresh', preview: 'Xin việc', ageDays: 1 },
      { href: 'https://www.facebook.com/messages/requests/t/501', label: 'Req Old', preview: 'Xin việc', ageDays: 10 },
    ],
    normalizeKey: normalizeThreadKey,
    isPaused: (key) => key.endsWith('/200'),
    maxTotal: 5,
    maxRecentInbox: 3,
    maxRequests: 2,
    maxRecentAgeDays: 3,
  })

  assert.deepEqual(
    chosen.map((t) => ({ label: t.label, source: t.source })),
    [
      { label: 'Unread A', source: 'unread' },
      { label: 'Recent 0d', source: 'recent_inbox' },
      { label: 'Recent 2d', source: 'recent_inbox' },
      { label: 'Req Fresh', source: 'message_request' },
    ],
  )
})

test('shouldFollowUpSeenThread enforces Seen-only, 1-3 day window, recruitment-only, and no-repeat-while-silent guards', () => {
  const now = Date.UTC(2026, 11, 18, 5, 0, 0)

  // Recruitment context detector allows owner-initiated candidate chats and rejects personal chats
  assert.equal(looksLikeRecruitmentText('Em gửi anh thông tin bên Qisda Đồng Văn có KTX nhé'), true)
  assert.equal(looksLikeRecruitmentText('Chị còn tìm việc làm hành chính không ạ'), true)
  assert.equal(looksLikeRecruitmentText('Tối nay qua nhà ăn cơm nhé'), false)

  // Valid first follow-up: recruitment thread (sent by AI or owner), candidate saw it 1-3 days ago, not hard-paused
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 1,
      themMessageCount: 2,
      record: null,
      now,
    }),
    true,
  )

  // Candidate has NOT seen message yet -> never double-message
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: false,
      ageDays: 2,
      themMessageCount: 0,
      record: null,
      now,
    }),
    false,
  )

  // Too soon (today = 0) or too old (>3 days) -> blocked
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 0,
      themMessageCount: 1,
      record: null,
      now,
    }),
    false,
  )
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 4,
      themMessageCount: 1,
      record: null,
      now,
    }),
    false,
  )

  // Personal chat (no recruitment context) or hard-paused thread -> blocked
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: false,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 1,
      themMessageCount: 3,
      record: null,
      now,
    }),
    false,
  )
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: true,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 1,
      themMessageCount: 3,
      record: null,
      now,
    }),
    false,
  )

  // Already nudged once and candidate stayed silent -> never nudge twice in a row
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 2,
      themMessageCount: 2,
      record: { count: 1, lastFollowUpAt: now - 30 * 60 * 60 * 1000, lastThemMessageCount: 2 },
      now,
    }),
    false,
  )

  // Candidate replied after 1st follow-up and later went silent again (>22h) -> allows 2nd follow-up, then caps at 2
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 1,
      themMessageCount: 4,
      record: { count: 1, lastFollowUpAt: now - 30 * 60 * 60 * 1000, lastThemMessageCount: 2 },
      now,
    }),
    true,
  )
  assert.equal(
    shouldFollowUpSeenThread({
      isPaused: false,
      isRecruitmentConversation: true,
      lastSender: 'me',
      lastOutgoingSeen: true,
      ageDays: 1,
      themMessageCount: 6,
      record: { count: 2, lastFollowUpAt: now - 48 * 60 * 60 * 1000, lastThemMessageCount: 4 },
      now,
    }),
    false,
  )
})

test('evaluateInterviewFollowUpAction schedules anti-no-show reminder before interview and check-in 1-2 days after', () => {
  const baseSchedule = {
    threadKey: 'https://www.facebook.com/messages/t/777',
    threadUrl: 'https://www.facebook.com/messages/t/777',
    accountId: 'acc_main',
    candidateName: 'Nguyễn Văn A',
    company: 'Qisda Đồng Văn 3 - 8h30',
    interviewDateKey: '2026-12-19',
    createdAt: Date.UTC(2026, 11, 18, 2, 0, 0),
    updatedAt: Date.UTC(2026, 11, 18, 2, 0, 0),
  }

  // Afternoon before interview (14:00 VN on Dec 18) -> too early to remind
  assert.equal(
    evaluateInterviewFollowUpAction({
      schedule: baseSchedule,
      isHardPaused: false,
      now: Date.UTC(2026, 11, 18, 7, 0, 0), // 14:00 VN
    }),
    null,
  )

  // Evening before interview (19:30 VN on Dec 18) -> triggers pre_interview reminder
  assert.equal(
    evaluateInterviewFollowUpAction({
      schedule: baseSchedule,
      isHardPaused: false,
      now: Date.UTC(2026, 11, 18, 12, 30, 0), // 19:30 VN
    }),
    'pre_interview',
  )

  // Morning of interview (07:30 VN on Dec 19) -> triggers pre_interview if evening reminder wasn't sent
  assert.equal(
    evaluateInterviewFollowUpAction({
      schedule: baseSchedule,
      isHardPaused: false,
      now: Date.UTC(2026, 11, 19, 0, 30, 0), // 07:30 VN
    }),
    'pre_interview',
  )

  // Once preReminderSentAt is recorded -> never sends pre_interview again
  assert.equal(
    evaluateInterviewFollowUpAction({
      schedule: { ...baseSchedule, preReminderSentAt: Date.UTC(2026, 11, 18, 12, 30, 0) },
      isHardPaused: false,
      now: Date.UTC(2026, 11, 19, 0, 30, 0), // 07:30 VN
    }),
    null,
  )

  // Next day after interview (10:00 VN on Dec 20) -> triggers post_interview check-in (rescue/referral)
  assert.equal(
    evaluateInterviewFollowUpAction({
      schedule: { ...baseSchedule, preReminderSentAt: Date.UTC(2026, 11, 18, 12, 30, 0) },
      isHardPaused: false,
      now: Date.UTC(2026, 11, 20, 3, 0, 0), // 10:00 VN
    }),
    'post_interview',
  )

  // Already checked post-interview OR hard-paused -> returns null
  assert.equal(
    evaluateInterviewFollowUpAction({
      schedule: {
        ...baseSchedule,
        preReminderSentAt: Date.UTC(2026, 11, 18, 12, 30, 0),
        postCheckSentAt: Date.UTC(2026, 11, 20, 3, 0, 0),
      },
      isHardPaused: false,
      now: Date.UTC(2026, 11, 21, 3, 0, 0),
    }),
    null,
  )
  assert.equal(
    evaluateInterviewFollowUpAction({
      schedule: baseSchedule,
      isHardPaused: true,
      now: Date.UTC(2026, 11, 18, 12, 30, 0),
    }),
    null,
  )
})

test('formatInterviewScheduleReport groups Today/Tomorrow/Later, skips past schedules, and supports onlyTomorrow DM recap', () => {
  const schedules = [
    {
      threadKey: 'https://www.facebook.com/messages/t/past',
      candidateName: 'Ứng viên Cũ',
      company: 'Qisda',
      interviewDateKey: '2026-12-17',
      accountId: 'acc_1',
    },
    {
      threadKey: 'https://www.facebook.com/messages/t/today',
      candidateName: 'Nguyễn Minh',
      company: 'Qisda Đồng Văn 3 - 8h30',
      interviewDateKey: '2026-12-18',
      accountId: 'acc_1',
      preReminderSentAt: Date.UTC(2026, 11, 17, 12, 0, 0),
    },
    {
      threadKey: 'https://www.facebook.com/messages/t/tomorrow',
      candidateName: 'Trần Lan',
      company: 'WNC Đồng Văn - 13h30',
      interviewDateKey: '2026-12-19',
      accountId: 'acc_2',
    },
    {
      threadKey: 'https://www.facebook.com/messages/t/later',
      candidateName: 'Lê Hùng',
      company: 'Sumi Hà Nam',
      interviewDateKey: '2026-12-22',
      accountId: 'acc_1',
    },
  ]

  const fullReport = formatInterviewScheduleReport({
    schedules,
    todayKey: '2026-12-18',
    tomorrowKey: '2026-12-19',
    getPhone: (name) => (name === 'Trần Lan' ? '0987654321' : undefined),
    getAccountName: (id) => (id === 'acc_1' ? 'Maii Thanhh' : 'Ngọc Ánh'),
    getTopicLink: (key) => (key.endsWith('/tomorrow') ? 'https://t.me/c/123456/88' : undefined),
  })

  assert.doesNotMatch(fullReport, /Ứng viên Cũ/)
  assert.match(fullReport, /LỊCH HẸN PHỎNG VẤN \(3 ứng viên\)/)
  assert.match(fullReport, /HÔM NAY \(18\/12\/2026 — 1 người\)/)
  assert.match(fullReport, /Nguyễn Minh.*Qisda Đồng Văn 3 - 8h30.*Maii Thanhh.*✅ đã nhắc/)
  assert.match(fullReport, /NGÀY MAI \(19\/12\/2026 — 1 người\)/)
  assert.match(fullReport, /Trần Lan.*0987654321.*WNC Đồng Văn - 13h30.*Ngọc Ánh/)
  assert.match(fullReport, /https:\/\/t\.me\/c\/123456\/88/)
  assert.match(fullReport, /SẮP TỚI \(1 người\)/)
  assert.match(fullReport, /\[22\/12\/2026\].*Lê Hùng/)

  const tomorrowOnly = formatInterviewScheduleReport({
    schedules,
    todayKey: '2026-12-18',
    tomorrowKey: '2026-12-19',
    onlyTomorrow: true,
  })
  assert.match(tomorrowOnly, /DANH SÁCH HẸN PHỎNG VẤN NGÀY MAI \(19\/12\/2026 — 1 người\)/)
  assert.match(tomorrowOnly, /Trần Lan/)
  assert.doesNotMatch(tomorrowOnly, /Nguyễn Minh/)
  assert.doesNotMatch(tomorrowOnly, /Lê Hùng/)

  const emptyTomorrow = formatInterviewScheduleReport({
    schedules: [schedules[1]],
    todayKey: '2026-12-18',
    tomorrowKey: '2026-12-19',
    onlyTomorrow: true,
  })
  assert.match(emptyTomorrow, /chưa có ứng viên nào chốt lịch/)
})

test('generateMessengerReply triggers silentOwnerEscalation without replying when candidate sends unreadable media', async () => {
  const ai = new AiService()
  const config = {
    provider: 'gemini',
    apiKey: '',
    modelName: 'gemini-2.5-flash',
    jobList: ['Công ty Qisda KCN Đồng Văn 3, Hà Nam tuyển công nhân chính thức'],
    autoReplyMessages: true,
    autoOutreachLeads: false,
  }

  const res = await ai.generateMessengerReply(
    'Phạm Minh Anh',
    [
      { sender: 'me', text: 'Em chào chị ạ, chị cần tìm việc KCN Đồng Văn đúng không ạ?' },
      { sender: 'them', text: 'SĐT em 0987654321 chị xem giúp em ảnh này nhé' },
      { sender: 'them', text: '[Hình ảnh / Tệp đính kèm]' },
    ],
    config,
    [],
    [],
    [],
  )

  assert.equal(res.success, true)
  assert.equal(res.canAnswer, false)
  assert.equal(res.reply, undefined)
  assert.equal(res.silentOwnerEscalation, true)
  assert.equal(res.detectedPhone, '0987654321')
  assert.match(res.reason || '', /không xem được/i)
})

test('pickReplyAccountsForCycle prioritizes recently active hot accounts before fair cold rotation', () => {
  const accounts = [
    { id: 'main_1', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_2', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_3', platform: 'FACEBOOK', status: 'ACTIVE' },
    { id: 'main_4', platform: 'FACEBOOK', status: 'ACTIVE' },
  ]
  const now = Date.UTC(2026, 11, 18, 4, 0, 0)

  const res = pickReplyAccountsForCycle({
    accounts,
    replyAccountId: 'auto',
    rotationIndex: 1,
    isBusy: () => false,
    isWatching: () => false,
    hotAccountTimestamps: {
      main_3: now - 2 * 60_000, // hottest
      main_1: now - 5 * 60_000, // second hot
      main_2: now - HOT_ACCOUNT_WINDOW_MS - 60_000, // expired -> cold
    },
    now,
  })

  assert.deepEqual(
    res.targets.map((a) => a.id),
    ['main_3', 'main_1', 'main_4', 'main_2'],
  )
})

test('shouldContinueLiveMessengerHold waits 3m when candidate is online and switches accounts immediately when offline', () => {
  // Candidate ONLINE -> stays open up to 3m (even past 10m session as long as candidates keep messaging)
  const onlineHold = shouldContinueLiveMessengerHold({
    isAutoReplyActive: true,
    isRunning: true,
    hasActivityInSession: true,
    sessionElapsedMs: 12 * 60_000,
    idleSinceLastActivityMs: 2 * 60_000,
    repliedCount: 15,
    totalActiveAccounts: 5,
    isCandidateOnline: true,
  })
  assert.equal(onlineHold.stayOpen, true)
  assert.equal(onlineHold.idleLimitMs, 3 * 60_000)
  assert.equal(onlineHold.reason, 'online_hold')

  // Candidate ONLINE but silent for 3m -> closes (idle_timeout) to switch account
  const onlineTimeout = shouldContinueLiveMessengerHold({
    isAutoReplyActive: true,
    isRunning: true,
    hasActivityInSession: true,
    sessionElapsedMs: 5 * 60_000,
    idleSinceLastActivityMs: 3 * 60_000,
    repliedCount: 4,
    totalActiveAccounts: 5,
    isCandidateOnline: true,
  })
  assert.equal(onlineTimeout.stayOpen, false)
  assert.equal(onlineTimeout.reason, 'idle_timeout')

  // Candidate OFFLINE (not typing) -> switches to next account IMMEDIATELY without wasting time
  const offlineSwitch = shouldContinueLiveMessengerHold({
    isAutoReplyActive: true,
    isRunning: true,
    hasActivityInSession: true,
    sessionElapsedMs: 20_000,
    idleSinceLastActivityMs: 0,
    repliedCount: 2,
    totalActiveAccounts: 5,
    isCandidateOnline: false,
  })
  assert.equal(offlineSwitch.stayOpen, false)
  assert.equal(offlineSwitch.idleLimitMs, 0)
  assert.equal(offlineSwitch.reason, 'offline_switch')

  // Candidate hiding online status BUT actively typing -> stays open so AI never cuts off mid-reply
  const typingHold = shouldContinueLiveMessengerHold({
    isAutoReplyActive: true,
    isRunning: true,
    hasActivityInSession: true,
    sessionElapsedMs: 90_000,
    idleSinceLastActivityMs: 40_000,
    repliedCount: 2,
    totalActiveAccounts: 5,
    isCandidateOnline: false,
    isCandidateTyping: true,
  })
  assert.equal(typingHold.stayOpen, true)
  assert.equal(typingHold.reason, 'typing_hold')

  // Extreme safety cap (45m / 60 replies) stops runaway spam loop cleanly
  const safetyCap = shouldContinueLiveMessengerHold({
    isAutoReplyActive: true,
    isRunning: true,
    hasActivityInSession: true,
    sessionElapsedMs: 45 * 60_000,
    idleSinceLastActivityMs: 10_000,
    repliedCount: 20,
    totalActiveAccounts: 5,
    isCandidateOnline: true,
  })
  assert.equal(safetyCap.stayOpen, false)
  assert.equal(safetyCap.reason, 'safety_cap')

  // Quiet check with no activity -> never holds browser open unnecessarily
  assert.equal(
    shouldContinueLiveMessengerHold({
      isAutoReplyActive: true,
      isRunning: true,
      hasActivityInSession: false,
      sessionElapsedMs: 10_000,
      idleSinceLastActivityMs: 10_000,
      repliedCount: 0,
      totalActiveAccounts: 1,
      isCandidateOnline: false,
    }).stayOpen,
    false,
  )
})

test('computeAdaptiveReplyDelayMs returns short ~2m delay when hot and backs off smoothly when quiet', () => {
  // Active candidate chat -> quick 2m check-back instead of sleeping 30m
  assert.equal(
    computeAdaptiveReplyDelayMs({
      hadActivityInCycle: true,
      consecutiveQuietCycles: 0,
      configuredMaxMinutes: 30,
      autoReplyMessages: true,
      jitterFactor: 1,
    }),
    2 * 60_000,
  )

  // Consecutive quiet cycles gradually relax: 3.5m -> 7m -> 13m -> 30m
  assert.equal(
    computeAdaptiveReplyDelayMs({
      hadActivityInCycle: false,
      consecutiveQuietCycles: 1,
      configuredMaxMinutes: 30,
      autoReplyMessages: true,
      jitterFactor: 1,
    }),
    3.5 * 60_000,
  )
  assert.equal(
    computeAdaptiveReplyDelayMs({
      hadActivityInCycle: false,
      consecutiveQuietCycles: 2,
      configuredMaxMinutes: 30,
      autoReplyMessages: true,
      jitterFactor: 1,
    }),
    7 * 60_000,
  )
  assert.equal(
    computeAdaptiveReplyDelayMs({
      hadActivityInCycle: false,
      consecutiveQuietCycles: 3,
      configuredMaxMinutes: 30,
      autoReplyMessages: true,
      jitterFactor: 1,
    }),
    13 * 60_000,
  )
  assert.equal(
    computeAdaptiveReplyDelayMs({
      hadActivityInCycle: false,
      consecutiveQuietCycles: 5,
      configuredMaxMinutes: 30,
      autoReplyMessages: true,
      jitterFactor: 1,
    }),
    30 * 60_000,
  )

  // Notify-only mode (autoReplyMessages=false) respects configured interval directly
  assert.equal(
    computeAdaptiveReplyDelayMs({
      hadActivityInCycle: true,
      consecutiveQuietCycles: 0,
      configuredMaxMinutes: 25,
      autoReplyMessages: false,
      jitterFactor: 1,
    }),
    25 * 60_000,
  )
})

test('anonymous job-seeker posts route to public commenting with Zalo contact, strict comment-box detection, and post-level dedup', () => {
  // Anonymous author detection (even if an older scan polluted authorUrl with a group link or commenter link)
  assert.equal(isAnonymousLead('Thành viên ẩn danh', ''), true)
  assert.equal(isAnonymousLead('Người tham gia ẩn danh', 'https://www.facebook.com/groups/vieclamhanam/user/999'), true)
  assert.equal(isAnonymousLead('Anonymous participant 42', undefined), true)
  assert.equal(isAnonymousLead('Nguyễn Văn Hùng', ''), true)
  assert.equal(isAnonymousLead('Nguyễn Văn Hùng', 'https://www.facebook.com/groups/vieclamhanam/'), true)
  assert.equal(
    isAnonymousLead('Nguyễn Văn Hùng', 'https://www.facebook.com/groups/vieclamhanam/user/1000888999/'),
    false,
  )
  assert.equal(isAnonymousLead('Trần Lan Anh', 'https://www.facebook.com/profile.php?id=1000888999'), false)

  // Public post comment composer validation (never matches Messenger chat, search, or reply-to-rival-HR)
  assert.equal(isPostCommentComposerLabel('Viết bình luận công khai...', ''), true)
  assert.equal(isPostCommentComposerLabel('Bình luận dưới tên Mai Thanh', ''), true)
  assert.equal(isPostCommentComposerLabel('Write a public comment…', ''), true)
  assert.equal(isPostCommentComposerLabel('', 'Viết bình luận...'), true)
  assert.equal(isPostCommentComposerLabel('Tin nhắn', ''), false)
  assert.equal(isPostCommentComposerLabel('Aa', ''), false)
  assert.equal(isPostCommentComposerLabel('Tìm kiếm trên Facebook', ''), false)
  assert.equal(isPostCommentComposerLabel('Bạn viết gì đi...', ''), false)
  assert.equal(isPostCommentComposerLabel('Reply to HR Tuyển Dụng', ''), false)

  // Default comment templates must include 0888928522, NEVER contain the full word "Zalo", and never tell anonymous users to check DM requests
  assert.equal(DEFAULT_OUTREACH_COMMENT_TEMPLATES.length, 5)
  for (const tpl of DEFAULT_OUTREACH_COMMENT_TEMPLATES) {
    assert.ok(tpl.includes('0888928522'), `Default template missing 0888928522: ${tpl}`)
    assert.ok(tpl.length <= 95, `Default public comment template should stay short & natural (${tpl.length} chars): ${tpl}`)
    assert.equal(/zalo/i.test(tpl), false, `Public comment template must NOT contain full word "Zalo": ${tpl}`)
    assert.equal(/check\s*tin\s*nhắn|tin\s*nhắn\s*chờ/i.test(tpl), false, `Must not mention DM requests: ${tpl}`)
  }

  // Public comment sanitizer converts any "Zalo" / "zalo" into "zl" while keeping raw phone numbers intact
  assert.equal(
    sanitizePublicCommentText('Ib em hoặc nhắn Zalo 0888928522 nha'),
    'Ib em hoặc nhắn zl 0888928522 nha',
  )
  assert.equal(
    sanitizePublicCommentText('Gọi/nhắn 0888928522 em hỗ trợ nhé'),
    'Gọi/nhắn 0888928522 em hỗ trợ nhé',
  )

  // Formatting for anonymous post skips "check tin nhắn chờ", strips full "Zalo" -> "zl", and formats pronoun cleanly
  const mixedTemplates = [
    'Dạ {xung_ho} check tin nhắn chờ hoặc ib em nhé!',
    '{xung_ho} ơi ib em hoặc nhắn Zalo 0888928522 em hỗ trợ tư vấn nha!',
  ]
  const formattedAnon = formatOutreachCommentText(mixedTemplates, 'chị', 'fallback', {
    isAnonymous: true,
    randomIndex: () => 0,
  })
  assert.equal(formattedAnon, 'Chị ơi ib em hoặc nhắn zl 0888928522 em hỗ trợ tư vấn nha!')

  // Even if every user template mentions "check tin nhắn chờ", anonymous mode strips that phrase cleanly
  const onlyDmPromptTemplates = ['Dạ {xung_ho} check tin nhắn chờ hoặc nhắn zl 0888928522 em tư vấn nha!']
  const sanitizedAnon = formatOutreachCommentText(onlyDmPromptTemplates, 'anh', 'fallback', {
    isAnonymous: true,
    randomIndex: () => 0,
  })
  assert.equal(sanitizedAnon, 'Dạ anh nhắn zl 0888928522 em tư vấn nha!')

  // Post-level dedup keys normalize URL variants to the same post ID and reject bare group links
  const keyDesktop = normalizeFacebookPostDedupKey('https://www.facebook.com/groups/vieclamhanam/posts/123456789012345/')
  const keyMobile = normalizeFacebookPostDedupKey('https://m.facebook.com/groups/vieclamhanam/permalink/123456789012345/?ref=share')
  const keyMulti = normalizeFacebookPostDedupKey('https://www.facebook.com/groups/vieclamhanam/?multi_permalinks=123456789012345')
  assert.equal(keyDesktop, 'post:123456789012345')
  assert.equal(keyMobile, keyDesktop)
  assert.equal(keyMulti, keyDesktop)
  assert.equal(normalizeFacebookPostDedupKey('https://www.facebook.com/groups/vieclamhanam/'), null)

  // Group root URL extraction and main-account group-join safety caps
  assert.equal(
    extractGroupRootUrlFromPostUrl('https://www.facebook.com/groups/vieclamdongvan/posts/1234567890/'),
    'https://www.facebook.com/groups/vieclamdongvan/',
  )
  assert.equal(
    extractGroupRootUrlFromPostUrl('https://m.facebook.com/groups/987654321/?multi_permalinks=555'),
    'https://www.facebook.com/groups/987654321/',
  )
  assert.equal(extractGroupRootUrlFromPostUrl('https://www.facebook.com/groups/feed/'), null)
  assert.equal(extractGroupRootUrlFromPostUrl('https://www.facebook.com/permalink.php?story_fbid=123'), null)

  const now = Date.UTC(2026, 11, 18, 8, 0, 0)
  assert.equal(canAccountJoinGroupNow({ groupJoinsToday: 0, lastGroupJoinAt: 0 }, now).allowed, true)
  assert.equal(
    canAccountJoinGroupNow(
      { groupJoinsToday: 1, lastGroupJoinAt: now - (MIN_MAIN_ACCOUNT_GROUP_JOIN_INTERVAL_MS + 1000) },
      now,
    ).allowed,
    true,
  )
  assert.equal(
    canAccountJoinGroupNow({ groupJoinsToday: 1, lastGroupJoinAt: now - 5 * 60_000 }, now).allowed,
    false,
  )
  assert.equal(MIN_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY, 8)
  assert.equal(MAX_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY, 12)
  const capAcc1 = getDailyGroupJoinCapForAccount('acc_main_1', '2026-12-18')
  assert.ok(capAcc1 >= 8 && capAcc1 <= 12, `Daily cap must be in 8..12, got ${capAcc1}`)
  assert.equal(
    canAccountJoinGroupNow({ groupJoinsToday: capAcc1 - 1, lastGroupJoinAt: 0, dayKey: '2026-12-18' }, now, 'acc_main_1').allowed,
    true,
  )
  assert.equal(
    canAccountJoinGroupNow({ groupJoinsToday: capAcc1, lastGroupJoinAt: 0, dayKey: '2026-12-18' }, now, 'acc_main_1').allowed,
    false,
  )
  assert.equal(
    canAccountJoinGroupNow({ groupJoinsToday: MAX_MAIN_ACCOUNT_GROUP_JOINS_PER_DAY, lastGroupJoinAt: 0 }, now).allowed,
    false,
  )

  // Anonymous lead defer planner hands off to another active main account first, then retries after cooldown, then stops at cap
  assert.deepEqual(
    computeAnonymousLeadDeferPlan({
      reason: 'pending_approval',
      attemptsSoFar: 0,
      hasOtherUntriedActiveAccount: true,
    }),
    { shouldDefer: true, retryAfterMs: 0, clearTriedAccounts: false },
  )
  assert.deepEqual(
    computeAnonymousLeadDeferPlan({
      reason: 'pending_approval',
      attemptsSoFar: 1,
      hasOtherUntriedActiveAccount: false,
    }),
    { shouldDefer: true, retryAfterMs: PENDING_GROUP_APPROVAL_RETRY_MS, clearTriedAccounts: true },
  )
  assert.deepEqual(
    computeAnonymousLeadDeferPlan({
      reason: 'rate_limited',
      attemptsSoFar: 1,
      hasOtherUntriedActiveAccount: false,
      hitDailyJoinCap: false,
    }),
    { shouldDefer: true, retryAfterMs: RATE_LIMITED_GROUP_JOIN_RETRY_MS, clearTriedAccounts: true },
  )
  assert.deepEqual(
    computeAnonymousLeadDeferPlan({
      reason: 'pending_approval',
      attemptsSoFar: MAX_ANONYMOUS_LEAD_DEFER_ATTEMPTS,
      hasOtherUntriedActiveAccount: true,
    }),
    { shouldDefer: false, retryAfterMs: 0, clearTriedAccounts: false },
  )
})

test('outreach prioritizes own-post comments and hot fresh candidates, blocks own accounts, and preserves context-enriched comments', () => {
  const ownAccounts = [
    { displayName: 'Maii Thanhh', username: 'maii@example.com' },
    { displayName: 'Mai Phương', username: '1000777666555' },
  ]
  assert.equal(isOwnManagedAccountLead('💬 Maii Thanhh', 'https://www.facebook.com/someone', ownAccounts), true)
  assert.equal(isOwnManagedAccountLead('Tài Khoản Phụ', 'https://www.facebook.com/groups/dv/user/1000777666555/', ownAccounts), true)
  assert.equal(isOwnManagedAccountLead('Nguyễn Văn Hùng', 'https://www.facebook.com/profile.php?id=1000111222333', ownAccounts), false)

  // Context-enriched comment lead MUST NOT trigger false HR rejection despite HR keywords inside original post snippet
  const contextEnrichedCandidate =
    '[Ứng viên bình luận bài nhà mình]: "Cho em xin 1 slot ạ"\n📋 Ngữ cảnh bài gốc: "TUYỂN GẤP QISDA ĐV4 LCB 5TR6 THƯỞNG 16.55TR LH 0888928522"\n\n📌 Bài viết nhà mình: https://www.facebook.com/groups/dv/posts/123'
  assert.equal(isRecruiterOutreachLead(contextEnrichedCandidate, 'Trần Văn Nam'), false)

  // Rival HR comment under the same post MUST still be blocked
  const contextEnrichedRivalHr =
    '[Ứng viên bình luận bài nhà mình]: "Ib mình nhé 0867623893"\n📋 Ngữ cảnh bài gốc: "TUYỂN GẤP QISDA ĐV4"\n\n📌 Bài viết nhà mình: https://www.facebook.com/groups/dv/posts/123'
  assert.equal(isRecruiterOutreachLead(contextEnrichedRivalHr, 'Lê Thu Hà'), true)

  const now = Date.UTC(2026, 11, 18, 11, 0, 0)
  const leads = [
    {
      id: 'old_direct',
      authorName: 'Ứng viên cũ 2 ngày',
      authorUrl: 'https://www.facebook.com/profile.php?id=1000001',
      content: 'Em cần tìm việc ĐV4',
      postTimeText: '2 ngày',
      timestamp: now - 48 * 3600_000,
    },
    {
      id: 'hot_anon',
      authorName: 'Thành viên ẩn danh',
      authorUrl: '',
      content: 'Nữ tìm việc làm ngồi ĐV4',
      postTimeText: '15 phút',
      timestamp: now - 15 * 60_000,
    },
    {
      id: 'same_day_direct',
      authorName: 'Ứng viên sáng nay',
      authorUrl: 'https://www.facebook.com/profile.php?id=1000002',
      content: 'Tìm việc chính thức',
      postTimeText: '7 giờ',
      timestamp: now - 7 * 3600_000,
    },
    {
      id: 'hot_direct',
      authorName: 'Ứng viên vừa đăng 10 phút',
      authorUrl: 'https://www.facebook.com/profile.php?id=1000003',
      content: 'Nam 2k2 tìm việc thời vụ',
      postTimeText: '10 phút',
      timestamp: now - 10 * 60_000,
    },
    {
      id: 'own_post_cmt',
      authorName: '💬 Ứng viên cmt bài nhà mình',
      authorUrl: 'https://www.facebook.com/profile.php?id=1000004',
      content: '[Ứng viên bình luận bài nhà mình]: "Xin slot ạ"',
      postTimeText: '3 giờ',
      matchedKeywords: ['Ứng viên bình luận bài nhà mình'],
      timestamp: now - 30 * 60_000,
    },
  ]

  assert.equal(computeLeadOutreachPriority(leads[4], now), 0)
  assert.equal(computeLeadOutreachPriority(leads[3], now), 1)
  assert.equal(computeLeadOutreachPriority(leads[2], now), 2)
  assert.equal(computeLeadOutreachPriority(leads[1], now), 3)
  assert.equal(computeLeadOutreachPriority(leads[0], now), 4)

  const ranked = rankLeadsForOutreach(leads, now)
  assert.deepEqual(
    ranked.map((l) => l.id),
    ['own_post_cmt', 'hot_direct', 'same_day_direct', 'hot_anon', 'old_direct'],
  )
})
