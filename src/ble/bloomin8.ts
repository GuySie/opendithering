// Send a pre-dithered image to a Bloomin8 frame: wake it over Bluetooth, read its IP address
// over the same connection, then upload over its local HTTP API. The Bluetooth protocol comes
// from the code of https://github.com/balloob/bloomin8-home-assistant (bluetooth_client.py).
//
// The app runs on HTTPS and the frame only speaks plain HTTP. Chrome and Edge (142+) allow that
// for an address written as a private IP, after asking the user for local network access.

const WAKE_SERVICE = 0xf000
const WAKE_CHAR = 0xf001
const DATA_SERVICE = 0xfff0
const NOTIFY_CHAR = 0xfff1
const COMMAND_CHAR = 0xfff2
const MANUFACTURER_ID = 0x013f

const BLE_TIMEOUT_MS = 20_000
const IP_TIMEOUT_MS = 25_000
const ONLINE_TIMEOUT_MS = 40_000
const PROMPT_TIMEOUT_MS = 90_000
const UPLOAD_TIMEOUT_MS = 120_000

export interface Bloomin8Frame {
  device: BluetoothDevice
  /** Last address the frame reported over Bluetooth. */
  ip: string | null
}

export type Bloomin8Step = 'checking' | 'waking' | 'wifi' | 'sending'

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

/** Browser chooser, needs a click. Frames advertise "BATT" after six variable bytes. */
export async function requestFrame(): Promise<Bloomin8Frame> {
  const device = await navigator.bluetooth.requestDevice({
    filters: [{
      manufacturerData: [{
        companyIdentifier: MANUFACTURER_ID,
        dataPrefix: new Uint8Array([0, 0, 0, 0, 0, 0, 0x42, 0x41, 0x54, 0x54]),
        mask: new Uint8Array([0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]),
      }],
    }],
    optionalServices: [WAKE_SERVICE, DATA_SERVICE],
  })
  return { device, ip: null }
}

