/**
 * OpenDisplay "SEC2": the encryption of firmware 3.x (Firmware_Unified),
 * which replaced the 2.x scheme in opendisplay-crypto.ts. Follows
 * Firmware_Unified docs/SECURITY_V2.md (revision 5) and py-opendisplay's
 * sec2/ module, and reproduces their test vectors (scripts/sec2-check.mts).
 *
 * Only what an upload client needs: the security status, the session
 * handshake (CMD_SEC_AUTH) and the sealed records. Claiming a device and
 * rotating its key are left to the OpenDisplay toolbox.
 *
 * Implemented exactly as the spec says; don't "simplify" the key derivation.
 */
import { OdAuthError, aesCcmDecrypt, aesCcmEncrypt, aesCmac } from './opendisplay-crypto'

const CMD_SEC_STATUS = 0x0054
const CMD_SEC_AUTH = 0x0056
const SUB_HELLO = 0x01
const SUB_FINISH = 0x02
const VERSION = 0x02
const SEALED_D2H = 0xE5
const CTR_MAX = 0xFFFFFFFE
const D2H_OVERHEAD = 1 + 4 + 12   // 0xE5, counter, tag
const MAX_FAILURES = 3
const FRAG_HEAD = 4               // [0x00][cmd_lo][sub][frag]
const FRAG_LAST = 0x80
// Web Bluetooth doesn't tell us the MTU, and the spec says a client that
// doesn't know it must declare 20 (whole fragment frames of 20 bytes).
const FRAG_MAX = 20
// The device should answer a handshake step within 2 s; the spec's client
// timeout is 10 s. Devices that idle between commands can take longer for
// the first one, so the status read gets the usual connect timeout.
const TIMEOUT_HANDSHAKE = 10_000
const TIMEOUT_STATUS = 30_000

/** H->D sealed frame overhead: opcode (2) + counter (4) + tag (12). */
export const SEC2_H2D_OVERHEAD = 2 + 4 + 12

// Opcodes that are always sent and answered in plaintext, even inside a
// session (§ 6 rule 1). All have a zero high byte.
const PLAINTEXT_SET = new Set([0x43, 0x44, 0x46, 0x50, 0x54, 0x55, 0x56])

export function isPlaintextOpcode(cmd: number): boolean {
  return (cmd >> 8) === 0 && PLAINTEXT_SET.has(cmd & 0xFF)
}

/** A firmware 3.x session: one AES-CCM key and counter per direction. */
export interface Sec2Session {
  kind: 'sec2'
  kH2d: Uint8Array
  kD2h: Uint8Array
  txCtr: number
  rxLast: number
  /** Sealed device frames that failed their tag; the third ends the session. */
  failures: number
  /** The session's lifetime as the device reported it (absolute, from the handshake). */
  timeoutS: number
  /** performance.now() when the handshake finished. */
  startedAt: number
}

/** What the handshake needs from the link (an OdLink satisfies it). */
export interface Sec2Transport {
  writeRaw(data: Uint8Array): Promise<void>
  writeWithResponse(data: Uint8Array): Promise<void>
  readFor(echoes: number[], timeoutMs: number, plain?: boolean): Promise<Uint8Array>
  /** Drop frames already received for these echoes (a stale handshake's). */
  discard(echoes: number[]): void
}

// ── Key derivation (§ 2.1) ────────────────────────────────────────────────────

const ascii = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0))

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

/** KDF(K_in, Label, Context) = CMAC(K_in, 0x01 || Label || 0x00 || Context || 0x00 0x80). */
export function sec2Kdf(kIn: Uint8Array, label: string, context: Uint8Array): Promise<Uint8Array> {
  return aesCmac(kIn, concat(Uint8Array.of(0x01), ascii(label), Uint8Array.of(0x00), context, Uint8Array.of(0x00, 0x80)))
}

function ctEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

// ── Sealed records (§ 9.4) ────────────────────────────────────────────────────

