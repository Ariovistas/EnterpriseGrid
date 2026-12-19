// Seeds a fictional facility. Every name, code and reading here is made up.

import { Service } from './service.js';
import { simulate } from '../domain/telemetry.js';

export const PUMP_TEMPLATE = {
  version: 1,
  title: 'Pump inspection',
  fields: [
    { id: 'vibration', type: 'number', label: 'Vibration (RMS)', unit: 'mm/s', scale: 2, min: '0', max: '50', required: true },
    { id: 'bearing_temp', type: 'number', label: 'Bearing temperature', unit: '°C', scale: 1, min: '-20', max: '150', required: true },
    { id: 'seal_leak', type: 'boolean', label: 'Seal leaking?', required: true },
    { id: 'leak_rate', type: 'enum', label: 'Leak rate', options: ['drip', 'steady', 'spray'], required: true, visibleWhen: { eq: [{ field: 'seal_leak' }, { value: true }] } },
    { id: 'guard_ok', type: 'boolean', label: 'Coupling guard in place?', required: true },
    { id: 'next_check', type: 'date', label: 'Recheck by', visibleWhen: { gte: [{ field: 'vibration' }, { value: '7.10' }] }, required: true },
    { id: 'notes', type: 'text', label: 'Notes', maxLength: 500 },
  ],
  constraints: [
    { id: 'high_vibration_notes', field: 'notes', predicate: { or: [{ lt: [{ field: 'vibration' }, { value: '7.10' }] }, { present: 'notes' }] }, message: 'Vibration is 7.10 mm/s or more: describe what you found.' },
    { id: 'spray_guard', field: 'guard_ok', predicate: { not: { and: [{ eq: [{ field: 'leak_rate' }, { value: 'spray' }] }, { eq: [{ field: 'guard_ok' }, { value: false }] }] } }, message: 'A spraying seal with no guard must be fixed before you submit.' },
  ],
};

export const USERS = [
  { id: 'asha', name: 'Asha Rao (admin)' },
  { id: 'ravi', name: 'Ravi Menon (site manager)' },
  { id: 'lena', name: 'Lena Vogel (site manager)' },
  { id: 'meera', name: 'Meera Iyer (technician)' },
  { id: 'tomas', name: 'Tomas Berg (technician)' },
  { id: 'dev', name: 'Dev Shah (viewer)' },
];

export interface SeedResult {
  sites: { rvb: string; ngd: string };
  assets: Record<string, string>;
  templateId: string;
  sourceTokens: Record<string, string>;
}

