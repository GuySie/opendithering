// Checks the firmware 3.x encryption (SEC2, src/ble/opendisplay-sec2.ts)
// without hardware: `npm run check:sec2`.
//
// 1. The spec's test vectors (scripts/fixtures/sec2_vectors.json, from
//    py-opendisplay, the reference implementation): CMAC, CCM, the KDF, the
//    session handshake byte for byte, and sealed records.
// 2. The whole connect + upload path (identifyDevice, sendImage) against a
//    scripted fake device that follows SECURITY_V2.md's gating rules. The
//    fake is written from the spec, not from firmware code, so it shares
//    this client's reading of the spec: the physical device is the final check.
import { readFileSync } from 'node:fs'
import { inflate } from 'pako'
import {
  OdAuthError, type OdSession, aesCcmDecrypt, aesCcmEncrypt, aesCmac, decryptResponse, deriveSessionId, deriveSessionKey,
  encryptCommand, parseKeyInput,
} from '../src/ble/opendisplay-crypto'
import { OdClaimModeError, OdEncryptionRequiredError, OdLink } from '../src/ble/opendisplay-link'
import { identifyDevice, parseDeviceConfig, sendImage } from '../src/ble/opendisplay'
import {
  type Sec2Session, type Sec2Transport, sec2Authenticate, sec2Fragment, sec2Kdf, sec2Open, sec2Seal,
} from '../src/ble/opendisplay-sec2'

const vectors = JSON.parse(readFileSync(new URL('./fixtures/sec2_vectors.json', import.meta.url), 'utf8'))

const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], b => parseInt(b, 16))
const hex = (b: Uint8Array) => Array.from(b, v => v.toString(16).padStart(2, '0')).join('')
const cat = (...p: Uint8Array[]) => unhex(p.map(hex).join(''))
const ascii = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0))

let checks = 0
function eq(actual: Uint8Array | string | number | boolean | null, expected: typeof actual, what: string) {
  const a = actual instanceof Uint8Array ? hex(actual) : actual
  const e = expected instanceof Uint8Array ? hex(expected) : expected
  if (a !== e) throw new Error(`${what}: got ${a}, expected ${e}`)
  checks++
}
async function throws(fn: () => Promise<unknown>, test: (err: unknown) => boolean, what: string) {
  try {
    await fn()
  } catch (err) {
    if (!test(err)) throw new Error(`${what}: wrong error: ${err}`)
    checks++
    return
  }
  throw new Error(`${what}: did not throw`)
}

// ── 1. Vectors ────────────────────────────────────────────────────────────────

for (const v of vectors.cmac_rfc4493) eq(await aesCmac(unhex(v.key), unhex(v.msg)), unhex(v.mac), 'CMAC')

for (const v of vectors.ccm_m12_l2) {
  const sealed = await aesCcmEncrypt(unhex(v.key), unhex(v.nonce), unhex(v.aad), unhex(v.pt))
  eq(sealed, unhex(v.ct_tag), 'CCM encrypt')
  const opened = await aesCcmDecrypt(unhex(v.key), unhex(v.nonce), unhex(v.aad), sealed.subarray(0, sealed.length - 12), sealed.subarray(sealed.length - 12))
  eq(opened, unhex(v.pt), 'CCM decrypt')
}

for (const v of vectors.V1_kdf) eq(await sec2Kdf(unhex(v.k_in), v.label, unhex(v.context)), unhex(v.out), `KDF ${v.label}`)

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const
function importPrivate(d: Uint8Array, q: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: b64url(d), x: b64url(q.subarray(0, 32)), y: b64url(q.subarray(32)) },
    P256, false, ['deriveBits'])
}

