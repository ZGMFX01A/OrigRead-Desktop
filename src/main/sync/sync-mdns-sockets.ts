import { createSocket, type RemoteInfo, type Socket, type SocketType } from 'node:dgram'
import { finishAll } from './sync-outbound-queue'

/** DNS-SD 在两个地址族共用相同端口和各自的链路组播地址。 */
export const MDNS_PORT = 5353
export const MDNS_GROUP = { udp4: '224.0.0.251', udp6: 'ff02::fb' } as const
/** mDNS IPv4 通告使用链路本地 TTL。 */
const LOCAL_TTL = 255

type Receiver = (message: Buffer, remote: RemoteInfo) => void
interface Binding {
  readonly type: SocketType
  readonly port: number
  readonly receive: (socket: Socket) => Receiver
}

/** 一次发现或一代广播各自持有 UDP 套接字，绑定失败和正常关闭走同一释放路径。 */
export class MdnsSockets {
  private readonly sockets = new Set<Socket>()
  private readonly failures: unknown[] = []

  /** 每个地址族独立启动，局部故障带地址记录；全部失败时向调用方返回根因。 */
  async open(binding: Binding, configure: (socket: Socket) => void): Promise<void> {
    const socket = createSocket({ type: binding.type, reuseAddr: true })
    try {
      await bind(socket, binding)
      socket.on('error', error => console.error('mDNS socket error:', binding.type, error))
      socket.on('message', binding.receive(socket))
      configure(socket)
      this.sockets.add(socket)
    } catch (error) {
      // 失败的接口不会留在活动集合，也不能使已成功的其他物理接口停止工作。
      this.failures.push(error)
      console.error('mDNS socket setup failed:', binding.type, error)
      try {
        await closeSocket(socket)
      } catch (cleanup) {
        // 绑定错误与资源释放错误都必须保留，不能让清理异常掩盖网络根因。
        throw new AggregateError([error, cleanup], 'mDNS setup and cleanup failed')
      }
    }
  }

  /** 开启成功要求至少有一个套接字配置成功，避免把全部加入组播失败误报为在线。 */
  requireActive(): void {
    if (this.sockets.size) return
    if (this.failures.length === 1) throw this.failures[0]
    throw new AggregateError(this.failures, this.failures.map(String).join('; '))
  }

  /** 未确认释放的套接字继续归本组管理。 */
  async close(): Promise<void> {
    const tasks = [...this.sockets].map(async socket => {
      await closeSocket(socket)
      this.sockets.delete(socket)
    })
    await finishAll(tasks, 'mDNS socket shutdown failed')
  }
}

/** 明确绑定通告端口或系统分配的查询端口；成功后改由运行期错误处理器接管。 */
function bind(socket: Socket, binding: Binding): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => { socket.off('listening', onListening); reject(error) }
    const onListening = (): void => { socket.off('error', onError); resolve() }
    socket.once('error', onError)
    socket.once('listening', onListening)
    socket.bind(binding.port, binding.type === 'udp6' ? '::' : '0.0.0.0')
  })
}

/** 关闭回调标志 UDP 资源已归还，不能在 close 抛错时伪造完成。 */
function closeSocket(socket: Socket): Promise<void> {
  return new Promise(resolve => socket.close(() => resolve()))
}

/** 同族共享套接字；显式接口全部不可用时不切换到 VPN 或默认网卡。 */
export function joinMulticast(socket: Socket, group: string, addresses: readonly string[]): void {
  if (addresses.length === 0) socket.addMembership(group)
  onInterfaces(addresses, address => socket.addMembership(group, address))
  if (group === MDNS_GROUP.udp4) socket.setMulticastTTL(LOCAL_TTL)
  socket.setMulticastLoopback(true)
}

/** 多网卡独立操作；禁用中的网卡单独报告，所有操作失败才放弃该地址族。 */
export function onInterfaces(addresses: readonly string[], apply: (address: string) => void): void {
  const failures: unknown[] = []
  for (const address of addresses) {
    try {
      apply(address)
    } catch (error) {
      // 枚举与加入之间网卡可能已变化，保留地址和底层异常。
      failures.push(error)
      console.error('mDNS interface setup failed:', address, error)
    }
  }
  if (failures.length && failures.length === addresses.length) {
    throw new AggregateError(failures, failures.map(String).join('; '))
  }
}
