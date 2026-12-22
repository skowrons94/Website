// routes/experiment.py and routes/auth.py, against the simulated DAQ.
import type { BoardDiagnostics, BoardInfoResponse, SyncSettings } from '@webdaq/lib/api'
import { ok, fail, type Router } from '../router'
import type { Daq } from '../../sim/state/daq'
import { regValue, START_MODE_NAMES } from '../../sim/state/registers'
import { applyParameters, core, LEGACY_COLUMNS, runIdentifier, runParameters, urn } from './session'

const body = (b: unknown): Record<string, any> => (b && typeof b === 'object' ? b as Record<string, any> : {})

/** One row of GET /experiment/get_run_metadata (runs/routes.py _listed). */
export function runRow(r: Daq['runs'][number], d?: Daq) {
  return {
    run_number: r.run_number, identifier: d ? urn(runIdentifier(d, r)) : (r.identifier ? urn(r.identifier) : null),
    doi: r.doi ?? null, start_time: r.start_time, end_time: r.end_time,
    // data/run<N>/ exists once the run was started with saving on: every recorded demo run.
    has_data: true, notes: r.notes,
    target_name: r.target_name, terminal_voltage: r.terminal_voltage, probe_voltage: r.probe_voltage,
    run_type: r.run_type, parameters: d ? runParameters(d, r) : (r.parameters ?? {}),
    accumulated_charge: r.accumulated_charge, user_id: r.user_id, username: r.user_id === 1 ? 'demo' : null, stopped_by: r.stopped_by ?? null, flag: r.flag,
    // Every run of the demo is simulated (services/demo.record_is_simulated).
    simulated: true,
  }
}

const IDLE = (what: string) => `A run is going: ${what} can be changed once it has stopped.`