// The handshake, with the vector's fixed ephemeral key and nonce: every
// frame we send must equal the vector's, and the session keys must match.
for (const v of vectors.V4_auth) {
  const sent: string[] = []
  const replies: Uint8Array[] = []
  const transport: Sec2Transport = {
    writeRaw: async () => { throw new Error('handshake fragments must be written with response') },
    writeWithResponse: async (data) => {
      sent.push(hex(data))
      const m = data[2] === 1 ? v.messages.HELLO : v.messages.FINISH
      if (data[3] & 0x80) replies.push(...m.d2h.map(unhex))
    },
    readFor: async () => replies.shift() ?? (() => { throw new Error('no reply queued') })(),
    discard: () => {},
  }
  const session = await sec2Authenticate(transport, unhex(v.inputs.k_dev), unhex(v.inputs.uid), {
    privateKey: await importPrivate(unhex(v.inputs.dc), unhex(v.Qc)),
    qc: unhex(v.Qc),
    nc: unhex(v.inputs.Nc),
  })
  eq(sent.join(' '), [...v.messages.HELLO.h2d, ...v.messages.FINISH.h2d].join(' '), `handshake frames (${v.inputs.origin})`)
  eq(session.kH2d, unhex(v.k_h2d), 'k_h2d')
  eq(session.kD2h, unhex(v.k_d2h), 'k_d2h')
  eq(session.timeoutS, v.inputs.session_timeout_s, 'session timeout')
}

const records = vectors.V5_records
const newSession = (): Sec2Session => ({
  kind: 'sec2', kH2d: unhex(records.k_h2d), kD2h: unhex(records.k_d2h), txCtr: 0, rxLast: 0, failures: 0, timeoutS: 3600, startedAt: 0,
})
for (const v of records.h2d) {
  const s = newSession()
  s.txCtr = v.ctr - 1
  eq(await sec2Seal(s, parseInt(v.cmd, 16), unhex(v.payload)), unhex(v.frame), `seal 0x${v.cmd} at counter ${v.ctr}`)
}
for (const v of records.d2h) {
  const s = newSession()
  s.rxLast = v.ctr - 1
  eq(await sec2Open(s, unhex(v.frame)), unhex(v.plaintext), `open ${v.name}`)
  eq(await sec2Open(s, unhex(v.frame)), null, `${v.name}: a repeated counter is dropped`)
}
for (const v of records.rejected_counters) {
  if (v.direction === 'd2h') eq(await sec2Open(newSession(), unhex(v.frame)), null, `counter ${v.ctr} rejected`)
}
{
  // A bad tag is dropped; the third one ends the session.
  const s = newSession()
  const bad = unhex(records.d2h[0].frame)
  bad[bad.length - 1] ^= 1
  eq(await sec2Open(s, bad), null, 'bad tag dropped')
  eq(await sec2Open(s, bad), null, 'bad tag dropped')
  await throws(() => sec2Open(s, bad), e => (e as Error).name === 'Sec2SessionLostError', 'third bad tag')
  // A frame sealed for the other direction doesn't open (reflection).
  eq(await sec2Open(newSession(), cat(Uint8Array.of(0xE5), unhex(records.h2d[0].frame).subarray(2))), null, 'reflected frame')
}

// Key input: the firmware 3 setup URL carries the device id, no key.
eq(parseKeyInput('https://opendisplay.org/l/?f=1&k=1&i=1a2b3c&t=3&v=3.0.0&b=16')?.deviceName ?? null, 'OD1A2B3C', 'setup URL device name')
eq(parseKeyInput('https://opendisplay.org/l/?f=1&k=1&i=1a2b3c&t=3')?.key ?? null, null, 'setup URL has no key')

// ── 2. A fake firmware 3.x device ─────────────────────────────────────────────

const KEY = unhex('000102030405060708090a0b0c0d0e0f')
const UID = unhex('00002468ace02468')
const W = 800, H = 480

/** A stored config as firmware 3 has it: drive data and FindMy before the display packet. */
function configBlob(): Uint8Array {
  const display = new Uint8Array(46)
  const d = new DataView(display.buffer)
  d.setUint16(2, 0x0042, true)
  d.setUint16(4, W, true)
  d.setUint16(6, H, true)
  display[21] = 4      // Spectra 6
  display[22] = 0x11   // streaming decompression + pipe write
  const packets = cat(
    Uint8Array.of(0, 0xAE, 5, 0), new Uint8Array(5).fill(0xAA),   // length-prefixed drive packet
    Uint8Array.of(0, 0x2D), new Uint8Array(128),                  // FindMy
    Uint8Array.of(0, 0x20), display,
    Uint8Array.of(0, 0x27), new Uint8Array(64),
    Uint8Array.of(1, 0xB1, 3, 0), new Uint8Array(3),
  )
  return cat(Uint8Array.of(packets.length & 0xFF, packets.length >> 8, 1), packets, Uint8Array.of(0, 0))
}

