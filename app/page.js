'use client'
import { useState, useRef, useCallback } from 'react'

// ─── BLE Protocol ──────────────────────────────────────────────────────────
const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e'
const NUS_RX      = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'
const NUS_TX      = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'
const MAGIC       = 0xA5
const CMD_START   = 0x11
const CMD_BW      = 0x12
const CMD_BWR     = 0x13
const CMD_END     = 0x14
const CHUNK_SIZE  = 220

function checksum(bytes) {
  return bytes.reduce((s, b) => (s + b) & 0xFF, 0)
}

function startPacket() {
  return new Uint8Array([MAGIC, 0x00, CMD_START, CMD_START])
}

function endPacket() {
  return new Uint8Array([MAGIC, 0x00, CMD_END, CMD_END])
}

function imagePacket(chunk, offset, cmd = CMD_BW) {
  const len = chunk.length
  const header = new Uint8Array([
    MAGIC, (len + 3) & 0xFF, cmd, 0x00,
    (offset >> 8) & 0xFF, offset & 0xFF
  ])
  const body = new Uint8Array(header.length + len)
  body.set(header)
  body.set(chunk, header.length)
  const pkt = new Uint8Array(body.length + 1)
  pkt.set(body)
  pkt[body.length] = checksum(body)
  return pkt
}

function buildPackets(imageBytes, cmd = CMD_BW) {
  const pkts = [startPacket()]
  let offset = 0
  while (offset < imageBytes.length) {
    const chunk = imageBytes.slice(offset, offset + CHUNK_SIZE)
    pkts.push(imagePacket(chunk, offset, cmd))
    offset += chunk.length
  }
  pkts.push(endPacket())
  return pkts
}

// ─── Image → 1-bit bitmap ──────────────────────────────────────────────────
function imageTo1bit(imgEl, width, height, invert) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')

  // Fill white
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(imgEl, 0, 0, width, height)

  const { data } = ctx.getImageData(0, 0, width, height)
  const out = new Uint8Array(Math.ceil(width * height / 8))

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const gray = 0.299 * data[i] + 0.587 * data[i+1] + 0.114 * data[i+2]
      // threshold at 128 → 1 = black, 0 = white
      let black = gray < 128
      if (invert) black = !black
      if (black) {
        const byteIdx = Math.floor((y * width + x) / 8)
        const bitIdx = 7 - ((y * width + x) % 8)
        out[byteIdx] |= (1 << bitIdx)
      }
    }
  }
  return out
}

// ─── Main Component ────────────────────────────────────────────────────────
const BADGE_SIZES = [
  { label: '1.02"  (128×48)',  w: 128,  h: 48  },
  { label: '1.54"  (152×152)', w: 152,  h: 152 },
  { label: '2.13"  (250×122)', w: 250,  h: 122 },
  { label: '2.9"   (296×128)', w: 296,  h: 128 },
  { label: '4.2"   (400×300)', w: 400,  h: 300 },
]

