import { personalAssignments } from '../orders/workshop-queue.js'
import { TLSSocket } from 'node:tls'
import type { Server } from 'node:https'
import type { Pool } from 'pg'
import { WebSocket, WebSocketServer } from 'ws'
import { qualityRevisions } from '../inventory.js'
import { hashSecret, transaction } from '../db.js'
import { activeDevices, bearerSecret } from '../identity/session-read.js'

type Peer = {
  org: string; author: string; device: string; receiptPending: boolean
  assignments: string | undefined; quality: string | undefined; socket: WebSocket; hash: Buffer; revision: string; epoch: string | null; alive: boolean
}

export function registerSignals(server: Server, db: Pool) {
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 64, perMessageDeflate: false })
  const peers = new Map<string, Peer>()
  function snapshot(hashes: Buffer[]) {
    return transaction(db, async tx => {
      const devices = await activeDevices(tx, hashes)
      const revisions = await qualityRevisions(tx, devices)
      const assignments = await personalAssignments(tx, devices)
      return devices.map(device => ({
        ...device, quality: revisions.get(device.id), assignments: assignments.get(device.id)?.join(),
      }))
    }, 'read-only')
  }
  let pending = 0
  let stopping = false
  server.on('upgrade', async (request, socket, head) => {
    if (!(socket instanceof TLSSocket) || !socket.encrypted) { socket.destroy(); return }
    socket.on('error', () => socket.destroy())
    socket.setTimeout(10000, () => socket.destroy())
    const reject = (status: string) => { socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n') }
    const token = bearerSecret(request.headers.authorization)
    if (request.url !== '/api/v1/sync/signals' || request.method !== 'GET' || request.headers.origin ||
        request.headers['sec-websocket-protocol'] || !token) return reject('401 Unauthorized')
    if (stopping || pending >= 16 || peers.size >= 128) return reject('503 Service Unavailable')
    pending++
    try {
      const hash = hashSecret(token)
      const [access] = await snapshot([hash])
      if (!access) return reject('401 Unauthorized')
      if (stopping || peers.size >= 128) return reject('503 Service Unavailable')
      if (peers.has(access.id)) return reject('409 Conflict')
      socket.setTimeout(0)
      wss.handleUpgrade(request, socket, head, ws => {
        const peer = {
          org: access.org_id, author: access.employee_id, device: access.device_id!, receiptPending: false,
          assignments: access.assignments, socket: ws, hash, quality: access.quality, revision: access.access_revision, epoch: access.approval_epoch, alive: true,
        }
        peers.set(access.id, peer)
        ws.on('close', () => peers.delete(access.id))
        ws.on('error', () => ws.terminate())
        ws.on('message', () => ws.terminate())
        ws.on('pong', () => { peer.alive = true })
      })
    } catch {
      socket.destroy()
    } finally {
      pending--
    }
  })

  // Recheck the same committed permission revision used by the critical cursor.
  // One snapshot per process, no per-socket database connections or event history.
  async function check() {
    const batch = [...peers].map(([id, peer]) => {
      // Only flush hints queued before this access check.
      const receipt = peer.receiptPending
      peer.receiptPending = false
      return { id, peer, receipt }
    })
    const rows = await snapshot(batch.map(({ peer }) => peer.hash))
    const current = new Map(rows.map(row => [row.id, row]))
    for (const { id, peer, receipt } of batch) {
      if (peers.get(id) !== peer || peer.socket.readyState !== WebSocket.OPEN) continue
      const access = current.get(id)
      if (!access || access.org_id !== peer.org || access.employee_id !== peer.author || access.device_id !== peer.device ||
          access.approval_epoch !== peer.epoch || peer.socket.bufferedAmount) {
        peer.socket.terminate()
      } else if (access.access_revision !== peer.revision || access.quality !== peer.quality || access.assignments !== peer.assignments) {
        peer.assignments = access.assignments
        peer.quality = access.quality
        peer.revision = access.access_revision
        peer.socket.send('critical')
      } else if (receipt) {
        peer.socket.send('receipt')
      }
    }
  }

  let checking: Promise<void> | undefined
  const timer = setInterval(() => {
    if (!peers.size || checking) return
    checking = check().catch(() => {
      for (const { socket } of peers.values()) socket.terminate()
    }).finally(() => { checking = undefined })
  }, 2000).unref()
  const heartbeat = setInterval(() => {
    for (const peer of peers.values()) {
      if (!peer.alive) peer.socket.terminate()
      else {
        peer.alive = false
        peer.socket.ping()
      }
    }
  }, 30000).unref()
  function receiptChanged(org: string, author: string, device: string, epoch: string, revision: string) {
    for (const peer of peers.values()) {
      if (peer.org === org && peer.author === author && peer.device === device &&
          peer.epoch === epoch && peer.revision === revision) peer.receiptPending = true
    }
  }

  async function close() {
    stopping = true
    clearInterval(timer)
    clearInterval(heartbeat)
    for (const { socket } of peers.values()) socket.terminate()
    wss.close()
    await checking
  }
  return { close, receiptChanged }
}