interface FakeOptions {
  /** Has a key. */
  claimed: boolean
  /** Firmware 2.x: the old handshake and envelope, to check that path still works. */
  v1?: boolean
  claimMode?: boolean
  needsMigration?: boolean
}

class FakeDevice {
  listeners: ((e: Event) => void)[] = []
  session: { kH2d: Uint8Array; kD2h: Uint8Array; tx: number; rxLast: number } | null = null
  pending: { expC: Uint8Array; tagD: Uint8Array; kH2d: Uint8Array; kD2h: Uint8Array } | null = null
  reassembly: { sub: number; fragMax: number; parts: Uint8Array[] } | null = null
  upload: { compressed: boolean; total: number; data: number[]; seqs: number; ackEvery: number } | null = null
  images: Uint8Array[] = []
  plaintextGated = 0   // gated commands that arrived unsealed on a claimed device
  hellos = 0
  v1Probes = 0
  v1Session: OdSession | null = null
  v1Nonce: Uint8Array | null = null
  constructor(readonly o: FakeOptions) {}

  // The characteristic an OdLink talks to.
  char = {
    addEventListener: (_: string, fn: (e: Event) => void) => { this.listeners.push(fn) },
    removeEventListener: () => {},
    properties: { writeWithoutResponse: true },
    service: { device: { name: 'OD123456', gatt: { connected: true }, addEventListener: () => {}, removeEventListener: () => {} } },
    writeValueWithoutResponse: (data: Uint8Array) => this.receive(data.slice()),
    writeValueWithResponse: (data: Uint8Array) => this.receive(data.slice()),
  } as unknown as BluetoothRemoteGATTCharacteristic

  private notify(frame: Uint8Array) {
    const value = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    setTimeout(() => this.listeners.forEach(fn => fn({ target: { value } } as unknown as Event)), 0)
  }

  private queue: Promise<void> = Promise.resolve()
  private receive(frame: Uint8Array): Promise<void> {
    this.queue = this.queue.then(() => this.handleFrame(frame))
    return Promise.resolve()
  }

  private async reply(frame: Uint8Array, sealed: boolean) {
    if (!sealed || !this.session) return this.notify(frame)
    const ctr = ++this.session.tx
    const nonce = new Uint8Array(13)
    nonce[0] = 0x44
    new DataView(nonce.buffer).setUint32(1, ctr, true)
    const body = await aesCcmEncrypt(this.session.kD2h, nonce, Uint8Array.of(2, 0xE5), frame)
    this.notify(cat(Uint8Array.of(0xE5), nonce.subarray(1, 5), body))
  }

  private async handleFrame(f: Uint8Array) {
    const lo = f[1]
    if (this.o.v1) return this.handleV1(f)
    if (lo === 0x43) return this.notify(Uint8Array.of(0, 0x43, 3, 3, 0, 0))
    if (lo === 0x50) { this.v1Probes++; return this.notify(Uint8Array.of(0, 0x50, this.o.claimed ? 0x05 : 0x03)) }
    if (lo === 0x54) {
      return this.notify(cat(Uint8Array.of(0, 0x54, 2, this.o.claimed ? 2 : 0, this.o.claimMode ? 1 : 0, 0, 0), UID,
        Uint8Array.of(0x10, 0x0E, 0x01, 0)))
    }
    if (lo === 0x56) return this.handshake(f)

    if (!this.o.claimed) {
      if (this.o.claimMode && lo !== 0x40) return this.notify(Uint8Array.of(0xFF, lo, 0xFD))
      for (const r of this.command(lo, f.subarray(2))) this.notify(r)
      return
    }
    if (!this.session) { this.plaintextGated++; return this.notify(Uint8Array.of(0, lo, 0xFE)) }
    const ctr = new DataView(f.buffer, f.byteOffset).getUint32(2, true)
    const nonce = new Uint8Array(13)
    nonce[0] = 0x48
    new DataView(nonce.buffer).setUint32(1, ctr, true)
    if (ctr <= this.session.rxLast - 256) return this.reply(Uint8Array.of(0xFF, lo, 0xF2), true)
    let payload: Uint8Array
    try {
      payload = await aesCcmDecrypt(this.session.kH2d, nonce, Uint8Array.of(2, f[0], lo), f.subarray(6, f.length - 12), f.subarray(f.length - 12))
    } catch {
      return this.reply(Uint8Array.of(0xFF, lo, 0xF3), true)
    }
    this.session.rxLast = Math.max(this.session.rxLast, ctr)
    for (const r of this.command(lo, payload)) await this.reply(r, true)
  }