function recordNonce(dir: number, ctr: number): Uint8Array {
  const n = new Uint8Array(13)
  n[0] = dir
  new DataView(n.buffer).setUint32(1, ctr, true)
  return n
}

const DIR_H2D = 0x48  // 'H'
const DIR_D2H = 0x44  // 'D'

/**
 * Seal a command: [cmd_hi][cmd_lo][ctr:4 LE][ciphertext][tag:12]. Every call
 * takes a new counter, so a retransmission is never a replay.
 */
export async function sec2Seal(session: Sec2Session, cmd: number, payload: Uint8Array): Promise<Uint8Array> {
  if (session.txCtr >= CTR_MAX) throw new Error('SEC2 counter exhausted: reconnect')
  const ctr = ++session.txCtr
  const hi = cmd >> 8, lo = cmd & 0xFF
  const body = await aesCcmEncrypt(session.kH2d, recordNonce(DIR_H2D, ctr), Uint8Array.of(VERSION, hi, lo), payload)
  const out = new Uint8Array(6 + body.length)
  out[0] = hi
  out[1] = lo
  new DataView(out.buffer).setUint32(2, ctr, true)
  out.set(body, 6)
  return out
}

export function sec2IsSealed(raw: Uint8Array): boolean {
  return raw.length >= D2H_OVERHEAD && raw[0] === SEALED_D2H
}

/** Three sealed frames from the device failed their integrity check. */
export class Sec2SessionLostError extends Error {
  constructor() {
    super('Three encrypted frames from the device failed their integrity check')
    this.name = 'Sec2SessionLostError'
  }
}

/**
 * Open a sealed device frame [0xE5][ctr:4 LE][ciphertext][tag:12] into the
 * plaintext response frame. Returns null for a frame to discard: a counter
 * that isn't greater than the last accepted one, or a bad tag (the third
 * bad tag throws instead).
 */
export async function sec2Open(session: Sec2Session, raw: Uint8Array): Promise<Uint8Array | null> {
  const ctr = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(1, true)
  if (ctr <= session.rxLast || ctr > CTR_MAX) return null
  const body = raw.subarray(5)
  let plain: Uint8Array
  try {
    plain = await aesCcmDecrypt(session.kD2h, recordNonce(DIR_D2H, ctr), Uint8Array.of(VERSION, SEALED_D2H),
      body.subarray(0, body.length - 12), body.subarray(body.length - 12))
  } catch {
    if (++session.failures >= MAX_FAILURES) throw new Sec2SessionLostError()
    return null
  }
  session.rxLast = ctr
  return plain
}

/**
 * Whether an unsealed frame may be accepted while a session is live (§ 9.5
 * client rules 2-4): the "session gone" frame [00][cmd_lo][FE], and answers
 * to plaintext-set opcodes (SEC errors included). Anything else is discarded.
 */
export function sec2AllowsPlaintext(raw: Uint8Array): boolean {
  if (raw.length < 2) return false
  if (raw.length === 3 && raw[0] === 0x00 && raw[2] === 0xFE) return true
  return (raw[0] === 0x00 || raw[0] === 0xFF) && PLAINTEXT_SET.has(raw[1])
}

// ── Security status (§ 5.1) ───────────────────────────────────────────────────

export const SEC_STATE_UNCLAIMED = 0
export const SEC_STATE_CLAIM_PENDING = 1
export const SEC_STATE_CLAIMED = 2
export const SEC_STATE_LOCKED = 3

export interface Sec2Status {
  state: number
  /** In claim ("setup") mode: uploads are refused until it ends. */
  claimMode: boolean
  /** 8-byte device identity; every key is bound to it. */
  uid: Uint8Array
  timeoutS: number
  /** The device key was carried over from firmware 2.x. */
  keyLegacy: boolean
}