export default function Home() {
  const [log, setLog] = useState([])
  const [status, setStatus] = useState('idle') // idle | connecting | sending | done | error
  const [preview, setPreview] = useState(null)
  const [imageEl, setImageEl] = useState(null)
  const [sizeIdx, setSizeIdx] = useState(3) // 296×128 default
  const [mode, setMode] = useState('bw')
  const [invert, setInvert] = useState(false)
  const [progress, setProgress] = useState(0)
  const fileRef = useRef()

  const addLog = useCallback((msg, type = 'info') => {
    setLog(prev => [...prev.slice(-50), { msg, type, t: new Date().toLocaleTimeString() }])
  }, [])

  const onFile = (e) => {
    const file = e.target.files[0]
    if (!file) return
    const url = URL.createObjectURL(file)
    setPreview(url)
    const img = new Image()
    img.onload = () => setImageEl(img)
    img.src = url
    addLog(`Image loaded: ${file.name}`)
  }

  const connect = async () => {
    if (!imageEl) { addLog('Pick an image first', 'warn'); return }
    if (!navigator.bluetooth) {
      addLog('Web Bluetooth not supported — use Chrome on Android', 'error')
      return
    }

    setStatus('connecting')
    setProgress(0)
    setLog([])
    addLog('Requesting BLE device...')

    try {
      const device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [NUS_SERVICE] }],
        optionalServices: [NUS_SERVICE],
      })
      addLog(`Found: ${device.name || device.id}`)

      const server = await device.gatt.connect()
      addLog('GATT connected')

      const service = await server.getPrimaryService(NUS_SERVICE)
      const rx = await service.getCharacteristic(NUS_RX)
      const tx = await service.getCharacteristic(NUS_TX)

      // Enable notifications
      await tx.startNotifications()
      tx.addEventListener('characteristicvaluechanged', (e) => {
        const val = new Uint8Array(e.target.value.buffer)
        addLog(`← badge: ${Array.from(val).map(b => b.toString(16).padStart(2,'0')).join(' ')}`, 'rx')
      })
      addLog('Notifications enabled')

      // Convert image
      const { w, h } = BADGE_SIZES[sizeIdx]
      const imgBytes = imageTo1bit(imageEl, w, h, invert)
      addLog(`Image → ${imgBytes.length} bytes (${w}×${h})`)

      const cmd = mode === 'bwr' ? CMD_BWR : CMD_BW
      const pkts = buildPackets(imgBytes, cmd)
      addLog(`${pkts.length} packets to send`)

      setStatus('sending')

      // Send
      for (let i = 0; i < pkts.length; i++) {
        const pkt = pkts[i]
        await rx.writeValueWithoutResponse(pkt.buffer)
        setProgress(Math.round((i + 1) / pkts.length * 100))

        if (i === 0) addLog(`→ START ${Array.from(pkt).map(b=>b.toString(16).padStart(2,'0')).join('')}`)
        else if (i === pkts.length - 1) addLog(`→ END ${Array.from(pkt).map(b=>b.toString(16).padStart(2,'0')).join('')}`)
        else if (i % 10 === 1) addLog(`→ chunk ${i}/${pkts.length-2} @ offset ${(i-1)*CHUNK_SIZE}`)

        // Small delay between chunks
        await new Promise(r => setTimeout(r, 20))
      }

      addLog('✅ Done!', 'ok')
      setStatus('done')
      await device.gatt.disconnect()

    } catch (err) {
      addLog(`❌ ${err.message}`, 'error')
      setStatus('error')
    }
  }

  const size = BADGE_SIZES[sizeIdx]
  const canGo = !!imageEl && status !== 'sending' && status !== 'connecting'

  return (
    <div style={{ maxWidth: 480, margin: '0 auto', padding: '20px 16px' }}>
      <h1 style={{ fontSize: 22, fontWeight: 700, marginBottom: 4 }}>🪪 Badge Push</h1>
      <p style={{ color: '#888', fontSize: 13, marginTop: 0 }}>
        Push images to Highlight badge via BLE — Chrome Android only
      </p>

      {/* Image picker */}
      <div
        onClick={() => fileRef.current.click()}
        style={{
          border: '2px dashed #333', borderRadius: 12, padding: 20,
          textAlign: 'center', cursor: 'pointer', marginBottom: 16,
          background: preview ? 'transparent' : '#1a1a1a',
          position: 'relative', overflow: 'hidden', minHeight: 80,
        }}
      >
        {preview ? (
          <img src={preview} alt="preview"
            style={{ maxWidth: '100%', maxHeight: 120, objectFit: 'contain', display: 'block', margin: '0 auto' }} />
        ) : (
          <span style={{ color: '#555' }}>Tap to pick image</span>
        )}
        <input ref={fileRef} type="file" accept="image/*" onChange={onFile}
          style={{ display: 'none' }} />
      </div>

      {/* Settings */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 16 }}>
        <div>
          <label style={{ fontSize: 12, color: '#888' }}>Badge size</label>
          <select
            value={sizeIdx}
            onChange={e => setSizeIdx(+e.target.value)}
            style={{ display: 'block', width: '100%', marginTop: 4, padding: '8px 10px',
              background: '#1a1a1a', border: '1px solid #333', borderRadius: 8,
              color: '#fff', fontSize: 13 }}
          >
            {BADGE_SIZES.map((s, i) => <option key={i} value={i}>{s.label}</option>)}
          </select>
        </div>
        <div>
          <label style={{ fontSize: 12, color: '#888' }}>Color mode</label>
          <select
            value={mode}
            onChange={e => setMode(e.target.value)}
            style={{ display: 'block', width: '100%', marginTop: 4, padding: '8px 10px',
              background: '#1a1a1a', border: '1px solid #333', borderRadius: 8,
              color: '#fff', fontSize: 13 }}
          >
            <option value="bw">B&W</option>
            <option value="bwr">B&W + Red</option>
          </select>
        </div>
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16, cursor: 'pointer' }}>
        <input type="checkbox" checked={invert} onChange={e => setInvert(e.target.checked)} />
        <span style={{ fontSize: 13, color: '#aaa' }}>Invert colors</span>
      </label>

      {/* Push button */}
      <button
        onClick={connect}
        disabled={!canGo}
        style={{
          width: '100%', padding: '14px 0', borderRadius: 10,
          background: canGo ? '#6366f1' : '#2a2a2a',
          color: canGo ? '#fff' : '#555',
          border: 'none', fontSize: 16, fontWeight: 600, cursor: canGo ? 'pointer' : 'default',
          transition: 'background 0.2s',
        }}
      >
        {status === 'connecting' ? '🔵 Connecting...' :
         status === 'sending'    ? `📡 Sending... ${progress}%` :
         status === 'done'       ? '✅ Done! Push again?' :
         '📡 Connect & Push'}
      </button>

      {/* Progress bar */}
      {status === 'sending' && (
        <div style={{ height: 4, background: '#222', borderRadius: 2, marginTop: 8 }}>
          <div style={{ height: '100%', width: `${progress}%`, background: '#6366f1', borderRadius: 2, transition: 'width 0.1s' }} />
        </div>
      )}

      {/* Log */}
      {log.length > 0 && (
        <div style={{
          marginTop: 16, background: '#111', borderRadius: 10, padding: 12,
          fontFamily: 'monospace', fontSize: 12, maxHeight: 220, overflowY: 'auto',
        }}>
          {log.map((l, i) => (
            <div key={i} style={{
              color: l.type === 'error' ? '#f87171' : l.type === 'ok' ? '#4ade80' :
                     l.type === 'rx' ? '#60a5fa' : l.type === 'warn' ? '#fbbf24' : '#aaa',
              marginBottom: 2,
            }}>
              <span style={{ color: '#555' }}>{l.t} </span>{l.msg}
            </div>
          ))}
        </div>
      )}

      <p style={{ color: '#444', fontSize: 11, textAlign: 'center', marginTop: 16 }}>
        BLE protocol reverse engineered from Highlight WorkBadge v2.1.6
      </p>
    </div>
  )
}