export function seed(svc: Service, opts: { telemetry?: boolean } = {}): SeedResult {
  const db = svc.db;
  const run = (sql: string, ...a: any[]) => db.prepare(sql).run(...a);
  run("INSERT INTO site (id, code, name, tz) VALUES ('site_rvb', 'RVB', 'Riverbend Works (fictional)', 'Asia/Kolkata')");
  run("INSERT INTO site (id, code, name, tz) VALUES ('site_ngd', 'NGD', 'Northgate Depot (fictional)', 'Europe/Berlin')");
  for (const u of USERS) run('INSERT INTO app_user (id, name) VALUES (?, ?)', u.id, u.name);
  const mem: [string, string, string][] = [
    ['asha', 'site_rvb', 'admin'], ['asha', 'site_ngd', 'admin'],
    ['ravi', 'site_rvb', 'manager'], ['lena', 'site_ngd', 'manager'],
    ['meera', 'site_rvb', 'technician'], ['meera', 'site_ngd', 'technician'],
    ['tomas', 'site_rvb', 'technician'], ['dev', 'site_rvb', 'viewer'],
  ];
  for (const m of mem) run('INSERT INTO membership (user_id, site_id, role) VALUES (?,?,?)', ...m);

  const asha = { userId: 'asha', requestId: 'seed' };
  const a: Record<string, string> = {};
  const mk = (site: string, key: string, b: any) => (a[key] = svc.createAsset(asha, site, b).id);
  mk('RVB', 'plant', { code: 'RVB', name: 'Riverbend plant', kind: 'facility', criticality: 'A' });
  mk('RVB', 'pumphouse', { code: 'RVB-PH', name: 'Pump house', kind: 'area', parentId: a.plant, criticality: 'A' });
  mk('RVB', 'p101', { code: 'P-101', name: 'Cooling water pump 1', kind: 'equipment', parentId: a.pumphouse, class: 'pump', criticality: 'A' });
  mk('RVB', 'p102', { code: 'P-102', name: 'Cooling water pump 2', kind: 'equipment', parentId: a.pumphouse, class: 'pump', criticality: 'B' });
  mk('RVB', 'bay', { code: 'RVB-CB', name: 'Compressor bay', kind: 'area', parentId: a.plant, criticality: 'B' });
  mk('RVB', 'c201', { code: 'C-201', name: 'Air compressor', kind: 'equipment', parentId: a.bay, class: 'compressor', criticality: 'B' });
  mk('NGD', 'depot', { code: 'NGD', name: 'Northgate depot', kind: 'facility', criticality: 'B' });
  mk('NGD', 'line', { code: 'NGD-L1', name: 'Sorting line 1', kind: 'area', parentId: a.depot, criticality: 'B' });
  mk('NGD', 'f301', { code: 'F-301', name: 'Conveyor drive', kind: 'equipment', parentId: a.line, class: 'drive', criticality: 'B' });

  const tpl = svc.publishTemplate(asha, 'RVB', { key: 'pump-inspection', source: PUMP_TEMPLATE });
  const tplN = svc.publishTemplate(asha, 'NGD', { key: 'pump-inspection', source: PUMP_TEMPLATE });

  svc.createPlan(asha, 'RVB', { assetId: a.p101, templateId: tpl.id, title: 'Weekly P-101 inspection', anchorDate: '2026-12-07', time: '09:00', unit: 'week', interval: 1 });
  svc.createPlan(asha, 'NGD', { assetId: a.f301, templateId: tplN.id, title: 'Monthly F-301 check', anchorDate: '2026-01-31', time: '02:30', unit: 'month', interval: 1 });

  const tokens: Record<string, string> = {};
  tokens['sim-rvb-01'] = svc.registerSource('site_rvb', 'sim-rvb-01', 'Simulator (labeled) for Riverbend', true);
  run("INSERT INTO channel (id, site_id, asset_id, source_id, name, unit, stale_after_sec) VALUES ('p101-vib', 'site_rvb', ?, 'sim-rvb-01', 'P-101 vibration RMS', 'mm/s', 60)", a.p101);
  run("INSERT INTO channel (id, site_id, asset_id, source_id, name, unit, stale_after_sec) VALUES ('p101-temp', 'site_rvb', ?, 'sim-rvb-01', 'P-101 bearing temperature', 'degC', 60)", a.p101);
  svc.createRule('site_rvb', { id: 'rule-p101-vib-high', channelId: 'p101-vib', name: 'P-101 high vibration', direction: 'high', activation: '7.100', clear: '5.000', dwellSec: 60, maxGapSec: 30 });

  if (opts.telemetry) simulateHistory(svc, tokens['sim-rvb-01']);
  return { sites: { rvb: 'site_rvb', ngd: 'site_ngd' }, assets: a, templateId: tpl.id, sourceTokens: tokens };
}

/** Last 30 minutes of simulated readings with a vibration fault in the middle. */
export function simulateHistory(svc: Service, token: string, seed = 69, minutes = 30) {
  const now = svc.clock.now();
  const step = 10;
  const count = (minutes * 60) / step;
  const start = Math.floor((now - minutes * 60_000) / 10_000) * 10_000;
  const src = svc.sourceForToken(token);
  const firstSeq = Math.floor(start / 10_000);
  const vib = simulate({ seed, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: start, stepSec: step, count, base: 3.2, noise: 0.4, faults: [{ from: Math.floor(count * 0.45), to: Math.floor(count * 0.7), delta: 5.1 }], firstSeq });
  const temp = simulate({ seed: seed + 1, sourceId: 'sim-rvb-01', channelId: 'p101-temp', unit: 'degC', startMs: start, stepSec: step, count, base: 48, noise: 0.8, firstSeq });
  // sample ids must be unique per source, so tag them by channel
  for (const s of temp) s.sampleId = s.sampleId.replace('sim-rvb-01-', 'sim-rvb-01-t-');
  const all = [...vib, ...temp];
  let accepted = 0;
  for (let i = 0; i < all.length; i += 500) accepted += svc.ingest(src, all.slice(i, i + 500)).accepted;
  return accepted;
}