/** Read CMD_SEC_STATUS (plaintext, always allowed). Unauthenticated, so advisory. */
export async function sec2ReadStatus(t: Sec2Transport): Promise<Sec2Status> {
  t.discard([CMD_SEC_STATUS & 0xFF])
  await t.writeRaw(Uint8Array.of(0x00, CMD_SEC_STATUS & 0xFF))
  // [0x00][0x54][sec_ver][state][flags][window_s:2][uid:8][timeout_s:2][dflags][renders_left]
  const f = await t.readFor([CMD_SEC_STATUS & 0xFF], TIMEOUT_STATUS, true)
  if (f.length < 19 || f[0] !== 0x00) throw new Error(`Unexpected security status reply (${f.length} bytes)`)
  return {
    state: f[3],
    claimMode: (f[4] & 0x01) !== 0,
    uid: f.slice(7, 15),
    timeoutS: f[15] | (f[16] << 8),
    keyLegacy: (f[17] & 0x04) !== 0,
  }
}

// ── Handshake fragments (§ 3.3) ───────────────────────────────────────────────

/** The deterministic split: every non-LAST fragment carries fragMax − 4 bytes. */
export function sec2Fragment(cmdLo: number, sub: number, body: Uint8Array, fragMax: number): Uint8Array[] {
  const chunk = fragMax - FRAG_HEAD
  const count = Math.max(1, Math.ceil(body.length / chunk))
  const out: Uint8Array[] = []
  for (let i = 0; i < count; i++) {
    const data = body.subarray(i * chunk, (i + 1) * chunk)
    const frame = new Uint8Array(FRAG_HEAD + data.length)
    frame[1] = cmdLo
    frame[2] = sub
    frame[3] = i | (i === count - 1 ? FRAG_LAST : 0)
    frame.set(data, FRAG_HEAD)
    out.push(frame)
  }
  return out
}

// SEC error byte of a 4-byte [0xFF][cmd_lo][sub][err] (§ 3.2)
const SEC_ERR_RATE_LIMITED = 0x03
const SEC_ERR_NOT_CLAIMED = 0x06
const SEC_ERR_AUTH_FAILED = 0x07
const SEC_ERR_BUSY = 0x0C
const SEC_ERR_LOCKED = 0x0E
const SEC_ERR_NAMES: Record<number, string> = {
  0x01: 'malformed', 0x02: 'bad state', 0x04: 'not in claim mode', 0x05: 'already claimed', 0x08: 'expired',
  0x09: 'bad point', 0x0A: 'crypto error', 0x0B: 'storage error', 0x0D: 'attempts exhausted', 0x0F: 'wrong transport',
}

function secError(err: number): OdAuthError {
  switch (err) {
    case SEC_ERR_AUTH_FAILED: return new OdAuthError('Wrong encryption key for this device', 'wrong-key')
    case SEC_ERR_NOT_CLAIMED: return new OdAuthError('The device has no encryption set up', 'not-configured')
    case SEC_ERR_RATE_LIMITED: return new OdAuthError('Too many key attempts: wait a minute, then try again', 'rate-limit')
    case SEC_ERR_BUSY: return new OdAuthError('The device is busy (refreshing its display); try again in a moment', 'busy')
    case SEC_ERR_LOCKED: return new OdAuthError('The device\'s key record is damaged ("locked"): it needs a factory reset', 'locked')
    default: return new OdAuthError(`The device refused the handshake (${SEC_ERR_NAMES[err] ?? `error 0x${err.toString(16).padStart(2, '0')}`})`)
  }
}

async function sendMessage(t: Sec2Transport, sub: number, body: Uint8Array): Promise<void> {
  // The device sends nothing for a non-LAST fragment: the write response is
  // the flow control.
  for (const frame of sec2Fragment(CMD_SEC_AUTH & 0xFF, sub, body, FRAG_MAX)) await t.writeWithResponse(frame)
}

