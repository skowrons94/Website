/**
 * The demo's own slow-control setup, in the form of a WebDAQ setup file (doc/slow-control.md):
 * a small pumped target chamber, not a real installation. Every device sits on a simulated
 * port of the upstream simulators ("sim:<driver>:<n>").
 */
import type { SlowScheme } from '@webdaq/lib/api'

export interface SetupFile { devices: Record<string, any>[]; scheme?: SlowScheme | null }

export const DEMO_SETUP: SetupFile = {
  devices: [
    { label: 'Gauge controller', driver: 'pfeiffer_tpg36x', port: 'sim:pfeiffer_tpg36x:1', poll_s: 2, enabled: true,
      readings: { p1: { label: 'Chamber' }, p2: { label: 'Fore line' } } },
    { label: 'Turbo pump', driver: 'pfeiffer_turbo', port: 'sim:pfeiffer_turbo:1', address: 1, poll_s: 2, enabled: true,
      config: { requires: [
        { action: 'start', when: [{ device: 'Scroll pump', reading: 'state', is: 'running' }, { device: 'Gauge controller', reading: 'p2', below: 10 }],
          message: 'The turbo needs its backing pump.' },
      ] } },
    { label: 'Scroll pump', driver: 'edwards_nxds', port: 'sim:edwards_nxds:1', poll_s: 2, enabled: true,
      config: { requires: [
        { action: 'stop', when: [{ device: 'Turbo pump', reading: 'state', is: 'stopped' }], message: 'Stop the turbo first.' },
      ] } },
    { label: 'Valve chassis', driver: 'ni_cdaq', port: 'sim:ni_cdaq:1', poll_s: 1, enabled: true,
      config: {
        read_only: false, supply: [],
        outputs: [
          { id: 'gate_valve', label: 'Gate valve', line: 'Mod2/port0/line0', on: 'Open', off: 'Close', feedback: { on: 'gate_open', off: 'gate_closed' }, travel_s: 3 },
          { id: 'vent_valve', label: 'Vent valve', line: 'Mod2/port0/line1', on: 'Open', off: 'Close', feedback: { on: 'vent_open', off: 'vent_closed' }, travel_s: 1, danger: ['on'] },
          { id: 'ammeter', label: 'Picoammeter power', line: 'Mod2/port0/line2', on: 'On', off: 'Off', by_relay: true, travel_s: 0, cycle_s: 3 },
        ],
        inputs: [
          { id: 'gate_open', label: 'Gate valve open switch', line: 'Mod1/port0/line0', show: false },
          { id: 'gate_closed', label: 'Gate valve closed switch', line: 'Mod1/port0/line1', show: false },
          { id: 'vent_open', label: 'Vent valve open switch', line: 'Mod1/port0/line2', show: false },
          { id: 'vent_closed', label: 'Vent valve closed switch', line: 'Mod1/port0/line3', show: false },
        ],
        currents: [{ id: 'water', label: 'Cooling water', channel: 'Mod3/ai0', unit: 'l/min', kind: 'flow', scale: [0.004, 0, 0.02, 10], sim: 0.0122 }],
        rtds: [{ id: 't_target', label: 'Target holder', channel: 'Mod4/ai0', sim: 24 }],
        requires: [
          { action: 'gate_valve_on', when: [{ reading: 'vent_valve', is: 'Closed' }, { device: 'Gauge controller', reading: 'p2', below: 1 }],
            message: 'Only onto a pumped line.' },
          { action: 'vent_valve_on', when: [{ run: 'stopped' }, { reading: 'gate_valve', is: 'Closed' }], message: 'Never into a running turbo.' },
        ],
        protect: [
          { action: 'gate_valve_off', when: [{ device: 'Gauge controller', reading: 'p2', above: 1 }], lost_s: 10, message: 'The fore line is lost: the turbo is cut off from the chamber.' },
        ],
      } },
  ],
  scheme: {
    size: [980, 430],
    items: [
      { type: 'pipe', points: [[670, 190], [670, 330], [220, 330]] },
      { type: 'pipe', points: [[780, 125], [880, 125]] },
      { type: 'box', at: [560, 60], size: [220, 130], label: 'Target chamber' },
      { type: 'gauge', at: [670, 135], device: 'Gauge controller', reading: 'p1', label: 'Chamber' },
      { type: 'valve', at: [670, 245], device: 'Valve chassis', reading: 'gate_valve', label: 'Gate valve', rotate: 90 },
      { type: 'pump', at: [670, 330], device: 'Turbo pump', reading: 'state', label: 'Turbo' },
      { type: 'gauge', at: [445, 330], device: 'Gauge controller', reading: 'p2', label: 'Fore line' },
      { type: 'pump', at: [220, 330], device: 'Scroll pump', reading: 'state', label: 'Scroll pump' },
      { type: 'valve', at: [860, 125], device: 'Valve chassis', reading: 'vent_valve', label: 'Vent valve' },
      { type: 'relay', at: [420, 120], device: 'Valve chassis', reading: 'ammeter', label: 'Picoammeter' },
      { type: 'value', at: [130, 90], device: 'Valve chassis', reading: 'water', label: 'Cooling water' },
      { type: 'value', at: [130, 160], device: 'Valve chassis', reading: 't_target', label: 'Target holder' },
      { type: 'text', at: [60, 40], text: 'Simulated setup: no hardware behind it', size: 15 },
    ],
  },
}
