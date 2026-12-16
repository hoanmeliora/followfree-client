import { exec } from 'child_process'
import { promisify } from 'util'
import * as os from 'os'
import * as net from 'net'

const execAsync = promisify(exec)

export interface Ipv6InterfaceCandidate {
  interfaceName: string
  address: string
  prefix: string
}

/** Virtual / tunnel adapters that never carry the real LAN or Wi-Fi uplink. */
const VIRTUAL_ADAPTER_PATTERN =
  /(vethernet|hyper-v|virtualbox|vmware|vbox|loopback|pseudo|teredo|isatap|6to4|tailscale|zerotier|wireguard|openvpn|tap-|tun|wsl|docker|bluetooth|npcap|radmin|hamachi|utun|awdl|llw|bridge)/i

/** Expands a (possibly `::`-compressed) IPv6 address into 8 hex blocks, or null if invalid. */
export function expandIpv6(address: string): string[] | null {
  const clean = address.replace(/%.*$/, '').toLowerCase()
  if (!/^[0-9a-f:]+$/.test(clean) || (clean.match(/::/g) || []).length > 1) return null
  const [head, tail] = clean.includes('::') ? clean.split('::') : [clean, undefined]
  const headBlocks = head ? head.split(':') : []
  const tailBlocks = tail ? tail.split(':') : []
  const missing = 8 - headBlocks.length - tailBlocks.length
  if (tail === undefined ? missing !== 0 : missing < 1) return null
  const blocks = [...headBlocks, ...Array(tail === undefined ? 0 : missing).fill('0'), ...tailBlocks]
  if (blocks.length !== 8 || blocks.some((b) => b.length === 0 || b.length > 4)) return null
  return blocks.map((b) => b.replace(/^0+(?=.)/, ''))
}

/** Checks whether a specific IPv6 address is already assigned to the given network adapter. */
export function isIpv6AlreadyAssigned(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  interfaceName: string,
  targetIp: string,
): boolean {
  const infos = interfaces[interfaceName]
  if (!infos || infos.length === 0) return false
  const targetNormalized = expandIpv6(targetIp)?.join(':')
  if (!targetNormalized) return false
  return infos.some((info) => {
    const family = String(info.family)
    if (info.internal || (family !== 'IPv6' && family !== '6')) return false
    return expandIpv6(info.address)?.join(':') === targetNormalized
  })
}

/**
 * Picks the physical interface that holds a public (global unicast 2000::/3) IPv6 address.
 * Locale-independent (uses os.networkInterfaces instead of parsing localized `ipconfig` text)
 * and prefers wired LAN over Wi-Fi when both are connected.
 */
