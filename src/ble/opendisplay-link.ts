import { type OdSession, decryptResponse, encryptCommand } from './opendisplay-crypto'
import {
  SEC2_H2D_OVERHEAD, type Sec2Session, isPlaintextOpcode, sec2AllowsPlaintext, sec2IsSealed, sec2Open, sec2Seal,
} from './opendisplay-sec2'

// Encrypted frames are at least cmd(2) + nonce(16) + len(1) + tag(12) bytes.
// Shorter frames are plaintext even during a session (e.g. the 2-byte
// direct-write ACKs and error frames).
const ENCRYPTED_MIN_LEN = 31
const RESP_FIRMWARE_VERSION = 0x43
const RESP_AUTHENTICATE = 0x50
const MAX_STASH = 8

export class OdTimeoutError extends Error {
  constructor(message = 'BLE notification timeout') {
    super(message)
    this.name = 'OdTimeoutError'
  }
}

/** The BLE link dropped while waiting for a reply. */
export class OdDisconnectedError extends Error {
  constructor(message = 'The device disconnected') {
    super(message)
    this.name = 'OdDisconnectedError'
  }
}

/** The device answered RESP_AUTH_REQUIRED: it has encryption on and there is no session. */
export class OdEncryptionRequiredError extends Error {
  constructor(message = 'This device uses encryption: enter its key (the opendisplay.org/l/… link from its QR code, or the 32-character hex key)') {
    super(message)
    this.name = 'OdEncryptionRequiredError'
  }
}

/**
 * Firmware 3.x refused a command because the device is in claim ("setup")
 * mode: freshly flashed or reset, or put there by two quick power-cycles. It
 * leaves that mode when it's claimed, or by itself after 10 minutes.
 */
export class OdClaimModeError extends Error {
  constructor() {
    super('The display is in setup mode and refuses uploads until setup ends. ' +
      'Finish (or skip) its setup in the OpenDisplay toolbox, or wait: it leaves setup mode by itself after 10 minutes.')
    this.name = 'OdClaimModeError'
  }
}

/** RESP_AUTH_REQUIRED during a session: the device ended it (its session timeout). */
export class OdSessionEndedError extends OdEncryptionRequiredError {
  constructor() {
    super('The device ended the encryption session')
    this.name = 'OdSessionEndedError'
  }
}

/**
 * One OpenDisplay BLE connection: the command characteristic plus a queue of
 * incoming notifications. A single persistent listener feeds the queue, so a
 * response that arrives before the caller starts reading isn't lost, and the
 * PIPE_WRITE sender can collect ACKs that arrive while it is still writing.
 */
export class OdLink {
  session: OdSession | Sec2Session | null = null
  /** The key the session was made with, to re-authenticate when the device ends it. */
  masterKey: Uint8Array | null = null
  /** Firmware 3.x (SEC2): the device identity the key is bound to. */
  sec2Uid: Uint8Array | null = null
  /** PIPE_WRITE was tried on this connection and the device didn't take it. */
  pipeUnavailable = false
  private queue: Uint8Array[] = []
  // Frames readFor set aside for another command. `opened`: came out of a
  // SEC2 sealed record (already plaintext, and authenticated).
  private stash: { frame: Uint8Array; opened: boolean }[] = []
  private waiter: { resolve: (frame: Uint8Array) => void; reject: (err: Error) => void } | null = null
  private writeWithoutResponseUnsupported = false
  /** The GATT link dropped; pending and later reads fail at once. */
  closed = false

  constructor(readonly char: BluetoothRemoteGATTCharacteristic) {
    char.addEventListener('characteristicvaluechanged', this.onValue)
    this.device.addEventListener('gattserverdisconnected', this.onDisconnect)
  }

  get device(): BluetoothDevice {
    return this.char.service.device
  }

  get connected(): boolean {
    return !this.closed && (this.device.gatt?.connected ?? false)
  }

  dispose(): void {
    this.char.removeEventListener('characteristicvaluechanged', this.onValue)
    this.device.removeEventListener('gattserverdisconnected', this.onDisconnect)
    this.onDisconnect()
    this.queue.length = 0
  }

