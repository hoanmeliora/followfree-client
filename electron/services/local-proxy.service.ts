import * as http from 'http'
import * as net from 'net'
import { URL } from 'url'

export class LocalProxyService {
  private server: http.Server
  private bindIp: string | null = null
  private port: number = 8888
  private dedicatedServers = new Map<string, { server: http.Server; port: number }>()
  private nextDedicatedPort = 8890

  private attachConnectHandler(srv: http.Server, getBindIp: () => string | null) {
    srv.on('connect', (req, clientSocket, head) => {
      const { port, hostname } = new URL(`http://${req.url}`)
      const outboundIp = getBindIp()

      const serverSocket = net.connect({
        port: Number(port || 443),
        host: hostname,
        localAddress: outboundIp || undefined,
        family: outboundIp?.includes(':') ? 6 : undefined
      }, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        serverSocket.write(head)
        serverSocket.pipe(clientSocket)
        clientSocket.pipe(serverSocket)
      })

      serverSocket.setTimeout(10000)

      serverSocket.on('timeout', () => {
        console.error(`Proxy timeout for ${hostname} via ${outboundIp}`)
        serverSocket.destroy()
        clientSocket.end('HTTP/1.1 504 Gateway Timeout\r\n\r\n')
      })

      serverSocket.on('error', (err: any) => {
        console.error(`Proxy connection error for ${hostname}:`, err.message)
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      })

      clientSocket.on('error', () => {
        serverSocket.end()
      })
    })
  }

  constructor() {
    this.server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('Local Proxy is running')
    })
    this.attachConnectHandler(this.server, () => this.bindIp)
  }

  /**
   * Ensures a dedicated local HTTP CONNECT proxy port bound to one specific IPv6 address,
   * so multiple accounts can run in parallel without overwriting each other's outbound IP.
   */
  async ensureProxyForBindIp(ip: string): Promise<string> {
    const existing = this.dedicatedServers.get(ip)
    if (existing && existing.server.listening) {
      return `http://127.0.0.1:${existing.port}`
    }

    for (let attempt = 0; attempt < 20; attempt++) {
      const port = this.nextDedicatedPort++
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('Local Dedicated Proxy is running')
      })
      this.attachConnectHandler(srv, () => ip)

      const started = await new Promise<boolean>((resolve) => {
        srv.once('error', () => resolve(false))
        srv.listen(port, '127.0.0.1', () => resolve(true))
      })

      if (started) {
        this.dedicatedServers.set(ip, { server: srv, port })
        console.log(`✅ Dedicated IPv6 Proxy: 127.0.0.1:${port} -> ${ip}`)
        return `http://127.0.0.1:${port}`
      }
      try { srv.close() } catch {}
    }

    this.start(8888)
    this.setBindIp(ip)
    return 'http://127.0.0.1:8888'
  }

  start(port = 8888) {
    if (this.server.listening) {
      if (this.port === port) {
        console.log(`✅ Local Proxy already listening on 127.0.0.1:${this.port}`)
        return;
      }
      this.stop();
    }
    this.port = port
    
    // Bắt lỗi EADDRINUSE nếu cổng đang bị ứng dụng khác chiếm dụng
    this.server.once('error', (err: any) => {
      if (err.code === 'EADDRINUSE') {
        console.warn(`⚠️ Cổng ${this.port} đang bị chiếm dụng bởi ứng dụng khác.`)
      }
    });

    this.server.listen(this.port, '127.0.0.1', () => {
      console.log(`✅ Local Proxy listening on 127.0.0.1:${this.port}`)
    })
  }

  setBindIp(ip: string | null) {
    this.bindIp = ip
    console.log(`🔄 Local Proxy outbound IP switched to: ${ip || 'Default OS IP'}`)
  }

  stop() {
    if (this.server.listening) {
      this.server.close()
    }
    for (const entry of this.dedicatedServers.values()) {
      if (entry.server.listening) {
        entry.server.close()
      }
    }
    this.dedicatedServers.clear()
  }
}