export default function experiment(r: Router, d: Daq) {
  // ── auth.py: any name and password work in the demo ──
  r.post('/login', req => {
    const b = body(req.body)
    if (!b.username) return fail(401, { message: 'Invalid credentials' })
    return ok({ token: 'demo', username: String(b.username), role: 'admin' })
  })
  r.get('/protected', () => ok({ logged_in_as: 1 }))

  // ── run control ──
  r.post('/experiment/start_run', req => d.startRun(body(req.body).overwrite === true))
  r.post('/experiment/stop_run', () => d.stopRun())

  r.post('/experiment/add_note', req => {
    const b = body(req.body)
    const run = d.runs.find(x => x.run_number === Number(b.run_number))
    if (!run) return fail(404, { message: 'Run not found', code: 'run_not_found' })
    run.notes = b.note
    d.touchRun(run)
    return ok({ message: 'Note added successfully' })
  })
  // Label a run: its name, its type and the experiment's run parameters; what is not named stays.
  r.post('/experiment/add_run_metadata', req => {
    const b = req.body
    if (!b || typeof b !== 'object' || Array.isArray(b) || !('run_number' in b)) return fail(400, { message: 'run_number is required' })
    const x = b as Record<string, any>
    const n = Number(x.run_number)
    if (x.run_number === null || x.run_number === '' || !Number.isInteger(n)) return fail(400, { message: 'run_number must be a number' })
    const labels: Record<string, string | null> = {}
    for (const [key, what] of [['target_name', 'The run name'], ['run_type', 'The run type']] as const) {
      if (!(key in x)) continue
      const v = x[key]
      if (v !== null && typeof v !== 'string') return fail(400, { message: `${key} is text` })
      const t = (v ?? '').trim()
      if (t.length > 64) return fail(400, { message: `${what} is at most 64 characters.` })
      labels[key] = t || null
    }
    if ('doi' in x) {
      const doi = String(x.doi ?? '').trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:/i, '')
      if (doi && !/^10\.\d{4,9}\/\S+$/.test(doi)) return fail(400, { message: 'The DOI of the run is 10.<prefix>/<suffix>, as 10.5281/zenodo.1234567.' })
      labels.doi = doi || null
    }
    const parameters = x.parameters ?? {}
    if (typeof parameters !== 'object' || Array.isArray(parameters)) return fail(400, { message: 'parameters is an object of key and value' })
    const values: Record<string, unknown> = { ...parameters }
    for (const key of LEGACY_COLUMNS) {
      if (!(key in x) || key in values) continue
      if (core(d).runSetup.fields.some(f => f.key === key)) values[key] = x[key]
      else if (![null, '', 0, '0'].includes(x[key])) {
        return fail(400, { message: `${key} is not a run parameter of this experiment. Add it under Settings → Run parameters, or leave it out.` })
      }
    }
    const run = d.runs.find(y => y.run_number === n)
    if (!run) return fail(404, { message: 'Run not found', code: 'run_not_found' })
    // One mistyped parameter does not cost the run its other labels: it is named, the rest is saved.
    const refused: Record<string, string> = {}
    for (const [key, v] of Object.entries(values)) {
      const why = applyParameters(d, run, { [key]: v })
      if (why) refused[key] = why
    }
    const bad = Object.keys(refused)
    if (bad.length && !Object.keys(labels).length && bad.length === Object.keys(values).length) return fail(400, { message: refused[bad[0]], refused })
    Object.assign(run, labels)
    d.touchRun(run)
    if (bad.length) {
      const said = bad.map(k => {
        const label = core(d).runSetup.fields.find(f => f.key === k)?.label ?? k
        const why = refused[k].replace(/\.$/, '')
        return `${label} (${(why.startsWith(`${label} `) ? why.slice(label.length + 1) : why).replace(/^is /, 'must be ')})`
      }).join('; ')
      return ok({ message: `Saved, except ${said}.`, refused })
    }
    return ok({ message: 'Run metadata added successfully' })
  })
  r.get('/experiment/get_run_metadata/<run_number>', (req, p) => {
    const run = d.runs.find(x => String(x.run_number) === p.run_number)
    if (!run) {
      if (['1', 'true', 'yes'].includes(String(req.query.missing_ok ?? '').toLowerCase())) return ok(null)
      return fail(404, { message: 'Run not found', code: 'run_not_found' })
    }
    return ok({ ...runRow(run, d), board_info: run.board_info, software_versions: run.software_versions, sync_mode: run.sync_mode })
  })
  r.get('/experiment/get_run_metadata', () =>
    ok([...d.runs].sort((a, b) => b.run_number - a.run_number).map(x => runRow(x, d))))
  r.post('/experiment/update_run_flag', req => {
    const b = body(req.body)
    if (!b.run_number || !b.flag) return fail(400, { message: 'Missing run_number or flag' })
    if (!['good', 'unknown', 'bad'].includes(b.flag)) return fail(400, { message: 'Invalid flag value. Must be good, unknown, or bad' })
    const run = d.runs.find(x => x.run_number === Number(b.run_number))
    if (!run) return fail(404, { message: 'Run not found', code: 'run_not_found' })
    run.flag = b.flag
    d.touchRun(run)
    return ok({ message: 'Flag updated successfully', flag: b.flag })
  })
  r.post('/experiment/update_run_notes', req => {
    const b = body(req.body)
    if (!b.run_number) return fail(400, { message: 'Missing run_number' })
    const run = d.runs.find(x => x.run_number === Number(b.run_number))
    if (!run) return fail(404, { message: 'Run not found', code: 'run_not_found' })
    let notes = String(b.notes ?? '')
    const current = run.notes ?? ''
    let merged = false
    // base_notes: the text the editor started from; notes added meanwhile are kept.
    if (b.base_notes !== undefined && b.base_notes !== null && current !== b.base_notes) {
      const start = String(b.base_notes).replace(/\s+$/, '')
      if (!current.startsWith(start)) return fail(409, { message: 'These notes were changed by someone else meanwhile; the latest version is attached.', notes: current })
      const extra = current.slice(start.length).trim()
      if (extra) { notes = `${notes.replace(/\s+$/, '')}\n\n${extra}\n`; merged = true }
    }
    run.notes = notes
    d.touchRun(run)
    return ok({ message: 'Notes updated successfully', notes, merged })
  })

  // ── boards ──
  r.post('/experiment/add_board', req => (d.running ? fail(409, { message: IDLE('the boards'), code: 'run_going' }) : d.addBoard(req.body)))
  r.post('/experiment/remove_board', req => {
    const id = String(body(req.body).id)
    if (d.running) return fail(409, { message: IDLE('the boards'), code: 'run_going' })
    return d.removeBoard(id) ? ok(d.boardsJson()) : fail(404, { message: 'Failed to remove board' })
  })
  r.get('/experiment/get_board_configuration', () => ok(d.boardsJson()))

  r.get('/experiment/get_sync_settings', () => {
    const chain = d.boards.map(b => {
      const regs = d.regs(b)
      const control = regValue(regs, 0x8100), fpio = regValue(regs, 0x811C), trg = regValue(regs, 0x8110)
      const mode = control & 3
      return {
        board_id: b.id, name: b.name, start_mode: mode, start_mode_name: START_MODE_NAMES[mode] ?? 'unknown',
        synchronised: mode !== 0, clock_source: (control >> 6) & 1, acquisition_control: control,
        trg_out_mode: (fpio >> 16) & 3, front_panel_io_control: fpio, sw_trigger_to_trg_out: (trg >>> 31) & 1,
        ext_trigger_to_trg_out: (trg >>> 30) & 1, trg_out_mask: trg, role: 'independent' as const, problems: [] as string[],
      }
    })
    const synced = chain.filter(c => c.synchronised)
    if (!synced.length) {
      const out: SyncSettings = { mode: 'independent', chain, synchronised_count: 0, applicable: d.boards.length > 1, register: 'reg_8100', master_board_id: null, master_from: 'none' }
      return ok(out)
    }
    // One board on its own is its own master and the last board of the chain.
    const master = synced.find(c => String(c.board_id) === '0') ?? synced[0]
    const order = [master, ...synced.filter(c => c !== master)]
    order.forEach((e, pos) => {
      const isMaster = e === master, isLast = e === order[order.length - 1]
      const problems: string[] = []
      if (isMaster && e.start_mode !== 2) problems.push(`the master is in ${e.start_mode_name} mode, so the software trigger that starts the chain will not start this board — use 'On first trigger'`)
      if (!isLast && e.trg_out_mode !== 0) problems.push('TRG-OUT is not set to carry the trigger, so nothing reaches the next board')
      if (isMaster) { if (!isLast && !e.sw_trigger_to_trg_out) problems.push('the software trigger is not routed to TRG-OUT, so the boards after this one will never start') }
      else if (!isLast && !e.ext_trigger_to_trg_out) problems.push('TRG-IN is not routed to TRG-OUT, so boards after this one will not start')
      Object.assign(e, {
        role: isMaster ? 'master' : 'slave', problems, chain_position: pos,
        needs: { start_mode_first_trigger: isMaster, trg_out_trigger: !isLast, sw_trigger_to_trg_out: isMaster && !isLast, ext_trigger_to_trg_out: !isMaster && !isLast },
      })
    })
    const out: SyncSettings = {
      mode: 'daisy-chain', chain: chain as SyncSettings['chain'], synchronised_count: synced.length, applicable: d.boards.length > 1,
      register: 'reg_8100', master_board_id: master.board_id, master_from: d.running ? 'board register id' : 'configured id',
    }
    return ok(out)
  })

  r.get('/experiment/board_info', () => {
    const out: BoardInfoResponse = {
      boards: (d.runBoards ? d.boards.filter(b => d.runBoards!.includes(String(b.id))).map(b => d.boardInfo(b)) : []) as unknown as BoardInfoResponse['boards'],
      software: d.softwareVersions() as unknown as BoardInfoResponse['software'],
      sync_mode: d.syncMode(),
      running: d.running,
    }
    return ok(out)
  })

  // ── acquisition flags ──
  // runs/state.needs_idle: what the next run does cannot change while one goes (a value sent again as it is, too).
  const needsIdle = (what: string, act: (b: Record<string, any>) => ReturnType<typeof ok>) => (req: { body: unknown }) =>
    (d.running ? fail(409, { message: IDLE(what), code: 'run_going' }) : act(body(req.body)))
  r.post('/experiment/set_save_data', needsIdle('data saving', b => {
    if (typeof b.value !== 'boolean') return fail(400, { message: 'value must be true or false.' })
    d.save = b.value
    return ok(d.save)
  }))
  r.post('/experiment/set_limit_data_size', needsIdle('the file size limit', b => { d.limitSize = Boolean(b.value); return ok(d.limitSize) }))
  r.post('/experiment/set_data_size_limit', needsIdle('the file size limit', b => {
    const v = Number(b.value)
    if (!Number.isInteger(v) || v < 0 || v > 1e9) return fail(400, { message: 'The size limit must be a whole number from 0 to 1000000000' })
    d.fileSizeLimit = v
    return ok(v)
  }))
  r.get('/experiment/get_save_data', () => ok(d.save))
  r.get('/experiment/get_limit_data_size', () => ok(d.limitSize))
  r.get('/experiment/get_data_size_limit', () => ok(d.fileSizeLimit))
  r.get('/experiment/get_run_number', () => ok(d.runNumber))
  r.post('/experiment/set_run_number', needsIdle('the run number', b => {
    const v = Number(b.value)
    if (!Number.isInteger(v) || v < 0) return fail(400, { message: 'The run number must be a whole number from 0 to 2147483647' })
    d.runNumber = Math.max(1, Math.min(31, v))
    return ok(d.runNumber)
  }))
  r.get('/experiment/check_run_directory', () => ok(d.checkRunDirectory()))
  r.get('/experiment/get_run_status', () => ok(d.running))
  r.get('/experiment/get_start_time', () => ok(d.startTime))
  r.get('/experiment/file_bandwidth', () => ok(d.running && d.rates ? d.rates.write_rate / (1024 * 1024) : 0))

  r.get('/experiment/stats', () => {
    if (!d.running || !d.runBoards) return ok([])
    const b = d.boards.find(x => d.runBoards!.includes(String(x.id)))
    if (!b) return ok([])
    const fails = d.boardFailures[String(b.id)] ?? 0
    return ok([{
      name: b.name, board_id: b.id, write_rate: d.rates?.write_rate ?? 0, board_failures: fails, failed: fails > 0,
      channels: Array.from({ length: b.chan }, (_, c) => {
        const x = d.rates?.channels[c]
        return { board: b.id, channel: c, event_rate: x?.event_rate ?? 0, pileup_rate: x?.pileup_rate ?? 0, lost_rate: x?.lost_rate ?? 0, satu_rate: x?.satu_rate ?? 0 }
      }),
    }])
  })

  r.get('/experiment/board_diagnostics', () => {
    const boards: BoardDiagnostics['boards'] = {}
    if (d.running) for (const [id, c] of Object.entries(d.diag)) boards[id] = { ...c, failed: c.board_failures > 0 }
    const out: BoardDiagnostics = {
      running: d.running, boards,
      fail_meaning: 'Bit 26 of the aggregate header (BOARD FAIL): the board reports an internal fault — PLL unlock, over-temperature or ADC power-down. In the demo a failure only happens when you inject one from the scenario panel.',
    }
    return ok(out)
  })

  r.post('/experiment/reset', req => {
    if (d.running && body(req.body).force !== true) return fail(409, { message: 'A run is going: stop it first. After a Stop that failed, use Force reset.', code: 'running' })
    return ok(d.resetAcquisition() ? 0 : -1)
  })
  r.post('/experiment/reset_board', needsIdle('the boards', b => {
    const id = String(b.id ?? '')
    return d.board(id) ? ok({ message: `Board ${id} reset` }) : fail(404, { message: `No board '${id}'` })
  }))
  // The demo's board settings are never rebuilt from damaged files: nothing to confirm.
  r.post('/experiment/confirm_boards', needsIdle('the boards', () => ok({ confirmed: 0 })))

  r.get('/experiment/get_board_status', () => {
    const out: Record<string, { failed: boolean; failures: number; last_value: number }> = {}
    if (d.running) for (const b of d.boards) {
      const n = d.boardFailures[String(b.id)] ?? 0
      out[String(b.id)] = { failed: n > 0, failures: n, last_value: n }
    }
    return ok(out)
  })

  r.post('/experiment/refresh_board_connections', () => {
    if (d.running) return fail(400, { message: 'Cannot refresh board connections while DAQ is running' })
    if (!d.boards.length) return fail(404, { message: 'No boards configured' })
    return ok({ message: `Successfully refreshed all ${d.boards.length} board connections`, refreshed: d.boards.length })
  })

  r.get('/experiment/get_auto_restart', () => ok({
    enabled: d.autoRestart.enabled, delay: d.autoRestart.delay, pending: d.autoRestart.pending, last_restart_info: d.autoRestart.last,
  }))
  r.post('/experiment/set_auto_restart', req => {
    const b = body(req.body)
    d.autoRestart.enabled = Boolean(b.enabled ?? false)
    const delay = b.delay ?? 30
    if (delay) d.autoRestart.delay = Math.max(1, Math.trunc(Number(delay)) || 30)
    return ok({ message: `Auto-restart ${d.autoRestart.enabled ? 'enabled' : 'disabled'}`, enabled: d.autoRestart.enabled, delay: d.autoRestart.delay })
  })
  r.get('/experiment/get_restart_status', () => ok({ pending: d.autoRestart.pending, last_restart_info: d.autoRestart.last }))

  // ── legacy Telegram endpoints (same transport as /notifications) ──
  r.get('/experiment/get_telegram_settings', () => ok(telegramSettings(d)))
  r.post('/experiment/set_telegram_settings', req => {
    const b = body(req.body)
    if (b.enabled !== undefined && b.enabled !== null) d.telegram.enabled = Boolean(b.enabled)
    if (b.bot_token) d.telegram.bot_token = String(b.bot_token)
    if (b.chat_id !== undefined && b.chat_id !== null) d.telegram.chat_id = String(b.chat_id)
    return ok({ message: 'Telegram settings updated', settings: telegramSettings(d) })
  })
  r.post('/experiment/test_telegram', () => fail(400, NOTHING_SENT))
}

export const NOTHING_SENT = { success: false, message: 'Nothing was sent: this is the in-browser demo, and no message leaves your browser.' }

export const mask = (s: string) => (s ? '*'.repeat(s.length) : '')

export function telegramSettings(d: Daq) {
  return { enabled: d.telegram.enabled, bot_token: mask(d.telegram.bot_token), chat_id: d.telegram.chat_id, configured: Boolean(d.telegram.bot_token && d.telegram.chat_id) }
}
