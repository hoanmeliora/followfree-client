import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  pickNextAccountToNurture,
  getVietnamDayKey,
} = require('../dist-electron/services/nurturing/account-nurture.service.js')

const makeAcc = (id, overrides = {}) => ({
  id,
  username: id,
  platform: 'FACEBOOK',
  status: 'ACTIVE',
  ...overrides,
})

test('pickNextAccountToNurture covers both main and clone pools and prioritizes DM-resting accounts', () => {
  const now = Date.UTC(2026, 11, 17, 5, 0, 0) // 12:00 VN
  const chosen = pickNextAccountToNurture({
    mainAccounts: [
      makeAcc('main_busy'),
      makeAcc('main_normal'),
      makeAcc('main_dm_limited', { dmLimitedUntil: now + 3_600_000 }),
      makeAcc('main_checkpoint', { status: 'CHECKPOINT' }),
    ],
    cloneAccounts: [makeAcc('clone_1'), makeAcc('clone_tiktok', { platform: 'TIKTOK' })],
    stats: {},
    isBusy: (id) => id === 'main_busy',
    now,
  })
  assert.equal(chosen?.account.id, 'main_dm_limited')
  assert.equal(chosen?.pool, 'main')
})

test('pickNextAccountToNurture rotates fairly across main and clone accounts and respects cooldown & daily cap', () => {
  const now = Date.UTC(2026, 11, 17, 10, 0, 0) // 17:00 VN
  const todayKey = getVietnamDayKey(now)
  const eightHoursAgo = now - 8 * 60 * 60 * 1000
  const twoHoursAgo = now - 2 * 60 * 60 * 1000

  // main_done reached 2/day, main_recent is inside 7h cooldown -> clone_1 (0 today) wins first
  const first = pickNextAccountToNurture({
    mainAccounts: [makeAcc('main_done'), makeAcc('main_recent')],
    cloneAccounts: [makeAcc('clone_1'), makeAcc('clone_2')],
    stats: {
      main_done: { lastNurturedAt: eightHoursAgo, dayKey: todayKey, countToday: 2 },
      main_recent: { lastNurturedAt: twoHoursAgo, dayKey: todayKey, countToday: 1 },
      clone_2: { lastNurturedAt: eightHoursAgo, dayKey: todayKey, countToday: 1 },
    },
    isBusy: () => false,
    now,
  })
  assert.equal(first?.account.id, 'clone_1')
  assert.equal(first?.pool, 'clone')

  // Once clone_1 has been nurtured recently, clone_2 (1 session today, 8h ago) is picked next
  const second = pickNextAccountToNurture({
    mainAccounts: [makeAcc('main_done'), makeAcc('main_recent')],
    cloneAccounts: [makeAcc('clone_1'), makeAcc('clone_2')],
    stats: {
      main_done: { lastNurturedAt: eightHoursAgo, dayKey: todayKey, countToday: 2 },
      main_recent: { lastNurturedAt: twoHoursAgo, dayKey: todayKey, countToday: 1 },
      clone_1: { lastNurturedAt: now - 5 * 60 * 1000, dayKey: todayKey, countToday: 1 },
      clone_2: { lastNurturedAt: eightHoursAgo, dayKey: todayKey, countToday: 1 },
    },
    isBusy: () => false,
    now,
  })
  assert.equal(second?.account.id, 'clone_2')
  assert.equal(second?.pool, 'clone')
})

test('pickNextAccountToNurture resets daily count on a new Vietnam day', () => {
  const now = Date.UTC(2026, 11, 18, 2, 0, 0) // 09:00 VN next day
  const yesterdayKey = getVietnamDayKey(now - 24 * 60 * 60 * 1000)
  const chosen = pickNextAccountToNurture({
    mainAccounts: [makeAcc('main_1')],
    cloneAccounts: [],
    stats: {
      main_1: { lastNurturedAt: now - 10 * 60 * 60 * 1000, dayKey: yesterdayKey, countToday: 2 },
    },
    isBusy: () => false,
    now,
  })
  assert.equal(chosen?.account.id, 'main_1')
})