/** Readings from the labeled simulator since its last reading, optionally with a vibration fault. */
export function simulateNext(svc: Service, token: string, opts: { seed: number; minutes: number; fault: boolean }) {
  // Fills from the last reading up to now (at most `minutes` back), one reading per 10 s per channel.
  const src = svc.sourceForToken(token);
  const last = svc.db.prepare("SELECT max(event_ms) AS t FROM sample WHERE channel_id = 'p101-vib'").get() as { t: number | null };
  const now = svc.clock.now();
  const start = Math.max(last.t ? last.t + 10_000 : now - opts.minutes * 60_000, now - opts.minutes * 60_000);
  const count = Math.max(1, Math.floor((now - start) / 10_000) + 1);
  const firstSeq = Math.floor(start / 10_000);
  const vib = simulate({ seed: opts.seed + firstSeq, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: start, stepSec: 10, count, base: 3.2, noise: 0.4, faults: opts.fault ? [{ from: 0, to: count, delta: 5.1 }] : [], firstSeq });
  const temp = simulate({ seed: opts.seed + 1 + firstSeq, sourceId: 'sim-rvb-01', channelId: 'p101-temp', unit: 'degC', startMs: start, stepSec: 10, count, base: 48, noise: 0.8, firstSeq });
  for (const s of temp) s.sampleId = s.sampleId.replace('sim-rvb-01-', 'sim-rvb-01-t-');
  const all = [...vib, ...temp];
  let accepted = 0;
  for (let i = 0; i < all.length; i += 500) accepted += svc.ingest(src, all.slice(i, i + 500)).accepted;
  return { accepted, from: new Date(start).toISOString(), fault: opts.fault };
}

/**
 * Extra showcase data for the server and screenshots: a Northgate simulator channel and a low-current
 * rule, 24 hours of simulated Riverbend telemetry (one fault, one 20-minute dropout), and three weeks
 * of past work orders with assignments, submissions, approvals, a reopen and a cancel, so the trend,
 * coverage and export views have something to show. Deterministic for a given clock and seed.
 */
