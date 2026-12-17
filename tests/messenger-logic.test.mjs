import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  buildReplyMessageSignature,
  pickReplyAccountsForCycle,
} = require('../dist-electron/services/ai-messenger.service.js')
const {
  cleanLeadAuthorName,
  resolvePersonalProfileUrl,
  isCommentLeadFromOtherPost,
} = require('../dist-electron/services/messenger/outreach.runner.js')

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
})