export function pickIpv6Candidate(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): Ipv6InterfaceCandidate | null {
  const candidates: Array<Ipv6InterfaceCandidate & { score: number }> = []
  for (const [interfaceName, infos] of Object.entries(interfaces)) {
    if (!infos || VIRTUAL_ADAPTER_PATTERN.test(interfaceName)) continue
    for (const info of infos) {
      const family = String(info.family)
      if (info.internal || (family !== 'IPv6' && family !== '6')) continue
      const blocks = expandIpv6(info.address)
      if (!blocks || !/^[23]/.test(blocks[0]) || blocks[0].length < 4) continue
      const address = info.address.replace(/%.*$/, '')
      const isWired = /ethernet|^eth|^en[0-9]|(?<!w)lan|local area connection|kết nối cục bộ/i.test(interfaceName)
      candidates.push({
        interfaceName,
        address,
        prefix: blocks.slice(0, 4).join(':'),
        score: isWired ? 2 : 1,
      })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.score - a.score)
  const { interfaceName, address, prefix } = candidates[0]
  return { interfaceName, address, prefix }
}

export class Ipv6Service {
  private basePrefix: string = ''
  private currentVirtualIp: string | null = null
  private networkInterfaceName: string = ''
  private readonly boundIps = new Set<string>()

  public get isAvailable(): boolean {
    return !!this.basePrefix
  }

  constructor() {
    this.detectNetworkInterface()
  }

  private async detectNetworkInterface() {
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execAsync("route get default | grep interface | awk '{print $2}'")
        this.networkInterfaceName = stdout.trim() || 'en0'
      } catch (e) {
        this.networkInterfaceName = 'en0'
      }
    } else if (process.platform === 'win32') {
      const candidate = pickIpv6Candidate(os.networkInterfaces())
      if (candidate) this.networkInterfaceName = candidate.interfaceName
    }
  }

  async getBasePrefix(): Promise<string | null> {
    try {
      let prefix: string | null = null
      if (process.platform === 'darwin') {
        prefix = await this.detectMacBasePrefix()
      } else if (process.platform === 'win32') {
        prefix = await this.detectWindowsBasePrefix()
      }

      if (!prefix) return null

      // BƯỚC XÁC THỰC QUAN TRỌNG:
      // OS có thể báo có IPv6 (do cache cũ hoặc router cấp sai) nhưng không ra được Internet.
      // Cần ping/fetch thực tế để xác nhận.
      console.log(`[IPv6] Đang kiểm tra kết nối Internet thực tế của prefix ${prefix}...`)
      const isRoutable = await this.checkIpv6Connectivity()
      if (!isRoutable) {
        console.warn(`[IPv6] ⚠️ Prefix ${prefix} là ảo/stale! Không thể truy cập Internet IPv6.`)
        this.basePrefix = ''
        return null
      }

      console.log(`[IPv6] ✅ Prefix ${prefix} đã được xác thực có thể ra Internet.`)
      return prefix
    } catch (e) {
      console.error('[IPv6] Error getting base prefix:', e)
      return null
    }
  }

  private async checkIpv6Connectivity(): Promise<boolean> {
    const endpoints = [
      'https://ipv6.google.com',
      'https://v6.ident.me'
    ];

    const checkEndpoint = (url: string): Promise<boolean> => {
      return new Promise((resolve) => {
        const req = require('https').get(url, {
          timeout: 5000,
          family: 6 // Ép buộc dùng IPv6
        }, (res: any) => {
          // Kiểm tra chắc chắn socket đã kết nối bằng IPv6 (có chứa dấu :)
          if (res.socket && res.socket.remoteAddress && res.socket.remoteAddress.includes(':')) {
            resolve(true);
          } else {
            resolve(false);
          }
        });

        req.on('error', () => resolve(false));
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
      });
    };

    // Kiểm tra đồng loạt, nếu TẤT CẢ đều thất bại thì mới kết luận là không có IPv6
    try {
      const results = await Promise.all(endpoints.map(checkEndpoint));
      return results.some(result => result === true);
    } catch (e) {
      return false;
    }
  }

  /**
   * Quét tất cả các interface mạng phổ biến trên macOS (en0=WiFi, en1=Ethernet/USB, en2+...).
   * Ưu tiên địa chỉ STABLE (autoconf), fallback sang TEMPORARY nếu không tìm được.
   * Lý do: macOS Privacy Extensions có thể gắn nhãn tất cả địa chỉ là "temporary".
   */
  private async detectMacBasePrefix(): Promise<string | null> {
    // Quét tất cả interfaces bằng ifconfig -a thay vì hard-code en0
    const { stdout } = await execAsync('ifconfig -a')
    const lines = stdout.split('\n')

    let stablePrefix: string | null = null
    let temporaryPrefix: string | null = null

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('inet6')) continue
      if (trimmed.includes('fe80::')) continue       // Skip link-local
      if (trimmed.includes('::1')) continue          // Skip loopback

      // Lấy địa chỉ IPv6 (token thứ 2 sau "inet6")
      const parts = trimmed.split(/\s+/)
      const ipv6Raw = parts[1]?.replace(/%.*$/, '') // bỏ scope id (VD: %en0)
      if (!ipv6Raw) continue

      const blocks = ipv6Raw.split(':')
      if (blocks.length < 4) continue

      // CHỈ CHẤP NHẬN GLOBAL UNICAST ADDRESS (GUA) - Bắt đầu bằng 2 hoặc 3 (VD: 2001:, 2404:)
      // Bỏ qua ULA (fd/fc) hoặc Link-local (fe80)
      if (!blocks[0].match(/^[23]/)) continue

      const prefix = blocks.slice(0, 4).join(':')
      const isTemporary = trimmed.includes('temporary')

      if (!isTemporary && !stablePrefix) {
        stablePrefix = prefix
      }
      if (isTemporary && !temporaryPrefix) {
        temporaryPrefix = prefix
      }
    }

    // Ưu tiên stable, fallback sang temporary
    const prefix = stablePrefix || temporaryPrefix
    if (prefix) {
      this.basePrefix = prefix
      console.log(`[IPv6] ✅ Tìm thấy prefix: ${prefix} (stable=${!!stablePrefix})`)
      return prefix
    }

    return null
  }

  /**
   * Dò card mạng đang có IPv6 public trên Windows (LAN hoặc Wifi), không phụ thuộc ngôn ngữ
   * Windows và tên card (Ethernet 2, Wi-Fi...). Đồng thời gán đúng tên card để netsh bind IP.
   */
  private async detectWindowsBasePrefix(): Promise<string | null> {
    const candidate = pickIpv6Candidate(os.networkInterfaces())
    if (!candidate) {
      console.warn('[IPv6] Không tìm thấy card mạng (LAN/Wifi) nào có IPv6 public.')
      return null
    }
    this.networkInterfaceName = candidate.interfaceName
    this.basePrefix = candidate.prefix
    console.log(`[IPv6] ✅ Tìm thấy prefix ${candidate.prefix} trên card "${candidate.interfaceName}"`)
    return this.basePrefix
  }



  /**
   * Sinh IPv6 NGẪU NHIÊN (chỉ dùng 1 lần duy nhất khi gán cho nick mới)
   */
  generateRandomIpv6(): string {
    if (!this.basePrefix) throw new Error('No IPv6 prefix detected on this network')
    const randomBlock = () => Math.floor(Math.random() * 65536).toString(16).padStart(4, '0')
    this.currentVirtualIp = `${this.basePrefix}:${randomBlock()}:${randomBlock()}:${randomBlock()}:${randomBlock()}`
    return this.currentVirtualIp
  }

  /**
   * Sinh IPv6 CỐ ĐỊNH từ accountId (deterministic).
   * Cùng 1 accountId + prefix → luôn ra cùng 1 IPv6, không bao giờ thay đổi.
   * Đây là IPv6 "dấu vân tay" gắn với nick từ lúc assign đến mãi mãi.
   */
  generateFixedIpv6ForAccount(accountId: string): string {
    if (!this.basePrefix) throw new Error('No IPv6 prefix detected on this network')

    // Hash accountId thành 4 block hex 16-bit (deterministic, không random)
    const hash = (s: string, seed: number) => {
      let h = seed
      for (let i = 0; i < s.length; i++) {
        h = Math.imul(31, h) + s.charCodeAt(i) | 0
      }
      return (Math.abs(h) % 65536).toString(16).padStart(4, '0')
    }

    const b1 = hash(accountId, 0x1a2b)
    const b2 = hash(accountId, 0x3c4d)
    const b3 = hash(accountId, 0x5e6f)
    const b4 = hash(accountId, 0x7a8b)

    const fixedIp = `${this.basePrefix}:${b1}:${b2}:${b3}:${b4}`
    this.currentVirtualIp = fixedIp
    return fixedIp
  }

  /**
   * Verifies that this alias IPv6 can BOTH bind locally AND establish a real outbound TCP
   * connection to Facebook over IPv6 (routers/ISPs often reject unannounced alias IPs).
   */
  private canReachInternetViaIp(ip: string, timeoutMs = 2500): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({
        host: 'www.facebook.com',
        port: 443,
        localAddress: ip,
        family: 6,
      })
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        try { socket.destroy() } catch {}
        resolve(ok)
      }
      socket.setTimeout(timeoutMs)
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
  }

  private async waitUntilAddressUsable(ip: string, attempts = 4, intervalMs = 900): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      if (await this.canReachInternetViaIp(ip)) return true
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, intervalMs))
      }
    }
    return false
  }

  async bindIpToSystem(ip: string): Promise<boolean> {
    if (!this.networkInterfaceName) {
      await this.detectNetworkInterface()
    }
    if (!this.networkInterfaceName) return false
    try {
      const alreadyAssigned =
        process.platform === 'win32' && isIpv6AlreadyAssigned(os.networkInterfaces(), this.networkInterfaceName, ip)

      if (alreadyAssigned) {
        console.log(`[IPv6] IP ${ip} đã tồn tại sẵn trên card "${this.networkInterfaceName}", tái sử dụng luôn.`)
      } else {
        console.log(`Binding IPv6 ${ip} to ${this.networkInterfaceName}...`)
        if (process.platform === 'darwin') {
          // Đã cấu hình NOPASSWD trong /etc/sudoers.d/ nên dùng sudo -n sẽ chạy ngầm mượt mà
          await execAsync(`sudo -n ifconfig ${this.networkInterfaceName} inet6 ${ip}/64 alias`)
        } else {
          try {
            // Dùng store=active để IPv6 ảo chỉ tồn tại trong phiên chạy, tự sạch sau khi khởi động lại máy
            await execAsync(`netsh interface ipv6 add address "${this.networkInterfaceName}" ${ip} store=active`)
          } catch (addErr: any) {
            const errText = `${addErr?.message || ''} ${addErr?.stdout || ''} ${addErr?.stderr || ''}`.toLowerCase()
            const isDuplicate =
              isIpv6AlreadyAssigned(os.networkInterfaces(), this.networkInterfaceName, ip) ||
              errText.includes('already exists') ||
              errText.includes('đã tồn tại')
            if (!isDuplicate) throw addErr
            console.log(`[IPv6] IP ${ip} đã có trên card "${this.networkInterfaceName}", tiếp tục xác thực kết nối.`)
          }
        }
      }
      // Địa chỉ mới có thể còn ở trạng thái tentative (DAD) vài trăm ms -> chờ tới khi bind được thật
      const usable = await this.waitUntilAddressUsable(ip)
      if (!usable) {
        console.warn(`[IPv6] ⚠️ ${ip} đã gán vào ${this.networkInterfaceName} nhưng chưa dùng được (EADDRNOTAVAIL) -> bỏ qua, dùng mạng trực tiếp`)
        await this.unbindIp(ip).catch(() => {})
        return false
      }
      this.boundIps.add(ip)
      return true
    } catch (e: any) {
      const hint =
        process.platform === 'win32'
          ? 'Hãy chạy FollowFree bằng quyền Administrator (chuột phải -> Run as administrator)'
          : 'Cần quyền root/sudo'
      console.error(`[IPv6] Lỗi gán IPv6 vào card "${this.networkInterfaceName}" (${hint}):`, e.message)
      return false
    }
  }

  async unbindIp(ip: string): Promise<void> {
    if (!ip || !this.networkInterfaceName) return
    try {
      console.log(`Unbinding IPv6 ${ip}...`)
      if (process.platform === 'darwin') {
        await execAsync(`sudo -n ifconfig ${this.networkInterfaceName} inet6 ${ip}/64 -alias`)
      } else {
        await execAsync(`netsh interface ipv6 delete address "${this.networkInterfaceName}" ${ip} store=active`).catch(
          async () => {
            await execAsync(`netsh interface ipv6 delete address "${this.networkInterfaceName}" ${ip}`)
          },
        )
      }
      this.boundIps.delete(ip)
      if (this.currentVirtualIp === ip) this.currentVirtualIp = null
    } catch (e: any) {
      console.error('Error unbinding IPv6:', e.message)
    }
  }

  async unbindCurrentIp(): Promise<void> {
    if (!this.currentVirtualIp) return
    await this.unbindIp(this.currentVirtualIp)
  }

  async cleanupAllBoundIps(): Promise<void> {
    const ips = Array.from(this.boundIps)
    for (const ip of ips) {
      await this.unbindIp(ip).catch(() => {})
    }
  }
}
