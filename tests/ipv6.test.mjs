import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { pickIpv6Candidate, expandIpv6, isIpv6AlreadyAssigned } = require('../dist-electron/services/ipv6.service.js')

const v6 = (address, extra = {}) => ({
  address,
  family: 'IPv6',
  internal: false,
  netmask: 'ffff:ffff:ffff:ffff::',
  mac: '00:00:00:00:00:00',
  cidr: `${address}/64`,
  scopeid: 0,
  ...extra,
})

test('expandIpv6 expands compressed addresses and rejects invalid ones', () => {
  assert.deepEqual(expandIpv6('2402:800:6b3a::1'), ['2402', '800', '6b3a', '0', '0', '0', '0', '1'])
  assert.deepEqual(expandIpv6('fe80::1%12'), ['fe80', '0', '0', '0', '0', '0', '0', '1'])
  assert.equal(expandIpv6('2402::1::2'), null)
  assert.equal(expandIpv6('not-an-ip'), null)
})

test('pickIpv6Candidate finds the LAN adapter on Windows even when a Wi-Fi adapter exists without IPv6', () => {
  const result = pickIpv6Candidate({
    'Wi-Fi': [v6('fe80::1234:5678:9abc:def0')],
    'Ethernet 2': [v6('fe80::aaaa:bbbb:cccc:dddd'), v6('2402:800:6b3a:4c10:1111:2222:3333:4444')],
    'vEthernet (WSL)': [v6('2402:800:aaaa:bbbb:1:2:3:4')],
    'Loopback Pseudo-Interface 1': [v6('::1', { internal: true })],
  })
  assert.deepEqual(result, {
    interfaceName: 'Ethernet 2',
    address: '2402:800:6b3a:4c10:1111:2222:3333:4444',
    prefix: '2402:800:6b3a:4c10',
  })
})

test('pickIpv6Candidate prefers wired LAN over Wi-Fi and handles compressed prefixes', () => {
  const result = pickIpv6Candidate({
    'Wi-Fi': [v6('2001:ee0:4f1a:9b20:1:2:3:4')],
    Ethernet: [v6('2405:4802:9a::abcd')],
  })
  assert.equal(result.interfaceName, 'Ethernet')
  assert.equal(result.prefix, '2405:4802:9a:0')
})

test('pickIpv6Candidate returns null when only link-local / ULA / virtual adapters have IPv6', () => {
  const result = pickIpv6Candidate({
    'Wi-Fi': [v6('fe80::1'), v6('fd12:3456:789a:1::5')],
    'vEthernet (Default Switch)': [v6('2402:800:1:2:3:4:5:6')],
    'Teredo Tunneling Pseudo-Interface': [v6('2001:0:2851:782c:1:2:3:4')],
  })
  assert.equal(result, null)
})

test('isIpv6AlreadyAssigned matches full, compressed, and uppercase IPv6 addresses on the target adapter', () => {
  const ifaces = {
    'Ethernet 2': [v6('fe80::1'), v6('2402:800:6b3a:0:0001:00ab:0000:0009')],
    'Wi-Fi': [v6('2001:ee0:1:2:3:4:5:6')],
  }
  assert.equal(isIpv6AlreadyAssigned(ifaces, 'Ethernet 2', '2402:800:6b3a:0:1:ab:0:9'), true)
  assert.equal(isIpv6AlreadyAssigned(ifaces, 'Ethernet 2', '2402:800:6B3A::1:AB:0:9'), true)
  assert.equal(isIpv6AlreadyAssigned(ifaces, 'Ethernet 2', '2001:ee0:1:2:3:4:5:6'), false)
  assert.equal(isIpv6AlreadyAssigned(ifaces, 'Ethernet', '2402:800:6b3a:0:1:ab:0:9'), false)
})