  /** Firmware 2.x with a key: handshake 0x0050, then every command in the v1 envelope. */
  private async handleV1(f: Uint8Array) {
    const lo = f[1]
    const id = Uint8Array.of(0, 0, 0, 1)
    if (lo === 0x43) return this.notify(Uint8Array.of(0, 0x43, 2, 26, 0, 2))
    if (lo === 0x54 || lo === 0x56) return   // unknown to 2.x
    if (lo === 0x50 && f.length === 3) {
      this.v1Nonce = crypto.getRandomValues(new Uint8Array(16))
      return this.notify(cat(Uint8Array.of(0, 0x50, 0), this.v1Nonce, id))
    }
    if (lo === 0x50) {
      const clientNonce = f.subarray(2, 18), sn = this.v1Nonce!
      if (hex(await aesCmac(KEY, cat(sn, clientNonce, id))) !== hex(f.subarray(18, 34))) return this.notify(Uint8Array.of(0, 0x50, 1))
      const sessionKey = await deriveSessionKey(KEY, clientNonce, sn, id)
      this.v1Session = { kind: 'v1', sessionKey, sessionId: await deriveSessionId(sessionKey, clientNonce, sn), counter: 1 << 20, startedAt: 0 }
      return this.notify(cat(Uint8Array.of(0, 0x50, 0), await aesCmac(sessionKey, cat(sn, clientNonce, id))))
    }
    if (!this.v1Session || f.length < 31) return this.notify(Uint8Array.of(0, lo, 0xFE))
    const { payload } = await decryptResponse(this.v1Session, f)
    for (const r of this.command(lo, payload)) this.notify(await encryptCommand(this.v1Session, (r[0] << 8) | r[1], r.subarray(2)))
  }

