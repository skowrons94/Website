// routes/digitizer.py and routes/calib.py, against the simulated DAQ.
import type { ApplySettingResult, ScanStatus } from '@webdaq/lib/api'
import { ok, fail, type Router } from '../router'
import type { Daq } from '../../sim/state/daq'
import { isOnlineSafe, safeRegisterNames, pyHex } from '../../sim/state/registers'

const body = (b: unknown): Record<string, any> => (b && typeof b === 'object' ? b as Record<string, any> : {})
/** Python int(): whole numbers only, optional sign and surrounding space. */
const pyInt = (s: string): number | null => (/^\s*[+-]?\d+\s*$/.test(s) ? parseInt(s, 10) : null)

export default function digitizer(r: Router, d: Daq) {
  const config = (id: string) => d.configFor(id)
  const changed = (id: string, key: string, value: string) => {
    const b = d.board(id)
    if (b) d.noteRegisterWrite(b, key, value)
  }

  r.get('/digitizer/boards', () => ok(d.boardsJson()))
  r.get('/digitizer/connectivity', () => {
    const out: Record<string, { connected: boolean; ready: boolean; failed: boolean }> = {}
    for (const b of d.boards) out[String(b.id)] = { connected: true, ready: !d.running, failed: (d.boardFailures[String(b.id)] ?? 0) > 0 }
    return ok(out)
  })

  r.post('/digitizer/scan', req => (d.running
    ? fail(409, { message: 'A run is going: the boards can be changed once it has stopped.', code: 'run_going' }) : d.startScan(req.body)))
  r.get('/digitizer/scan', () => ok(d.scanStatus() as ScanStatus))
  r.post('/digitizer/scan/cancel', () => (d.cancelScan() ? ok(d.scanStatus()) : fail(409, { message: 'No scan is running.' })))
  r.get('/digitizer/scan/a4818', () => ok({ pids: [] }))

  const hexKey = (addr: number) => `reg_${addr.toString(16).toUpperCase().padStart(4, '0')}`
  // A refusal as the routes word it: {message}, with the old -1 beside it for scripts.
  const refused = (message: string, status = 400) => fail(status, { message, error: message, result: -1 })
  const bitOf = (id: string, channel: string, key: (ch: number) => string, shift: (ch: number) => number) => {
    const c = config(id), ch = pyInt(channel)
    const e = c && ch !== null ? c.registers[key(ch)] : undefined
    return ok(e ? (parseInt(e.value, 16) >>> shift(ch!)) & 1 : -1)
  }
  const setBit = (id: string, channel: string, raw: unknown, key: (ch: number) => string, shift: (ch: number) => number, what: string) => {
    const v = body(raw).value
    const value = typeof v === 'boolean' ? Number(v) : String(v) === '0' || String(v) === '1' ? Number(v) : null
    if (value === null) return refused('The value is 0 or 1.')
    if (!/^\d+$/.test(channel)) return refused(`"${channel}" is not a channel number.`)
    const c = config(id), b = d.board(id), ch = Number(channel)
    if (!c || !b) return refused(`No configuration for board ${id}.`, 404)
    if (ch >= b.chan) return refused(`Board ${id} has channels 0 to ${b.chan - 1}.`)
    const reg = c.registers[key(ch)]
    if (!reg) return refused(`Board ${id} has no ${what} register for channel ${ch}.`, 404)
    const bit = shift(ch)
    reg.value = pyHex((((parseInt(reg.value, 16) >>> 0) & ~(1 << bit)) | (value << bit)) >>> 0)
    changed(id, key(ch), reg.value)
    return ok(0)
  }
  const polarityKey = (ch: number) => hexKey(0x1080 + ch * 0x100), enableKey = () => hexKey(0x8120)
  r.get('/digitizer/polarity/<id>/<channel>', (_q, p) => bitOf(p.id, p.channel, polarityKey, () => 16))
  r.post('/digitizer/polarity/<id>/<channel>', (q, p) => setBit(p.id, p.channel, q.body, polarityKey, () => 16, 'polarity'))
  r.get('/digitizer/channel/<id>/<channel>', (_q, p) => bitOf(p.id, p.channel, enableKey, ch => ch))
  r.post('/digitizer/channel/<id>/<channel>', (q, p) => setBit(p.id, p.channel, q.body, enableKey, ch => ch, 'channel enable'))

  // Static segments win over <setting> (Werkzeug): the router orders these first.
  r.get('/digitizer/<id>/online_registers', (_q, p) => {
    const b = d.board(p.id)
    if (!b) return fail(404, { message: 'Board not found' })
    return ok({ dpp: b.dpp, registers: safeRegisterNames(b.dpp) })
  })
  r.get('/digitizer/<id>/info', (_q, p) => {
    const b = d.board(p.id)
    return b ? ok({ ...b }) : fail(404, { message: 'Board not found' })
  })
  r.get('/digitizer/<id>/config', (_q, p) => {
    const c = config(p.id)
    return c ? ok(c) : fail(404, { message: 'Configuration not found' })
  })
  r.post('/digitizer/<id>/config', (req, p) => {
    const b = d.board(p.id)
    const c = body(req.body)
    if (!Object.keys(c).length) return fail(400, { message: 'Invalid configuration' })
    if (!b) return fail(500, { message: 'Failed to update configuration' })
    d.configs[d.boardKey(b)] = c as any
    d.noteRegisterWrite(b, '*')
    return ok({ message: 'Configuration updated successfully' })
  })
  r.get('/digitizer/<id>/registers', (_q, p) => {
    const c = config(p.id)
    if (!c || !c.registers) return fail(404, { message: 'Registers not found' })
    const out: Record<string, unknown> = {}
    for (const [k, e] of Object.entries(c.registers)) {
      const v = parseInt(e.value, 16)
      out[k] = { value_hex: e.value, value_dec: Number.isFinite(v) ? v : 0, name: e.name ?? 'No description', channel: e.channel ?? 0, address: e.address ?? 'N/A' }
    }
    return ok(out)
  })
  r.get('/digitizer/available_settings', () => ok({
    common_registers: { 'Invert Input': 1080, 'Channel Enable Mask': 8120 },
    description: 'Common digitizer register mappings',
  }))

  r.get('/digitizer/<id>/<setting>', (_q, p) => {
    const c = config(p.id)
    const e = c?.registers[`reg_${p.setting}`]
    if (!e) return ok(-1)
    const v = parseInt(e.value, 16)
    return ok(Number.isFinite(v) ? v : -1)
  })
  r.post('/digitizer/<id>/setting/<setting>', (req, p) => {
    const b = body(req.body)
    if (!('value' in b)) return fail(400, { message: 'A value is required.' })
    const text = typeof b.value === 'string' ? b.value.trim() : null
    const value = typeof b.value === 'number' ? b.value : text !== null && /^(0[xX][0-9a-fA-F]+|[+-]?\d+)$/.test(text) ? Number(text) : NaN
    if (!Number.isInteger(value)) return fail(400, { message: `'${b.value}' is not a whole number (write 144 or 0x90).` })
    if (value < 0 || value > 0xFFFFFFFF) return fail(400, { message: 'A register holds 0 to 4294967295 (0xFFFFFFFF).' })
    const online = Boolean(b.online)
    const c = config(p.id)
    if (!c || !c.registers) return fail(404, { message: 'No register configuration for this board.' })
    const reg = c.registers[p.setting]
    if (!reg) return fail(404, { message: `Board has no register '${p.setting}'.` })
    reg.value = pyHex(value)
    const result: ApplySettingResult = { saved: true, written: false, reason: online ? '' : 'Saved for the next run; not written to the board (online was not asked).', via: '', address: reg.address ?? '', value: pyHex(value) }
    if (online) {
      const addr = parseInt(String(reg.address ?? '0'), 16)
      if (!Number.isFinite(addr)) {
        result.reason = 'This register has no usable address in the configuration.'
      } else {
        const board = d.board(p.id)
        if (!board) Object.assign(result, { written: false, reason: `No board with id ${p.id}.`, via: '' })
        else {
          const [allowed, reason] = isOnlineSafe(addr, board.dpp)
          if (!allowed) Object.assign(result, { written: false, reason, via: '' })
          else Object.assign(result, { written: true, reason: '', via: d.running ? 'run' : 'probe' })
        }
      }
    }
    // The configuration always changes; physics follows what the board holds
    // (a refused online write still applies at the next run start).
    changed(p.id, p.setting, reg.value)
    return ok(result)
  })

  // ── calib.py: calib/<name>_<id>.cal, one "offset slope" line per channel ──
  const calRows = (name: string, id: string) => {
    const b = d.board(id)
    return b && b.name === name ? d.calib[d.boardKey(b)] : undefined
  }
  r.get('/calib/get/<board_name>/<board_id>/<int:channel>', (_q, p) => {
    const rows = calRows(p.board_name, p.board_id)
    if (!rows) return ok({ status: 'error', message: 'Calibration file not found' })
    const ch = pyInt(p.channel)
    if (ch === null || !rows[ch < 0 ? rows.length + ch : ch]) return ok({ status: 'error', message: 'Channel not found in calibration file' })
    const [a, b] = rows[ch < 0 ? rows.length + ch : ch]
    return ok({ status: 'success', a: pyFloat(a), b: pyFloat(b) })
  })
  r.post('/calib/set/<board_name>/<board_id>/<channel>', req => {
    // calib.py takes the board and channel from the body, not from the URL.
    const x = body(req.body)
    const rows = calRows(String(x.board_name), String(x.board_id))
    if (!rows) return ok({ status: 'error', message: 'Calibration file not found' })
    const ch = pyInt(String(x.channel)), a = parseFloat(x.a), s = parseFloat(x.b)
    if (ch === null || !rows[ch] || !Number.isFinite(a) || !Number.isFinite(s)) return ok({ status: 'error', message: 'Channel not found in calibration file' })
    rows[ch] = [a, s]
    return ok({ status: 'success' })
  })
}

/** Python str(float). */
export const pyFloat = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x))