  private onValue = (event: Event) => {
    const dv = (event.target as BluetoothRemoteGATTCharacteristic).value
    if (!dv) return
    const frame = new Uint8Array(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength))
    if (this.waiter) this.waiter.resolve(frame)
    else this.queue.push(frame)
  }

  private onDisconnect = () => {
    this.closed = true
    this.session = null  // the firmware drops its session with the link
    this.waiter?.reject(new OdDisconnectedError())
  }

  /** Discard notifications left over from a previous exchange. */
  drain(): void {
    this.queue.length = 0
    this.stash.length = 0
  }

  /** Drop frames already received that answer one of `echoes` (frame byte 1). */
  discard(echoes: number[]): void {
    const keep = (f: Uint8Array) => !(f.length >= 2 && echoes.includes(f[1]))
    this.queue = this.queue.filter(f => sec2IsSealed(f) || keep(f))
    this.stash = this.stash.filter(s => keep(s.frame))
  }

  /** Next notification exactly as received (no decryption). */
  readRaw(timeoutMs: number): Promise<Uint8Array> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    if (this.closed) return Promise.reject(new OdDisconnectedError())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new OdTimeoutError())
      }, timeoutMs)
      const settle = () => {
        clearTimeout(timer)
        this.waiter = null
      }
      this.waiter = {
        resolve: (frame) => { settle(); resolve(frame) },
        reject: (err) => { settle(); reject(err) },
      }
    })
  }

  /**
   * Next notification that answers one of `echoes` (the low byte of the
   * command, frame byte 1), as a plaintext [status][echo][data...] frame.
   *
   * The queue has no request/response correlation, so frames for other
   * commands are set aside (a few, newest kept) for a later readFor of their
   * own: a reply that arrived after its read timed out isn't taken as the
   * answer to the next command, and a request sent ahead (the firmware
   * version during auth) can be collected later. `timeoutMs` bounds the whole
   * wait.
   *
   * Firmware 2.x session (v1): frames are decrypted, except the
   * firmware-version and auth replies, which the firmware always sends in
   * plaintext (and `plain` reads, which never decrypt). Byte 1 is the echo in
   * the encrypted envelope too, so frames are matched before decrypting.
   *
   * Firmware 3.x session (SEC2): a sealed frame is [0xE5][counter]…, with
   * the echo inside, so every frame is opened as it is taken off the queue.
   * Unsealed frames are only accepted for the few always-plaintext opcodes
   * and for "session gone"; anything else is dropped (SECURITY_V2 § 9.5).
   */
  async readFor(echoes: number[], timeoutMs: number, plain = false): Promise<Uint8Array> {
    const matches = (f: Uint8Array) => f.length >= 2 && echoes.includes(f[1])
    const stashed = this.stash.findIndex(s => matches(s.frame))
    if (stashed >= 0) {
      const s = this.stash.splice(stashed, 1)[0]
      return this.accept(s.frame, plain, s.opened)
    }
    const deadline = performance.now() + timeoutMs
    for (;;) {
      const left = deadline - performance.now()
      if (left <= 0) throw new OdTimeoutError()
      const raw = await this.readRaw(left)
      let frame = raw
      let opened = false
      if (this.session?.kind === 'sec2') {
        if (sec2IsSealed(raw)) {
          const f = await sec2Open(this.session, raw)
          if (!f) {
            console.warn('OpenDisplay: dropped a sealed frame (repeated counter or failed integrity check)')
            continue
          }
          frame = f
          opened = true
        } else if (!sec2AllowsPlaintext(raw)) {
          console.warn(`OpenDisplay: dropped an unencrypted frame during an encrypted session: ${hex(raw)}`)
          continue
        }
      }
      if (matches(frame)) return this.accept(frame, plain, opened)
      console.debug(`OpenDisplay: setting aside frame ${hex(frame)} (waiting for a reply to 0x${echoes.map(e => e.toString(16)).join('/0x')})`)
      this.stash.push({ frame, opened })
      if (this.stash.length > MAX_STASH) this.stash.shift()
    }
  }

  private async accept(raw: Uint8Array, plain: boolean, opened: boolean): Promise<Uint8Array> {
    if (opened) {
      // Refusals that travel inside a sealed frame: [0xFF][cmd_lo][code].
      if (raw.length === 3 && raw[0] === 0xFF) {
        if (raw[2] === 0xFD) throw new OdClaimModeError()
        if (raw[2] === 0xFE) throw new Error('The device refused a frame as too long')
        if (raw[2] >= 0xF1 && raw[2] <= 0xF3) {
          throw new Error(`Device rejected an encrypted command (${['malformed record', 'repeated counter', 'integrity check failed'][raw[2] - 0xF1]})`)
        }
      }
      return raw
    }
    const f = await this.decode(raw, plain)
    if ((f.length === 2 && f[0] === 0xFE) || (f.length === 3 && f[2] === 0xFE)) {
      throw this.session ? new OdSessionEndedError() : new OdEncryptionRequiredError()
    }
    if (f.length === 3 && f[0] === 0xFF && f[2] === 0xFD) throw new OdClaimModeError()
    if (f.length === 3 && f[2] === 0xFF) {
      throw new Error('Device rejected an encrypted command (integrity check failed)')
    }
    return f
  }

  private async decode(raw: Uint8Array, plain: boolean): Promise<Uint8Array> {
    const alwaysPlain = raw.length >= 2 && (raw[1] === RESP_FIRMWARE_VERSION || raw[1] === RESP_AUTHENTICATE)
    if (plain || this.session?.kind !== 'v1' || raw.length < ENCRYPTED_MIN_LEN || alwaysPlain) return raw
    const { cmd, payload } = await decryptResponse(this.session, raw)
    const frame = new Uint8Array(2 + payload.length)
    frame[0] = cmd >> 8
    frame[1] = cmd & 0xFF
    frame.set(payload, 2)
    return frame
  }

  /** Write bytes as-is. Prefers write-without-response for throughput. */
  async writeRaw(data: Uint8Array): Promise<void> {
    const bytes = data as Uint8Array<ArrayBuffer>
    if (!this.writeWithoutResponseUnsupported && this.char.properties.writeWithoutResponse !== false) {
      try {
        await this.char.writeValueWithoutResponse(bytes)
        return
      } catch (err) {
        // Some engines/characteristics only support write-with-response; fall
        // back once and remember. Other errors (e.g. NetworkError) propagate.
        if (!(err instanceof DOMException && err.name === 'NotSupportedError')) throw err
        this.writeWithoutResponseUnsupported = true
      }
    }
    await this.char.writeValueWithResponse(bytes)
  }

  /** Write bytes as-is with a write response (the SEC2 handshake's flow control). */
  async writeWithResponse(data: Uint8Array): Promise<void> {
    await this.char.writeValueWithResponse(data as Uint8Array<ArrayBuffer>)
  }

  /**
   * Bytes a command frame takes besides its payload: the opcode, plus the
   * encryption envelope during a session.
   */
  get frameOverhead(): number {
    if (!this.session) return 2
    return this.session.kind === 'sec2' ? SEC2_H2D_OVERHEAD : ENCRYPTED_MIN_LEN
  }

  /**
   * Send a command: [cmd_hi][cmd_lo][payload...]. Encrypted when a session is
   * active (except SEC2's always-plaintext opcodes); every call takes a fresh
   * nonce or counter, so a PIPE_WRITE retransmission is a new frame as far as
   * the firmware's replay window is concerned.
   */
  async send(cmd: number, payload: Uint8Array = new Uint8Array(0)): Promise<void> {
    if (this.session?.kind === 'v1') {
      await this.writeRaw(await encryptCommand(this.session, cmd, payload))
      return
    }
    if (this.session?.kind === 'sec2' && !isPlaintextOpcode(cmd)) {
      await this.writeRaw(await sec2Seal(this.session, cmd, payload))
      return
    }
    const frame = new Uint8Array(2 + payload.length)
    frame[0] = cmd >> 8
    frame[1] = cmd & 0xFF
    frame.set(payload, 2)
    await this.writeRaw(frame)
  }
}

/** True if `frame` is a success response to `cmd` ([0x00|0x80][cmd_lo]). */
export function isAck(frame: Uint8Array, cmd: number): boolean {
  return frame.length >= 2 && (frame[0] === 0x00 || frame[0] === 0x80) && frame[1] === (cmd & 0xFF)
}

/** True if `frame` is a NACK for `cmd` ([0xFF][cmd_lo]...). */
export function isNack(frame: Uint8Array, cmd: number): boolean {
  return frame.length >= 2 && frame[0] === 0xFF && frame[1] === (cmd & 0xFF)
}

export function hex(frame: Uint8Array, max = 8): string {
  return Array.from(frame.slice(0, max), b => b.toString(16).padStart(2, '0')).join(' ')
}