  private async handshake(f: Uint8Array) {
    const sub = f[2], last = (f[3] & 0x80) !== 0
    if (!this.o.claimed) return this.notify(Uint8Array.of(0xFF, 0x56, sub, 0x06))
    if (!this.reassembly || this.reassembly.sub !== sub) this.reassembly = { sub, fragMax: 20, parts: [] }
    this.reassembly.parts.push(f.subarray(4))
    if (!last) return
    const body = cat(...this.reassembly.parts)
    const fragMax = sub === 1 ? body[1] : this.reassembly.fragMax
    this.reassembly = null
    const send = (b: Uint8Array) => sec2Fragment(0x56, sub, b, fragMax).forEach(fr => this.notify(fr))
    if (sub === 1) {
      this.hellos++
      this.session = null
      const qc = body.subarray(2, 66), nc = body.subarray(66, 82)
      const pair = await crypto.subtle.generateKey(P256, false, ['deriveBits'])
      const qd = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)).slice(1)
      const nd = crypto.getRandomValues(new Uint8Array(16))
      const peer = await crypto.subtle.importKey('raw', cat(Uint8Array.of(4), qc), P256, false, [])
      const z = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, pair.privateKey, 256))
      const dflags = 0x01
      const ta = cat(ascii('OD2/auth'), Uint8Array.of(2, dflags), UID, qc, qd, nc, nd)
      const prk = await aesCmac(await sec2Kdf(KEY, 'OD2/k-ext', UID), z)
      this.pending = {
        expC: await sec2Kdf(prk, 'OD2/auth-c', ta), tagD: await sec2Kdf(prk, 'OD2/auth-d', ta),
        kH2d: await sec2Kdf(prk, 'OD2/h2d', ta), kD2h: await sec2Kdf(prk, 'OD2/d2h', ta),
      }
      this.reassembly = { sub: 2, fragMax, parts: [] }
      return send(cat(Uint8Array.of(dflags), qd, nd))
    }
    const p = this.pending
    this.pending = null
    if (!p) return this.notify(Uint8Array.of(0xFF, 0x56, sub, 0x02))
    if (hex(body) !== hex(p.expC)) return this.notify(Uint8Array.of(0xFF, 0x56, sub, 0x07))
    this.session = { kH2d: p.kH2d, kD2h: p.kD2h, tx: 0, rxLast: 0 }
    send(cat(p.tagD, Uint8Array.of(0x10, 0x0E)))
  }

  private finishUpload(): Uint8Array[] {
    const u = this.upload!
    this.upload = null
    const bytes = Uint8Array.from(u.data)
    this.images.push(u.compressed ? inflate(bytes) : bytes)
    return [Uint8Array.of(0, 0x73)]
  }

  /** A gated command, already opened; returns the plaintext replies. */
  private command(lo: number, p: Uint8Array): Uint8Array[] {
    switch (lo) {
      case 0x40: {
        const blob = configBlob()
        const out: Uint8Array[] = []
        for (let off = 0, n = 0; off < blob.length; off += 100, n++) {
          const head = n === 0 ? Uint8Array.of(0, 0x40, 0, 0, blob.length & 0xFF, blob.length >> 8) : Uint8Array.of(0, 0x40, n, 0)
          out.push(cat(head, blob.subarray(off, off + 100)))
        }
        return out
      }
      case 0x70:
        if (this.o.needsMigration) return [Uint8Array.of(0xFF, 0x70, 0x08, 0)]
        this.upload = { compressed: p.length > 0, total: 0, data: Array.from(p.subarray(4)), seqs: 0, ackEvery: 1 }
        return [Uint8Array.of(0, 0x70)]
      case 0x71:
        this.upload!.data.push(...p)
        return [Uint8Array.of(0, 0x71)]
      case 0x72:
        return [Uint8Array.of(0, 0x72), ...this.finishUpload()]
      case 0x80: {
        if (this.o.needsMigration) return [Uint8Array.of(0xFF, 0x80, 0x08, 0)]
        const total = new DataView(p.buffer, p.byteOffset).getUint32(6, true)
        this.upload = { compressed: (p[1] & 1) !== 0, total, data: [], seqs: 0, ackEvery: p[3] }
        return [Uint8Array.of(0, 0x80, 1, p[2], p[3], 244, 0, 1)]
      }
      case 0x81: {
        const u = this.upload!
        const sack = () => Uint8Array.of(0, 0x81, (u.seqs - 1) & 0xFF, 0xFF, 0xFF, 0xFF, 0xFF)
        if (p[0] !== (u.seqs & 0xFF)) return [sack()]   // a duplicate (the sender's probe): ACK at once
        u.data.push(...p.subarray(1))
        u.seqs++
        if (!u.compressed && u.data.length >= u.total) return [sack(), Uint8Array.of(0, 0x82), ...this.finishUpload()]
        return u.seqs % u.ackEvery === 0 ? [sack()] : []
      }
      case 0x82:
        return [Uint8Array.of(0, 0x82), ...this.finishUpload()]
    }
    return []
  }
}

// Noise compresses badly, so compressed uploads still span many frames.
const image = Uint8Array.from({ length: W * H / 2 }, (_, i) => (Math.imul(i, 2654435761) >>> 13) % 7 * 17 & 0xFF)
const WRONG_KEY = unhex('ffffffffffffffffffffffffffffffff')

async function connect(o: FakeOptions, keys: Uint8Array[], sec2Uid: Uint8Array | null = null) {
  const device = new FakeDevice(o)
  const link = new OdLink(device.char)
  const conn = await identifyDevice(link, keys, { sec2Uid })
  return { device, link, info: conn.info, key: conn.key }
}

// The config parser gets past firmware 3's new packets.
{
  const c = parseDeviceConfig(configBlob())
  eq(c.display?.width ?? 0, W, 'config: display found behind length-prefixed and FindMy packets')
  eq(c.display?.transmissionModes ?? 0, 0x11, 'config: transmission modes')
}