export function seedShowcase(svc: Service, s: SeedResult, opts: { hours?: number; days?: number } = {}) {
  const hours = opts.hours ?? 24;
  const days = opts.days ?? 21;
  const realClock = svc.clock;
  const now = realClock.now();
  const asha = { userId: 'asha', requestId: 'seed' };

  // ---- Northgate: a second labeled simulator, a drive-current channel and a low-current rule ----
  s.sourceTokens['sim-ngd-01'] = svc.registerSource('site_ngd', 'sim-ngd-01', 'Simulator (labeled) for Northgate', true);
  svc.db.prepare("INSERT INTO channel (id, site_id, asset_id, source_id, name, unit, stale_after_sec) VALUES ('f301-current', 'site_ngd', ?, 'sim-ngd-01', 'F-301 drive current', 'A', 120)").run(s.assets.f301);
  svc.createRule('site_ngd', { id: 'rule-f301-current-low', channelId: 'f301-current', name: 'F-301 drive current low (belt slip?)', direction: 'low', activation: '8.000', clear: '10.000', dwellSec: 120, maxGapSec: 60 });

  // ---- telemetry ----
  const ingestAll = (token: string, all: ReturnType<typeof simulate>) => {
    const src = svc.sourceForToken(token);
    all.sort((x, y) => Date.parse(x.eventAt) - Date.parse(y.eventAt));
    for (let i = 0; i < all.length; i += 500) svc.ingest(src, all.slice(i, i + 500));
  };
  const step = 10;
  const count = (hours * 3600) / step;
  const start = Math.floor((now - hours * 3600_000) / 10_000) * 10_000;
  const firstSeq = Math.floor(start / 10_000);
  const at = (hoursAgo: number) => Math.floor(count - (hoursAgo * 3600) / step);
  const vib = simulate({ seed: 69, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: start, stepSec: step, count, base: 3.2, noise: 0.4, firstSeq,
    faults: [{ from: at(3), to: at(2.6), delta: 5.1 }], dropouts: [{ from: at(9), to: at(8.67) }] });
  const temp = simulate({ seed: 70, sourceId: 'sim-rvb-01', channelId: 'p101-temp', unit: 'degC', startMs: start, stepSec: step, count, base: 48, noise: 0.8, firstSeq,
    faults: [{ from: at(3), to: at(2.4), delta: 6 }], dropouts: [{ from: at(9), to: at(8.67) }] });
  for (const x of temp) x.sampleId = x.sampleId.replace('sim-rvb-01-', 'sim-rvb-01-t-');
  ingestAll(s.sourceTokens['sim-rvb-01'], [...vib, ...temp]);
  const cur = simulate({ seed: 71, sourceId: 'sim-ngd-01', channelId: 'f301-current', unit: 'A', startMs: start, stepSec: 30, count: count / 3, base: 12.5, noise: 0.6, firstSeq,
    faults: [{ from: Math.floor(at(5) / 3), to: Math.floor(at(4.7) / 3), delta: -6 }] });
  ingestAll(s.sourceTokens['sim-ngd-01'], cur);
  svc.db.prepare("UPDATE channel SET expected_interval_sec = 30 WHERE id = 'f301-current'").run();

  // ---- three weeks of past work at Riverbend ----
  let t = now - days * 86_400_000;
  svc.clock = { now: () => t };
  const ravi = { userId: 'ravi', requestId: 'seed' };
  const techs = ['meera', 'tomas'];
  const answers = (i: number) => {
    const v = (2.6 + ((i * 37) % 30) / 10).toFixed(2);
    const high = Number(v) >= 7.1;
    return { vibration: v, bearing_temp: (44 + (i % 9)).toFixed(1), seal_leak: i % 5 === 0, ...(i % 5 === 0 ? { leak_rate: 'drip' } : {}), guard_ok: true, ...(high ? { next_check: '2026-12-31', notes: 'High reading, rechecking.' } : {}) };
  };
  const assets = [s.assets.p101, s.assets.p102, s.assets.c201];
  try {
    for (let d = days; d >= 1; d--) {
      const dayStart = now - d * 86_400_000;
      for (let k = 0; k < 2; k++) {
        const i = d * 2 + k;
        t = dayStart - 2 * 86_400_000; // created two days ahead
        const due = dayStart + (k + 1) * 3 * 3600_000;
        const o = svc.createOrder(ravi, 'RVB', { assetId: assets[i % 3], templateId: s.templateId, title: `${k ? 'Lubrication round' : 'Condition check'} ${new Date(due).toISOString().slice(5, 10)}`, dueAt: new Date(due).toISOString(), kind: k ? 'planned' : 'corrective' });
        let v = o.version;
        if (i % 11 === 0) {
          t += 3600_000;
          svc.orderAction(ravi, 'RVB', o.id, 'cancel', v, { reason: 'Duplicate of a planned job' });
          continue;
        }
        if (d <= 2 && k === 1) continue; // a little open backlog
        const tech = techs[i % 2];
        t = due - 3 * 3600_000;
        v = (svc.orderAction(ravi, 'RVB', o.id, 'assign', v, { technician: tech, start: new Date(due - 3600_000).toISOString(), end: new Date(due).toISOString() }).body as any).version;
        const late = i % 7 === 0;
        t = due - 2 * 3600_000 + (late ? 6 * 3600_000 : 0);
        v = (svc.orderAction({ userId: tech }, 'RVB', o.id, 'start', v, {}).body as any).version;
        t += 40 * 60_000;
        v = (svc.orderAction({ userId: tech }, 'RVB', o.id, 'submit', v, { answers: answers(i) }).body as any).version;
        t += 30 * 60_000;
        if (i % 13 === 0) {
          v = (svc.orderAction(ravi, 'RVB', o.id, 'reopen', v, { reason: 'Add a photo reference in the notes' }).body as any).version;
          t += 30 * 60_000;
          v = (svc.orderAction({ userId: tech }, 'RVB', o.id, 'submit', v, { answers: { ...answers(i), notes: 'Photo ref IMG-0042 (fictional).' } }).body as any).version;
          t += 20 * 60_000;
        }
        svc.orderAction(ravi, 'RVB', o.id, 'approve', v, {});
      }
    }
  } finally {
    svc.clock = realClock;
  }
  // Work happening today: one inspection in progress (Meera) and one assigned job (Tomas).
  const today = svc.clock.now();
  const live = svc.createOrder(ravi, 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title: 'Condition check (today)', dueAt: new Date(today + 4 * 3600_000).toISOString(), kind: 'corrective' });
  const lv = (svc.orderAction(ravi, 'RVB', live.id, 'assign', live.version, { technician: 'meera', start: new Date(today + 3600_000).toISOString(), end: new Date(today + 2 * 3600_000).toISOString() }).body as any).version;
  svc.orderAction({ userId: 'meera' }, 'RVB', live.id, 'start', lv, {});
  const next = svc.createOrder(ravi, 'RVB', { assetId: s.assets.p102, templateId: s.templateId, title: 'Lubrication round (today)', dueAt: new Date(today + 6 * 3600_000).toISOString(), kind: 'planned' });
  svc.orderAction(ravi, 'RVB', next.id, 'assign', next.version, { technician: 'tomas', start: new Date(today + 4 * 3600_000).toISOString(), end: new Date(today + 5 * 3600_000).toISOString() });
  svc.runPlanner(asha, 'RVB');
  svc.runPlanner(asha, 'NGD');
  return s;
}