/** RFC 1918 only: the browser refuses plain HTTP to anything else, and the image shouldn't leave the LAN. */
export function isPrivateIp(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const [a, b, c, d] = m.slice(1).map(Number)
  if (a > 255 || b > 255 || c > 255 || d > 255) return false
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** Press the frame's wake "button", then ask for its IP address until Wi-Fi is up. */
async function wakeAndReadIp(device: BluetoothDevice): Promise<string> {
  const gatt = device.gatt
  if (!gatt) throw new Error('This Bluetooth device can’t be connected to.')
  try {
    const { wake, notify, command } = await withTimeout((async () => {
      await gatt.connect()
      const wake = await (await gatt.getPrimaryService(WAKE_SERVICE)).getCharacteristic(WAKE_CHAR)
      const data = await gatt.getPrimaryService(DATA_SERVICE)
      return { wake, notify: await data.getCharacteristic(NOTIFY_CHAR), command: await data.getCharacteristic(COMMAND_CHAR) }
    })(), BLE_TIMEOUT_MS, 'Couldn’t connect to the frame over Bluetooth. Is it in range?')

    await wake.writeValueWithoutResponse(new Uint8Array([1]))
    await wake.writeValueWithoutResponse(new Uint8Array([0]))
    return await readIp(notify, command)
  } finally {
    gatt.disconnect()
  }
}

async function readIp(notify: BluetoothRemoteGATTCharacteristic, command: BluetoothRemoteGATTCharacteristic): Promise<string> {
  // Replies are JSON lines ending in \r\n, split over several notifications
  let buffer = ''
  let ip: string | null = null
  const decoder = new TextDecoder()
  const onData = () => {
    if (notify.value) buffer += decoder.decode(notify.value, { stream: true })
    const lines = buffer.split('\r\n')
    buffer = lines.pop() ?? ''
    if (buffer.length > 8192) buffer = ''
    for (const line of lines) {
      try {
        const message = JSON.parse(line)
        const sip: unknown = message?.msg === 'greet' ? message.data?.sip : undefined
        if (typeof sip === 'string' && sip !== '0.0.0.0') ip = sip
      } catch { /* not a complete JSON line */ }
    }
  }
  notify.addEventListener('characteristicvaluechanged', onData)
  try {
    await withTimeout(notify.startNotifications(), BLE_TIMEOUT_MS, 'The frame didn’t answer over Bluetooth.')
    const request = new TextEncoder().encode('{"cmd":"getInfo"}\r\n')
    const deadline = Date.now() + IP_TIMEOUT_MS
    while (Date.now() < deadline) {
      await command.writeValueWithoutResponse(request)
      for (let i = 0; i < 10 && !ip; i++) await sleep(100)
      if (ip) {
        if (!isPrivateIp(ip)) throw new Error(`The frame reported ${ip}, which isn’t a local network address.`)
        return ip
      }
    }
    throw new Error('The frame woke up but didn’t join Wi-Fi. Check its Wi-Fi in the Bloomin8 app.')
  } finally {
    notify.removeEventListener('characteristicvaluechanged', onData)
  }
}

/** Local network permission; null where the browser doesn't have one (names differ per version). */
async function localNetworkPermission(): Promise<PermissionState | null> {
  for (const name of ['local-network', 'local-network-access']) {
    try {
      return (await navigator.permissions.query({ name: name as PermissionName })).state
    } catch { /* unknown name */ }
  }
  return null
}

/**
 * Does the frame answer? 'readable' if it also lets web pages read its replies (CORS); otherwise
 * only the arrival of some reply is visible ('opaque').
 */
async function probe(ip: string, timeout: number): Promise<'readable' | 'opaque' | null> {
  const signal = AbortSignal.timeout(timeout)
  const url = `http://${ip}/state`
  try {
    await fetch(url, { signal, cache: 'no-store' })
    return 'readable'
  } catch {
    if (signal.aborted) return null
  }
  try {
    await fetch(url, { signal, cache: 'no-store', mode: 'no-cors' })
    return 'opaque'
  } catch {
    return null
  }
}

async function waitOnline(ip: string): Promise<'readable' | 'opaque'> {
  const deadline = Date.now() + ONLINE_TIMEOUT_MS
  do {
    // A pending permission prompt holds the request, and aborting it would close the prompt
    const pending = await localNetworkPermission() === 'prompt'
    const answer = await probe(ip, pending ? PROMPT_TIMEOUT_MS : 4000)
    if (answer) return answer
    if (await localNetworkPermission() === 'denied') {
      throw new Error('Local network access is blocked for this site. Allow it in the browser’s site settings, then try again.')
    }
    await sleep(1000)
  } while (Date.now() < deadline)
  throw new Error(`The frame is awake but ${ip} can’t be reached from this browser. Use Chrome or Edge 142 or newer on the same network as the frame, and check that your system lets the browser reach local devices.`)
}

/**
 * Wake the frame if needed and show `data` on it. Resolves to whether the frame confirmed that it
 * accepted the file; false means it answered, but the browser may not read what.
 *
 * The frame isn't put back to sleep: it does that itself after its idle time, and sleeping right
 * after the upload could cut off the screen refresh.
 */
export async function sendToFrame(frame: Bloomin8Frame, data: Uint8Array<ArrayBuffer>, onStep: (step: Bloomin8Step) => void): Promise<boolean> {
  let access: 'readable' | 'opaque' | null = null
  if (frame.ip) {
    onStep('checking')
    access = await probe(frame.ip, 3000)
  }
  if (!access) {
    onStep('waking')
    frame.ip = await wakeAndReadIp(frame.device)
    onStep('wifi')
    access = await waitOnline(frame.ip)
  }

  onStep('sending')
  const form = new FormData()
  form.append('dithered_image', new Blob([data], { type: 'application/octet-stream' }), 'opendithering.bin')
  let response: Response
  try {
    response = await fetch(`http://${frame.ip}/image/dataUpload?filename=opendithering.bin`, {
      method: 'POST',
      body: form,
      mode: access === 'readable' ? 'cors' : 'no-cors',
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    })
  } catch (err) {
    // Not retried: the file may have arrived, and a second one would refresh the screen again
    console.error('Bloomin8 upload:', err)
    throw new Error('The connection broke off while sending. The frame may still have received the image: check its screen before sending again.')
  }
  if (response.type === 'opaque') return false
  if (!response.ok) throw new Error(`The frame refused the image (HTTP ${response.status}).`)
  return true
}