// Claimed device, saved key wrong, typed key right: fast (PIPE_WRITE) upload, compressed.
{
  const { device, link, info, key } = await connect({ claimed: true }, [WRONG_KEY, KEY])
  eq(key, KEY, 'the right key is reported')
  eq(link.session?.kind ?? null, 'sec2', 'SEC2 session')
  eq(info.sec2Uid, UID, 'device identity kept for the key')
  eq(info.firmware?.major ?? 0, 3, 'firmware version (requested before the handshake, collected after)')
  eq(info.display?.width ?? 0, W, 'config read through the session')
  eq(device.v1Probes, 1, 'one 2.x handshake probe')
  eq(device.hellos, 2, 'one handshake per key')
  const stats = await sendImage(link, image, info)
  eq(stats.method.startsWith('pipe write, compressed'), true, `upload method (${stats.method})`)
  eq(device.images[0], image, 'image arrived intact (pipe, compressed)')
  eq(device.plaintextGated, 0, 'no gated command was sent unencrypted')

  // The device ends the session: the upload re-authenticates and sends again.
  device.session = null
  await sendImage(link, image, info)
  eq(device.images[1], image, 'image arrived after the session was renewed')
  eq(device.hellos, 3, 'one new handshake')
  eq(device.plaintextGated, 1, 'one command met the ended session (the device closes the link after a few)')
}

// Reconnect with the saved identity: straight to SEC2. Then the lock-step paths.
{
  const device = new FakeDevice({ claimed: true })
  const link = new OdLink(device.char)
  const first = await identifyDevice(link, [KEY], { sec2Uid: UID })
  const g = globalThis as { localStorage?: unknown }
  g.localStorage = { getItem: () => 'direct' }
  const s1 = await sendImage(link, image, first.info)
  eq(s1.method, 'compressed direct write', 'upload method')
  eq(device.images[0], image, 'image arrived intact (direct, compressed)')
  g.localStorage = { getItem: () => 'plain' }
  const s2 = await sendImage(link, image, first.info)
  eq(s2.method, 'direct write', 'upload method')
  eq(device.images[1], image, 'image arrived intact (direct)')
  delete g.localStorage
}

// Wrong key only; no key; an unclaimed device while a key is set.
await throws(() => connect({ claimed: true }, [WRONG_KEY]), e => e instanceof OdAuthError && e.reason === 'wrong-key', 'wrong key')
await throws(() => connect({ claimed: true }, []), e => e instanceof OdEncryptionRequiredError, 'no key on a claimed device')
await throws(() => connect({ claimed: false }, [KEY]), e => e instanceof OdAuthError && e.reason === 'not-configured', 'unclaimed device with a key set')

// Firmware 2.x with a key: the old handshake and envelope still work.
{
  const { device, link, info, key } = await connect({ claimed: true, v1: true }, [WRONG_KEY, KEY])
  eq(key, KEY, '2.x: the right key is reported')
  eq(link.session?.kind ?? null, 'v1', '2.x session')
  eq(info.sec2Uid, null, '2.x: no SEC2 identity')
  eq(info.firmware?.minor ?? 0, 26, '2.x: firmware version')
  const stats = await sendImage(link, image, info)
  eq(stats.method.startsWith('pipe write, compressed'), true, `2.x upload method (${stats.method})`)
  eq(device.images[0], image, '2.x: image arrived intact')
  device.v1Session = null
  await sendImage(link, image, info)
  eq(device.images[1], image, '2.x: image arrived after the session was renewed')
}
await throws(() => connect({ claimed: true, v1: true }, []), e => e instanceof OdEncryptionRequiredError, '2.x: no key')

// Unclaimed device: open, as on 2.x.
{
  const { device, link, info } = await connect({ claimed: false }, [])
  eq(link.session, null, 'no session on an unclaimed device')
  await sendImage(link, image, info)
  eq(device.images[0], image, 'image arrived intact (unclaimed)')
}

// Claim (setup) mode and a config without drive data give their own errors.
{
  const { link, info } = await connect({ claimed: false, claimMode: true }, [])
  await throws(() => sendImage(link, image, info), e => e instanceof OdClaimModeError, 'claim mode refusal')
}
for (const claimed of [false, true]) {
  const { link, info } = await connect({ claimed, needsMigration: true }, claimed ? [KEY] : [])
  await throws(() => sendImage(link, image, info), e => /drive data/.test((e as Error).message), 'needs-migration refusal')
}

console.log(`SEC2 checks passed (${checks})`)
process.exit(0)
