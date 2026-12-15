import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

export interface AccountFingerprint {
  seed: number
  userAgent: string
  osName: 'Windows' | 'macOS'
  platform: 'Win32' | 'MacIntel'
  chromeMajor: number
  viewport: { width: number; height: number }
  deviceScaleFactor: 1 | 2
  hardwareConcurrency: 4 | 8 | 12 | 16
  deviceMemory: 4 | 8 | 16
  webglVendor: string
  webglRenderer: string
  languages: string[]
  timezoneId: string
  canvasNoise: { r: number; g: number; b: number }
  audioNoise: number
}

export interface ParsedProxyConfig {
  server: string
  username?: string
  password?: string
  display: string
}

const WINDOWS_CHROME_VERSIONS = [131, 132, 133, 134, 135, 136] as const
const MAC_CHROME_VERSIONS = [131, 132, 133, 134, 135, 136] as const

const WINDOWS_VIEWPORTS: ReadonlyArray<{ width: number; height: number }> = [
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1536, height: 864 },
  { width: 1600, height: 900 },
  { width: 1920, height: 1080 },
]

const MAC_VIEWPORTS: ReadonlyArray<{ width: number; height: number }> = [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1512, height: 982 },
  { width: 1680, height: 1050 },
]

const WINDOWS_GPUS: ReadonlyArray<{ vendor: string; renderer: string }> = [
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  {
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  {
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  {
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 580 Series Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
]

const MAC_GPUS: ReadonlyArray<{ vendor: string; renderer: string }> = [
  { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M1, OpenGL 4.1)' },
  { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M2, OpenGL 4.1)' },
  { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M3, OpenGL 4.1)' },
  { vendor: 'Google Inc. (Intel Inc.)', renderer: 'ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics 655, OpenGL 4.1)' },
]

const HARDWARE_CORES: readonly (4 | 8 | 12 | 16)[] = [4, 8, 12, 16]
const DEVICE_MEMORIES: readonly (4 | 8 | 16)[] = [4, 8, 16]

function hashAccountSeed(accountId: string): number {
  const digest = crypto.createHash('sha256').update(accountId).digest()
  return digest.readUInt32BE(0) || 133742
}

function isValidDesktopUserAgent(ua?: string): ua is string {
  if (!ua || typeof ua !== 'string') return false
  if (/Mobile|Android|iPhone|iPad/i.test(ua)) return false
  return /Mozilla\/5\.0/i.test(ua) && /Chrome\/\d+/i.test(ua)
}

function extractChromeMajor(ua: string): number {
  const match = ua.match(/Chrome\/(\d+)/i)
  return match ? parseInt(match[1], 10) || 128 : 128
}

/**
 * Generates a deterministic, internally consistent browser fingerprint profile
 * per accountId. Preserves existing valid desktop User-Agent to avoid device drift.
 */
export function createDeterministicFingerprint(accountId: string, existingUa?: string): AccountFingerprint {
  const seed = hashAccountSeed(accountId)

  // Khớp hệ điều hành thật của máy chủ (tránh fake macOS trên máy Windows gây lệch font & TLS)
  let osName: 'Windows' | 'macOS' = process.platform === 'darwin' ? 'macOS' : 'Windows'
  let chromeMajor: number = osName === 'macOS'
    ? MAC_CHROME_VERSIONS[seed % MAC_CHROME_VERSIONS.length]
    : WINDOWS_CHROME_VERSIONS[seed % WINDOWS_CHROME_VERSIONS.length]
  let userAgent: string

  if (isValidDesktopUserAgent(existingUa)) {
    userAgent = existingUa
    osName = /Macintosh|Mac OS X/i.test(existingUa) ? 'macOS' : 'Windows'
    chromeMajor = extractChromeMajor(existingUa)
  } else if (osName === 'macOS') {
    const macVersion = seed % 2 === 0 ? '10_15_7' : '14_5_0'
    userAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X ${macVersion}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`
  } else {
    userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`
  }

  const platform: 'Win32' | 'MacIntel' = osName === 'macOS' ? 'MacIntel' : 'Win32'
  const viewports = osName === 'macOS' ? MAC_VIEWPORTS : WINDOWS_VIEWPORTS
  const viewport = viewports[(seed >>> 3) % viewports.length]
  const gpus = osName === 'macOS' ? MAC_GPUS : WINDOWS_GPUS
  const gpu = gpus[(seed >>> 5) % gpus.length]

  const rNoise = ((seed % 3) + 1) * (seed % 2 === 0 ? 1 : -1)
  const gNoise = (((seed >>> 4) % 3) + 1) * ((seed >>> 1) % 2 === 0 ? 1 : -1)
  const bNoise = (((seed >>> 8) % 3) + 1) * ((seed >>> 2) % 2 === 0 ? 1 : -1)

  return {
    seed,
    userAgent,
    osName,
    platform,
    chromeMajor,
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: osName === 'macOS' ? 2 : 1,
    hardwareConcurrency: HARDWARE_CORES[(seed >>> 7) % HARDWARE_CORES.length],
    deviceMemory: DEVICE_MEMORIES[(seed >>> 9) % DEVICE_MEMORIES.length],
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    languages: ['vi-VN', 'vi', 'en-US', 'en'],
    timezoneId: 'Asia/Ho_Chi_Minh',
    canvasNoise: { r: rNoise, g: gNoise, b: bNoise },
    audioNoise: ((seed % 9) + 1) * 1e-7,
  }
}

export function ensureAccountFingerprint(
  accountId: string,
  existingUa?: string,
  existingFp?: Partial<AccountFingerprint>,
): { fingerprint: AccountFingerprint; changed: boolean } {
  const isComplete =
    existingFp &&
    typeof existingFp.seed === 'number' &&
    typeof existingFp.userAgent === 'string' &&
    typeof existingFp.webglVendor === 'string' &&
    typeof existingFp.webglRenderer === 'string' &&
    existingFp.viewport?.width &&
    existingFp.canvasNoise

  if (isComplete) {
    return { fingerprint: existingFp as AccountFingerprint, changed: false }
  }

  const created = createDeterministicFingerprint(accountId, existingUa)
  return { fingerprint: created, changed: true }
}

/**
 * Parses common proxy formats:
 * - http://user:pass@ip:port
 * - socks5://user:pass@ip:port
 * - ip:port:user:pass
 * - ip:port
 */
export function parseProxyConfig(raw?: string | null): ParsedProxyConfig | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const schemeMatch = trimmed.match(/^(https?|socks5h?|socks4):\/\/(.+)$/i)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase().replace('socks5h', 'socks5')
    try {
      const parsed = new URL(`${scheme}://${schemeMatch[2]}`)
      if (!parsed.hostname || !parsed.port) return null
      const portNum = Number(parsed.port)
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null
      const server = `${scheme}://${parsed.hostname}:${portNum}`
      const username = parsed.username ? decodeURIComponent(parsed.username) : undefined
      const password = parsed.password ? decodeURIComponent(parsed.password) : undefined
      return {
        server,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        display: `${parsed.hostname}:${portNum}`,
      }
    } catch {
      return null
    }
  }

  const parts = trimmed.split(':')
  if (parts.length === 2 || parts.length >= 4) {
    const host = parts[0].trim()
    const portNum = Number(parts[1].trim())
    if (!host || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null
    const server = `http://${host}:${portNum}`
    if (parts.length >= 4) {
      const username = parts[2].trim()
      const password = parts.slice(3).join(':').trim()
      return {
        server,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        display: `${host}:${portNum}`,
      }
    }
    return { server, display: `${host}:${portNum}` }
  }

  return null
}

/**
 * Lightweight, deterministic init script injected into Playwright contexts
 * to isolate hardware/canvas/WebGL/Audio/ClientHints fingerprints per account
 * without conflicting with playwright-extra stealth evasions.
 */
export function buildAntiDetectInitScript(fp: AccountFingerprint): string {
  const payload = JSON.stringify(fp)
  return `(() => {
    try {
      const fp = ${payload};

      const defineGetter = (obj, prop, getter) => {
        try {
          Object.defineProperty(obj, prop, {
            get: getter,
            configurable: true,
          });
        } catch {}
      };

      // 1. Navigator core hardware & locale consistency
      defineGetter(Navigator.prototype, 'webdriver', () => undefined);
      defineGetter(Navigator.prototype, 'platform', () => fp.platform);
      defineGetter(Navigator.prototype, 'hardwareConcurrency', () => fp.hardwareConcurrency);
      defineGetter(Navigator.prototype, 'deviceMemory', () => fp.deviceMemory);
      defineGetter(Navigator.prototype, 'languages', () => fp.languages.slice());
      defineGetter(Navigator.prototype, 'language', () => fp.languages[0]);

      // 2. Client Hints consistency (navigator.userAgentData)
      const uaDataObj = {
        brands: [
          { brand: 'Not/A)Brand', version: '8' },
          { brand: 'Chromium', version: String(fp.chromeMajor) },
          { brand: 'Google Chrome', version: String(fp.chromeMajor) },
        ],
        mobile: false,
        platform: fp.osName,
        getHighEntropyValues: async (hints) => {
          const out = {
            brands: uaDataObj.brands,
            mobile: false,
            platform: fp.osName,
          };
          if (Array.isArray(hints)) {
            if (hints.includes('architecture')) out.architecture = fp.osName === 'macOS' ? 'arm' : 'x86';
            if (hints.includes('bitness')) out.bitness = '64';
            if (hints.includes('platformVersion')) out.platformVersion = fp.osName === 'macOS' ? '14.5.0' : '15.0.0';
            if (hints.includes('uaFullVersion')) out.uaFullVersion = fp.chromeMajor + '.0.0.0';
          }
          return out;
        },
        toJSON: () => ({ brands: uaDataObj.brands, mobile: false, platform: fp.osName }),
      };
      defineGetter(Navigator.prototype, 'userAgentData', () => uaDataObj);

      // 3. Screen & DPI matching viewport
      defineGetter(Screen.prototype, 'width', () => fp.viewport.width);
      defineGetter(Screen.prototype, 'height', () => fp.viewport.height);
      defineGetter(Screen.prototype, 'availWidth', () => fp.viewport.width);
      defineGetter(Screen.prototype, 'availHeight', () => Math.max(fp.viewport.height - 40, 600));
      defineGetter(window, 'devicePixelRatio', () => fp.deviceScaleFactor);

      // 4. WebGL Vendor & Renderer spoofing
      const patchWebGL = (Proto) => {
        if (!Proto || !Proto.prototype || !Proto.prototype.getParameter) return;
        const origGetParameter = Proto.prototype.getParameter;
        Proto.prototype.getParameter = function(param) {
          if (param === 37445) return fp.webglVendor;
          if (param === 37446) return fp.webglRenderer;
          return origGetParameter.apply(this, arguments);
        };
      };
      if (typeof WebGLRenderingContext !== 'undefined') patchWebGL(WebGLRenderingContext);
      if (typeof WebGL2RenderingContext !== 'undefined') patchWebGL(WebGL2RenderingContext);

      // 5. Deterministic Canvas micro-noise
      const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
      const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
      const applyPixelNoise = (data, width, height) => {
        if (!data || width < 16 || height < 16) return;
        const stride = Math.max(4, Math.floor((data.length / 4) / 5) * 4);
        const start = ((fp.seed % 17) + 1) * 4;
        for (let idx = start; idx + 3 < data.length; idx += stride) {
          data[idx] = Math.min(255, Math.max(0, data[idx] + fp.canvasNoise.r));
          data[idx + 1] = Math.min(255, Math.max(0, data[idx + 1] + fp.canvasNoise.g));
          data[idx + 2] = Math.min(255, Math.max(0, data[idx + 2] + fp.canvasNoise.b));
        }
      };

      CanvasRenderingContext2D.prototype.getImageData = function(sx, sy, sw, sh) {
        const imgData = origGetImageData.apply(this, arguments);
        try { applyPixelNoise(imgData.data, imgData.width, imgData.height); } catch {}
        return imgData;
      };

      HTMLCanvasElement.prototype.toDataURL = function() {
        try {
          if (this.width >= 16 && this.height >= 16) {
            const ctx = this.getContext('2d');
            if (ctx) {
              const copy = document.createElement('canvas');
              copy.width = this.width;
              copy.height = this.height;
              const copyCtx = copy.getContext('2d');
              if (copyCtx) {
                copyCtx.drawImage(this, 0, 0);
                const imgData = origGetImageData.call(copyCtx, 0, 0, copy.width, copy.height);
                applyPixelNoise(imgData.data, copy.width, copy.height);
                copyCtx.putImageData(imgData, 0, 0);
                return origToDataURL.apply(copy, arguments);
              }
            }
          }
        } catch {}
        return origToDataURL.apply(this, arguments);
      };

      // 6. Deterministic AudioBuffer micro-noise
      if (typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype.getChannelData) {
        const origGetChannelData = AudioBuffer.prototype.getChannelData;
        const patchedBuffers = new WeakSet();
        AudioBuffer.prototype.getChannelData = function() {
          const arr = origGetChannelData.apply(this, arguments);
          try {
            if (!patchedBuffers.has(arr) && arr.length > 32) {
              patchedBuffers.add(arr);
              const step = Math.max(10, Math.floor(arr.length / 8));
              for (let i = (fp.seed % 7); i < arr.length; i += step) {
                arr[i] = arr[i] + fp.audioNoise;
              }
            }
          } catch {}
          return arr;
        };
      }
    } catch {}
  })();`
}

// Precompute CRC32 lookup table for valid PNG chunk generation
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Creates a temporary copy of a PNG or JPEG image with valid unique metadata
 * so every upload has a distinct MD5/SHA-256 hash without corrupting the image.
 */
export function createUniqueHashMediaCopy(filePath: string): { targetPath: string; cleanup: () => void } {
  const noop = () => {}
  if (!filePath || !fs.existsSync(filePath)) {
    return { targetPath: filePath, cleanup: noop }
  }

  const ext = path.extname(filePath).toLowerCase()
  const uniqueTag = `ff_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`

  try {
    const raw = fs.readFileSync(filePath)
    let modified: Buffer | null = null

    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (ext === '.png' && raw.length > 24 && raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      const iendIdx = raw.lastIndexOf(Buffer.from('IEND'))
      if (iendIdx >= 4) {
        const chunkStart = iendIdx - 4
        const keyword = Buffer.from('Comment\0', 'latin1')
        const value = Buffer.from(uniqueTag, 'latin1')
        const data = Buffer.concat([keyword, value])
        const typeAndData = Buffer.concat([Buffer.from('tEXt', 'latin1'), data])
        const lenBuf = Buffer.alloc(4)
        lenBuf.writeUInt32BE(data.length, 0)
        const crcBuf = Buffer.alloc(4)
        crcBuf.writeUInt32BE(crc32(typeAndData), 0)
        const textChunk = Buffer.concat([lenBuf, typeAndData, crcBuf])
        modified = Buffer.concat([raw.subarray(0, chunkStart), textChunk, raw.subarray(chunkStart)])
      }
    } else if ((ext === '.jpg' || ext === '.jpeg') && raw.length > 4 && raw[0] === 0xff && raw[1] === 0xd8) {
      // Insert valid JPEG COM (Comment) marker 0xFF 0xFE right after SOI (0xFF 0xD8)
      const commentBytes = Buffer.from(uniqueTag, 'latin1')
      const segLen = commentBytes.length + 2
      const header = Buffer.from([0xff, 0xfe, (segLen >> 8) & 0xff, segLen & 0xff])
      modified = Buffer.concat([raw.subarray(0, 2), header, commentBytes, raw.subarray(2)])
    }

    if (!modified) {
      return { targetPath: filePath, cleanup: noop }
    }

    const tempPath = path.join(os.tmpdir(), `${uniqueTag}${ext}`)
    fs.writeFileSync(tempPath, modified)
    return {
      targetPath: tempPath,
      cleanup: () => {
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
        } catch {}
      },
    }
  } catch {
    return { targetPath: filePath, cleanup: noop }
  }
}

/**
 * Expands both top-level `a | b | c` and inline `{option1|option2}` spintax.
 */
export function resolveSpintax(rawText: string): string {
  if (!rawText) return ''
  let text = rawText
  if (text.includes('|') && !/\{[^}]*\|[^}]*\}/.test(text)) {
    const parts = text.split('|').map(p => p.trim()).filter(p => p.length > 0)
    if (parts.length > 0) {
      text = parts[Math.floor(Math.random() * parts.length)]
    }
  }
  // Support nested/inline {a|b|c}
  let guard = 0
  while (/\{([^{}]+)\}/.test(text) && guard < 10) {
    text = text.replace(/\{([^{}]+)\}/g, (_match, inner: string) => {
      if (!inner.includes('|')) return inner
      const choices = inner.split('|')
      return choices[Math.floor(Math.random() * choices.length)]
    })
    guard++
  }
  return text.trim()
}