/** Reassemble one handshake reply of a fixed body length. */
async function receiveMessage(t: Sec2Transport, sub: number, bodyLen: number): Promise<Uint8Array> {
  const body = new Uint8Array(bodyLen)
  let got = 0
  for (let next = 0; ; next++) {
    const f = await t.readFor([CMD_SEC_AUTH & 0xFF], TIMEOUT_HANDSHAKE, true)
    if (f.length === 4 && f[0] === 0xFF) throw secError(f[3])
    if (f.length < FRAG_HEAD || f[0] !== 0x00) throw new Error('Malformed handshake reply')
    const index = f[3] & 0x7F, last = (f[3] & FRAG_LAST) !== 0, data = f.subarray(FRAG_HEAD)
    if (f[2] !== sub || index !== next || got + data.length > bodyLen) throw new Error('Handshake reply out of order')
    body.set(data, got)
    got += data.length
    if (last) {
      if (got !== bodyLen) throw new Error(`Handshake reply is ${got} bytes, expected ${bodyLen}`)
      return body
    }
  }
}

// ── Session handshake (§ 9.2, § 9.3) ──────────────────────────────────────────

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const

/** Fixed ephemeral key and nonce, so tests can replay the spec's vectors. */
export interface Sec2TestInputs {
  privateKey: CryptoKey
  /** The matching public key, 64 bytes X || Y. */
  qc: Uint8Array
  nc: Uint8Array
}

/**
 * Open a session with a claimed device: SEC_AUTH HELLO, then FINISH. Both
 * sides prove they know the device key, mixed with a fresh P-256 exchange
 * (forward secrecy). `uid` is the device identity the key belongs to.
 * Throws OdAuthError when the device refuses, or fails its own proof.
 */
export async function sec2Authenticate(
  t: Sec2Transport,
  kDev: Uint8Array,
  uid: Uint8Array,
  test?: Sec2TestInputs
): Promise<Sec2Session> {
  if (uid.length !== 8) throw new Error('SEC2 uid must be 8 bytes')
  t.discard([CMD_SEC_AUTH & 0xFF])

  let privateKey: CryptoKey, qc: Uint8Array
  if (test) {
    ({ privateKey, qc } = test)
  } else {
    const pair = await crypto.subtle.generateKey(P256, false, ['deriveBits'])
    privateKey = pair.privateKey
    qc = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)).slice(1)  // drop the 0x04 prefix
  }
  const nc = test?.nc ?? crypto.getRandomValues(new Uint8Array(16))

  await sendMessage(t, SUB_HELLO, concat(Uint8Array.of(VERSION, FRAG_MAX), qc, nc))
  const hello = await receiveMessage(t, SUB_HELLO, 81)  // [dflags][Qd:64][Nd:16]
  const dflags = hello[0], qd = hello.slice(1, 65), nd = hello.slice(65, 81)

  // Importing the point validates it (it must be on the curve).
  let z: Uint8Array
  try {
    const peer = await crypto.subtle.importKey('raw', concat(Uint8Array.of(0x04), qd) as Uint8Array<ArrayBuffer>, P256, false, [])
    z = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256))
  } catch {
    throw new OdAuthError('The device sent an invalid key-exchange value', 'proof')
  }

  const ta = concat(ascii('OD2/auth'), Uint8Array.of(VERSION, dflags), uid, qc, qd, nc, nd)  // 178 bytes
  const kExt = await sec2Kdf(kDev, 'OD2/k-ext', uid)
  const prk = await aesCmac(kExt, z)

  await sendMessage(t, SUB_FINISH, await sec2Kdf(prk, 'OD2/auth-c', ta))
  const finish = await receiveMessage(t, SUB_FINISH, 18)  // [tag_d:16][timeout_s:2 LE]
  if (!ctEqual(finish.subarray(0, 16), await sec2Kdf(prk, 'OD2/auth-d', ta))) {
    throw new OdAuthError('The device failed to prove it has the same key (wrong device, or something impersonating it)', 'proof')
  }

  return {
    kind: 'sec2',
    kH2d: await sec2Kdf(prk, 'OD2/h2d', ta),
    kD2h: await sec2Kdf(prk, 'OD2/d2h', ta),
    txCtr: 0,
    rxLast: 0,
    failures: 0,
    timeoutS: finish[16] | (finish[17] << 8),
    startedAt: performance.now(),
  }
}
