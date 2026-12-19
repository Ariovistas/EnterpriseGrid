// EnterpriseGrid beta UI. Plain ES modules, no build step.
// The inspection form imports the same compiled evaluator the API runs on submit (/lib/schema.js),
// so the form shows the same errors the server would return.
import { evaluate, errorText } from '/lib/schema.js';
import { localToUtc, formatLocal } from '/lib/time.js';

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const state = { me: null, site: null, tab: 'work', channel: 'p101-vib', stream: null };
const TABS = [['work', 'Work orders'], ['assets', 'Assets'], ['planner', 'Planner'], ['calendar', 'Calendar'], ['telemetry', 'Telemetry'], ['alerts', 'Alerts'], ['report', 'Report'], ['audit', 'Audit']];

async function api(method, url, body, headers = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' ? { 'X-EG-CSRF': '1' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw Object.assign(new Error(data?.message ?? res.statusText), { status: res.status, data });
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 3500);
}

const role = () => state.me?.sites.find((s) => s.id === state.site)?.role;
const isManager = () => ['admin', 'manager'].includes(role());
const site = () => state.me.sites.find((s) => s.id === state.site);
const S = (p) => `/api/sites/${state.site}${p}`;
const local = (iso) => (iso ? formatLocal(Date.parse(iso), site().tz) : '');
const pill = (s) => `<span class="pill s-${esc(s)}">${esc(s)}</span>`;

// ---------- shell ----------

async function boot() {
  try {
    state.me = await api('GET', '/api/me');
  } catch {
    return showLogin();
  }
  state.site = state.site && state.me.sites.some((s) => s.id === state.site) ? state.site : state.me.sites[0]?.id;
  renderShell();
  openStream();
  await render();
}

async function showLogin() {
  $('#sitebox').innerHTML = '';
  $('#userbox').innerHTML = '';
  $('#tabs').innerHTML = '';
  const users = await api('GET', '/api/users');
  $('#main').innerHTML = `<div class="login"><h2>Sign in as a demo user</h2><p class="muted small">Stand-in for the plan's Keycloak sign-in. Each user has different sites and roles.</p>${users.map((u) => `<button class="ghost" data-user="${esc(u.id)}"><b>${esc(u.name)}</b><br><span class="muted small">${esc(u.roles)}</span></button>`).join('')}</div>`;
  $('#main').onclick = async (e) => {
    const b = e.target.closest('[data-user]');
    if (!b) return;
    await api('POST', '/api/session', { user: b.dataset.user });
    $('#main').onclick = null;
    boot();
  };
}

function renderShell() {
  $('#sitebox').innerHTML = `<label class="small" for="site">Site</label><select id="site">${state.me.sites.map((s) => `<option value="${esc(s.id)}" ${s.id === state.site ? 'selected' : ''}>${esc(s.code)} · ${esc(s.name)} (${esc(s.role)})</option>`).join('')}</select>`;
  $('#site').onchange = (e) => {
    state.site = e.target.value; // switching sites drops the old site's view and stream
    closeDrawer();
    openStream();
    render();
  };
  $('#userbox').innerHTML = `<span class="small">${esc(state.me.name)}</span> <button class="ghost" id="logout">Sign out</button>`;
  $('#logout').onclick = async () => {
    await api('DELETE', '/api/session');
    state.stream?.close();
    state.me = null;
    showLogin();
  };
  $('#tabs').innerHTML = TABS.map(([id, label]) => `<button data-tab="${id}" ${state.tab === id ? 'aria-current="page"' : ''}>${label}</button>`).join('');
  $('#tabs').onclick = (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    state.tab = b.dataset.tab;
    for (const x of $('#tabs').children) x.removeAttribute('aria-current');
    b.setAttribute('aria-current', 'page');
    render();
  };
}

function openStream() {
  state.stream?.close();
  const es = new EventSource(S('/stream'));
  let pending;
  const cares = { work: ['work_order', 'asset', 'template'], assets: ['asset'], planner: ['plan', 'work_order'], calendar: ['work_order'], telemetry: ['telemetry', 'alert'], alerts: ['alert'], report: ['work_order', 'alert'], audit: ['work_order', 'asset', 'template', 'plan', 'alert'] };
  es.addEventListener('invalidate', (ev) => {
    const kind = JSON.parse(ev.data).kind;
    if (!cares[state.tab]?.includes(kind)) return;
    clearTimeout(pending);
    pending = setTimeout(() => render(true), 300); // batch bursts of updates
  });
  state.stream = es;
}

async function render(fromStream = false) {
  const views = { work: viewWork, assets: viewAssets, planner: viewPlanner, calendar: viewCalendar, telemetry: viewTelemetry, alerts: viewAlerts, report: viewReport, audit: viewAudit };
  if (fromStream && document.activeElement && $('#main').contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return; // don't wipe typing
  try {
    await views[state.tab]();
  } catch (e) {
    $('#main').innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
  if (!$('#drawer').hidden && state.openOrder && !fromStream) await openOrder(state.openOrder);
}

// ---------- work orders ----------

async function viewWork() {
  const [orders, assets, templates] = await Promise.all([api('GET', S('/orders')), api('GET', S('/assets')), api('GET', S('/templates'))]);
  const equip = assets.filter((a) => a.kind === 'equipment');
  $('#main').innerHTML = `<h2>Work orders</h2>
    ${isManager() ? `<details><summary>New corrective work order</summary><form id="neworder" class="row">
      <div><label for="no-asset">Asset</label><select id="no-asset">${equip.map((a) => `<option value="${esc(a.id)}">${esc(a.code)} · ${esc(a.name)}</option>`).join('')}</select></div>
      <div><label for="no-tpl">Inspection template</label><select id="no-tpl">${templates.map((t) => `<option value="${esc(t.id)}">${esc(t.title)} v${t.version}</option>`).join('')}</select></div>
      <div><label for="no-title">Title</label><input id="no-title" required value="Check unusual noise"></div>
      <div><label for="no-due">Due (site time)</label><input id="no-due" type="datetime-local" required></div>
      <div><button class="act">Create</button></div></form></details>` : ''}
    <table><thead><tr><th>Due (site time)</th><th>Title</th><th>Asset</th><th>Status</th><th>Assignee</th></tr></thead><tbody>
    ${orders.map((o) => `<tr class="click" tabindex="0" data-order="${esc(o.id)}"><td class="${o.overdue ? 'overdue' : ''}">${esc(local(o.dueAt))}${o.overdue ? ' · overdue' : ''}</td><td>${esc(o.title)}</td><td>${esc(o.assetCode)}</td><td>${pill(o.status)}</td><td>${esc(o.assignee ?? '')}</td></tr>`).join('')}
    </tbody></table>`;
  const tbody = $('#main tbody');
  const open = (e) => {
    const r = e.target.closest('[data-order]');
    if (r && (e.type === 'click' || e.key === 'Enter')) openOrder(r.dataset.order);
  };
  tbody.onclick = open;
  tbody.onkeydown = open;
  const f = $('#neworder');
  if (f) {
    f.onsubmit = async (e) => {
      e.preventDefault();
      const [d, t] = $('#no-due').value.split('T');
      try {
        const o = await api('POST', S('/orders'), { assetId: $('#no-asset').value, templateId: $('#no-tpl').value, title: $('#no-title').value, dueAt: new Date(localToUtc(d, t, site().tz).ms).toISOString() });
        toast(`Created ${o.title}`);
        await viewWork();
        openOrder(o.id);
      } catch (err) {
        toast(err.message);
      }
    };
  }
}

function closeDrawer() {
  $('#drawer').hidden = true;
  state.openOrder = null;
}

async function openOrder(id) {
  state.openOrder = id;
  const o = await api('GET', S(`/orders/${id}`));
  const me = state.me.id;
  const d = $('#drawer');
  d.hidden = false;
  const canAct = (a) => ({
    assign: isManager() && ['OPEN', 'ASSIGNED'].includes(o.status),
    start: o.assignee === me && o.status === 'ASSIGNED',
    submit: o.assignee === me && o.status === 'IN_PROGRESS',
    approve: isManager() && o.status === 'SUBMITTED',
    reopen: isManager() && ['SUBMITTED', 'APPROVED'].includes(o.status),
    cancel: isManager() && ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'SUBMITTED'].includes(o.status),
  })[a];
  const last = o.submissions[o.submissions.length - 1];
  d.innerHTML = `<button class="ghost" id="close">Close</button>
    <h2>${esc(o.title)}</h2>
    <p>${pill(o.status)} · ${esc(o.asset.code)} ${esc(o.asset.name)} · due ${esc(local(o.dueAt))} · version ${o.version}</p>
    <p class="small muted">Template "${esc(o.template.title)}" v${o.template.version} · hash ${esc(o.template.hash.slice(0, 12))}…</p>
    ${o.assignment ? `<p>Assigned to <b>${esc(o.assignment.technician)}</b>, ${esc(o.assignment.local)}</p>` : ''}
    <div id="actions">
      ${canAct('start') ? '<button class="act" data-a="start">Start work</button>' : ''}
      ${canAct('approve') ? '<button class="act" data-a="approve">Approve</button>' : ''}
      ${canAct('reopen') ? '<button class="ghost" data-a="reopen">Reopen…</button>' : ''}
      ${canAct('cancel') ? '<button class="ghost" data-a="cancel">Cancel…</button>' : ''}
    </div>
    ${canAct('assign') ? `<fieldset><legend>Assign</legend><div class="row">
      <div><label for="as-tech">Technician</label><select id="as-tech"></select></div>
      <div><label for="as-start">Start (site time)</label><input id="as-start" type="datetime-local"></div>
      <div><label for="as-dur">Minutes</label><input id="as-dur" type="number" min="15" step="15" value="60"></div></div>
      <button class="ghost" id="as-check">Check slot</button><button class="act" id="as-go">Assign</button><div id="as-out" class="small"></div></fieldset>` : ''}
    ${canAct('submit') ? `<fieldset><legend>Inspection</legend><form id="insp"></form><button class="act" id="insp-go">Submit inspection</button></fieldset>` : ''}
    ${last ? `<h3>Submitted answers (revision ${last.revision})</h3><pre>${esc(JSON.stringify(last.answers, null, 2))}</pre>` : ''}
    <h3>History</h3><table><tbody>${o.events.map((e) => `<tr><td class="small">${esc(local(e.at))}</td><td>${esc(e.actor)}</td><td>${esc(e.action)}</td><td>${esc(e.from ?? '')} → ${esc(e.to)}${e.reason ? `<div class="small muted">${esc(e.reason)}</div>` : ''}</td></tr>`).join('')}</tbody></table>`;
  $('#close').onclick = closeDrawer;
  const act = async (a, body = {}) => {
    try {
      await api('POST', S(`/orders/${id}/${a}`), body, { 'If-Match': String(o.version), 'Idempotency-Key': crypto.randomUUID() });
      toast(`${a} done`);
      await render();
    } catch (err) {
      const extra = err.data?.errors ? ': ' + err.data.errors.map((x) => `${x.fieldId} ${errorText(x)}`).join('; ') : '';
      toast(err.message + extra);
    }
  };
  $('#actions').onclick = (e) => {
    const a = e.target.dataset?.a;
    if (!a) return;
    if (a === 'reopen' || a === 'cancel') {
      const reason = prompt(`Reason to ${a}:`);
      if (reason) act(a, { reason });
    } else act(a);
  };
  if (canAct('assign')) {
    const techs = await api('GET', S('/technicians'));
    $('#as-tech').innerHTML = techs.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
    const slot = () => {
      const [d, t] = $('#as-start').value.split('T');
      const start = localToUtc(d, t, site().tz).ms;
      return { technician: $('#as-tech').value, start: new Date(start).toISOString(), end: new Date(start + Number($('#as-dur').value) * 60000).toISOString() };
    };
    $('#as-check').onclick = async () => {
      try {
        const p = await api('POST', S('/slots/preview'), slot());
        $('#as-out').innerHTML = (p.ok ? '<span class="s-APPROVED">Free.</span>' : `<span class="err">Conflicts: ${p.conflicts.map((c) => esc(`${c.title} ${local(c.start)}`)).join('; ')}</span>`) + (p.suggestions.length ? `<div>Free that day: ${p.suggestions.map((s) => esc(s.local)).join(', ')}</div>` : '');
      } catch (err) {
        $('#as-out').textContent = err.message;
      }
    };
    $('#as-go').onclick = () => act('assign', slot());
  }
  if (canAct('submit')) renderInspection(o, (answers) => act('submit', { answers, templateHash: o.template.hash }));
}

function renderInspection(o, onSubmit) {
  const t = o.template.compiled;
  const answers = {};
  const form = $('#insp');
  const draw = () => {
    const r = evaluate(t, answers);
    const errs = new Map();
    for (const e of r.errors) errs.set(e.fieldId, [...(errs.get(e.fieldId) ?? []), errorText(e)]);
    form.innerHTML = t.fields.filter((f) => r.visible.includes(f.id)).map((f) => {
      const id = `f-${f.id}`;
      const v = answers[f.id];
      const lab = `<label for="${id}">${esc(f.label)}${f.unit ? ` (${esc(f.unit)})` : ''}${f.required ? ' *' : ''}</label>`;
      let input;
      if (f.type === 'boolean') input = `<select id="${id}" data-f="${f.id}" data-t="boolean"><option value="">–</option><option value="true" ${v === true ? 'selected' : ''}>Yes</option><option value="false" ${v === false ? 'selected' : ''}>No</option></select>`;
      else if (f.type === 'enum') input = `<select id="${id}" data-f="${f.id}"><option value="">–</option>${f.options.map((x) => `<option ${v === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>`;
      else if (f.type === 'text') input = `<textarea id="${id}" data-f="${f.id}" rows="2" maxlength="${f.maxLength}">${esc(v ?? '')}</textarea>`;
      else input = `<input id="${id}" data-f="${f.id}" ${f.type === 'date' ? 'type="date"' : 'inputmode="decimal"'} value="${esc(v ?? '')}">`;
      return `<div>${lab}${input}${(errs.get(f.id) ?? []).map((m) => `<div class="err">${esc(m)}</div>`).join('')}</div>`;
    }).join('');
    $('#insp-go').disabled = !r.valid;
    return r;
  };
  form.onchange = (e) => {
    const el = e.target;
    const id = el.dataset.f;
    if (!id) return;
    if (el.value === '') delete answers[id];
    else answers[id] = el.dataset.t === 'boolean' ? el.value === 'true' : el.value;
    const focus = el.id;
    draw();
    document.getElementById(focus)?.focus();
  };
  draw();
  $('#insp-go').onclick = () => {
    const r = draw();
    if (r.valid) onSubmit(answers);
  };
}

// ---------- assets ----------

async function viewAssets() {
  const assets = await api('GET', S('/assets?archived=1'));
  const kids = (p) => assets.filter((a) => a.parent_id === p).sort((x, y) => x.code.localeCompare(y.code));
  const rows = [];
  const walk = (p, depth) => kids(p).forEach((a) => (rows.push([a, depth]), walk(a.id, depth + 1)));
  walk(null, 0);
  const pad = (n) => '\u00a0\u00a0\u00a0\u00a0'.repeat(n);
  $('#main').innerHTML = `<h2>Assets</h2>
    ${isManager() ? `<details><summary>Add an asset</summary><form id="newasset" class="row">
      <div><label for="na-code">Code</label><input id="na-code" required placeholder="P-104"></div>
      <div><label for="na-name">Name</label><input id="na-name" required></div>
      <div><label for="na-kind">Kind</label><select id="na-kind"><option>equipment</option><option>area</option><option>facility</option></select></div>
      <div><label for="na-parent">Parent</label><select id="na-parent"><option value="">(none)</option>${assets.filter((a) => a.status === 'active').map((a) => `<option value="${esc(a.id)}">${esc(a.code)} · ${esc(a.name)}</option>`).join('')}</select></div>
      <div><label for="na-crit">Criticality</label><select id="na-crit"><option>A</option><option>B</option><option selected>C</option></select></div>
      <div><button class="act">Add</button></div></form></details>` : ''}
    <table><thead><tr><th>Code</th><th>Name</th><th>Kind</th><th>Class</th><th>Criticality</th><th>Status</th><th></th></tr></thead><tbody>
    ${rows.map(([a, d]) => `<tr><td>${pad(d)}${esc(a.code)}</td><td>${esc(a.name)}</td><td>${esc(a.kind)}</td><td>${esc(a.class)}</td><td>${esc(a.criticality)}</td><td>${esc(a.status)}</td><td>${isManager() && a.status === 'active' ? `<button class="ghost" data-archive="${esc(a.id)}" data-v="${a.version}">Archive…</button>` : ''}</td></tr>`).join('')}
    </tbody></table>`;
  const f = $('#newasset');
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', S('/assets'), { code: $('#na-code').value, name: $('#na-name').value, kind: $('#na-kind').value, parentId: $('#na-parent').value || null, criticality: $('#na-crit').value });
      toast('Asset added');
      viewAssets();
    } catch (err) {
      toast(err.message);
    }
  };
  $('#main tbody').onclick = async (e) => {
    const b = e.target.closest('[data-archive]');
    if (!b) return;
    const reason = prompt('Reason for archiving:');
    if (!reason) return;
    try {
      await api('POST', S(`/assets/${b.dataset.archive}/archive`), { reason }, { 'If-Match': b.dataset.v });
      viewAssets();
    } catch (err) {
      toast(err.message);
    }
  };
}

// ---------- planner and calendar ----------

async function viewPlanner() {
  const plans = await api('GET', S('/plans'));
  $('#main').innerHTML = `<h2>Preventive plans</h2>
    <p class="muted small">Occurrences come from the anchor date in the site's time zone (${esc(site().tz)}). Running the planner twice never makes duplicates.</p>
    <table><thead><tr><th>Plan</th><th>Asset</th><th>Repeats</th><th>Anchor</th><th>Occurrences made</th></tr></thead><tbody>
    ${plans.map((p) => `<tr><td>${esc(p.title)}</td><td>${esc(p.asset_code)}</td><td>every ${p.interval} ${esc(p.unit)}${p.interval > 1 ? 's' : ''} at ${esc(p.time)}</td><td>${esc(p.anchor_date)}</td><td>${p.occurrences}</td></tr>`).join('')}
    </tbody></table>
    ${isManager() ? '<p><button class="act" id="run">Run planner now</button></p><pre id="out" hidden></pre>' : ''}`;
  const b = $('#run');
  if (b) b.onclick = async () => {
    const r = await api('POST', S('/planner/run'), {});
    $('#out').hidden = false;
    $('#out').textContent = JSON.stringify(r, null, 2);
  };
}

async function viewCalendar() {
  const rows = await api('GET', S('/calendar'));
  $('#main').innerHTML = `<h2>Assignments</h2><p class="muted small">Slots are half-open: a slot ending at 10:00 and one starting at 10:00 do not clash.</p>
    <table><thead><tr><th>When (site time)</th><th>Technician</th><th>Work</th><th>Status</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="click" tabindex="0" data-order="${esc(r.orderId)}"><td>${esc(r.local)}</td><td>${esc(r.technicianName)}</td><td>${esc(r.title)}</td><td>${pill(r.status)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Nothing assigned yet.</td></tr>'}</tbody></table>`;
  $('#main tbody').onclick = (e) => {
    const r = e.target.closest('[data-order]');
    if (r) openOrder(r.dataset.order);
  };
}

// ---------- telemetry and alerts ----------

async function viewTelemetry() {
  const channels = await api('GET', S('/channels'));
  if (!channels.length) {
    $('#main').innerHTML = '<h2>Telemetry</h2><p class="muted">No channels at this site.</p>';
    return;
  }
  if (!channels.some((c) => c.id === state.channel)) state.channel = channels[0].id;
  const [series, rules] = await Promise.all([api('GET', S(`/channels/${state.channel}/series`)), api('GET', S('/rules'))]);
  $('#main').innerHTML = `<h2>Telemetry</h2>
    <div class="cards">${channels.map((c) => `<button class="card" data-ch="${esc(c.id)}" aria-pressed="${c.id === state.channel}">
      <div class="small muted">${esc(c.assetCode)} · ${c.simulated ? 'SIMULATED' : 'live'}</div><div>${esc(c.name)}</div>
      <div class="big">${c.latest ? esc(c.latest.value) : '–'} <span class="small">${esc(c.unit)}</span></div>
      <div class="small">${pill(c.freshness)} ${c.latest ? esc(local(c.latest.at)) : ''}</div></button>`).join('')}</div>
    <h3>${esc(series.channel.name)} · last hour, ${series.bucketSec} s buckets (band = min to max, line = mean)</h3>
    ${chart(series, rules.filter((r) => r.channelId === state.channel))}
    <p id="simbox" class="small muted"></p>`;
  $('.cards').onclick = (e) => {
    const c = e.target.closest('[data-ch]');
    if (c) (state.channel = c.dataset.ch), viewTelemetry();
  };
  let sim = null;
  try {
    sim = await api('GET', S('/simulator'));
  } catch {
    return;
  }
  $('#simbox').innerHTML = `Labeled simulator: one reading every ${sim.intervalSec} s, vibration fault <b>${sim.fault ? 'ON' : 'off'}</b>. ${isManager() ? `<button class="ghost" id="simtoggle">${sim.fault ? 'Stop the fault' : 'Start a vibration fault'}</button>` : ''}`;
  const b = $('#simtoggle');
  if (b) b.onclick = async () => {
    try {
      const r = await api('POST', S('/simulator'), { fault: !sim.fault });
      toast(r.fault ? 'Fault on: vibration rises; the alert activates after 60 s above 7.1 mm/s' : 'Fault off: vibration returns to normal');
      viewTelemetry();
    } catch (err) {
      toast(err.message);
    }
  };
}

function chart(series, rules) {
  const W = 900, H = 240, L = 44, R = 10, T = 10, B = 24;
  const b = series.buckets;
  if (!b.length) return '<p class="muted">No readings in this window.</p>';
  const t0 = Date.parse(series.from), t1 = Date.parse(series.to);
  const nums = b.flatMap((x) => [Number(x.min), Number(x.max)]).concat(rules.flatMap((r) => [Number(r.activation), Number(r.clear)]));
  let lo = Math.min(...nums), hi = Math.max(...nums);
  if (hi === lo) hi = lo + 1;
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const bw = Math.max(1, (series.bucketSec * 1000 / (t1 - t0)) * (W - L - R));
  // Draw each run of consecutive buckets separately so a gap stays a gap.
  const step = series.bucketSec * 1000;
  let bands = '', mean = '', prev = null;
  for (const k of b) {
    const t = Date.parse(k.bucketStart);
    bands += `<rect class="band" x="${x(t).toFixed(1)}" y="${y(Number(k.max)).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, y(Number(k.min)) - y(Number(k.max))).toFixed(1)}"/>`;
    mean += `${prev !== null && t - prev === step ? 'L' : 'M'}${(x(t) + bw / 2).toFixed(1)},${y(Number(k.mean)).toFixed(1)} `;
    prev = t;
  }
  const lines = rules.map((r) => `<line class="thr" x1="${L}" x2="${W - R}" y1="${y(Number(r.activation))}" y2="${y(Number(r.activation))}"/><text x="${W - R - 4}" y="${y(Number(r.activation)) - 3}" text-anchor="end">alert ${esc(r.activation)}</text><line class="clr" x1="${L}" x2="${W - R}" y1="${y(Number(r.clear))}" y2="${y(Number(r.clear))}"/><text x="${W - R - 4}" y="${y(Number(r.clear)) - 3}" text-anchor="end">clear ${esc(r.clear)}</text>`).join('');
  const ticks = [lo + pad, (lo + hi) / 2, hi - pad].map((v) => `<text x="${L - 4}" y="${y(v) + 4}" text-anchor="end">${v.toFixed(1)}</text>`).join('');
  const tl = [t0, (t0 + t1) / 2, t1].map((t, i) => `<text x="${x(t)}" y="${H - 6}" text-anchor="${['start', 'middle', 'end'][i]}">${esc(formatLocal(t, site().tz).slice(11, 16))}</text>`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.channel.name)}: ${b.length} buckets, latest mean ${esc(b[b.length - 1].mean)} ${esc(series.channel.unit)}">
    <line class="axis" x1="${L}" x2="${L}" y1="${T}" y2="${H - B}"/><line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>
    ${bands}<path class="mean" d="${mean}"/>${lines}${ticks}${tl}</svg>`;
}

async function viewAlerts() {
  const alerts = await api('GET', S('/alerts'));
  $('#main').innerHTML = `<h2>Alerts (advisory)</h2><p class="muted small">Acknowledging records that someone has seen an alert. It does not clear it; only readings back below the clear level resolve it. No data within the rule's max gap shows the condition as UNKNOWN.</p>
    <table><thead><tr><th>Rule</th><th>Status</th><th>Condition</th><th>First breach</th><th>Active since</th><th>Resolved</th><th>Acknowledged</th><th></th></tr></thead><tbody>
    ${alerts.map((a) => `<tr><td>${esc(a.rule)} v${a.ruleVersion}${a.simulated ? ' <span class="pill">simulated</span>' : ''}</td><td>${pill(a.status)}</td><td>${a.condition ? pill(a.condition) : ''}</td><td>${esc(local(a.firstBreachAt))}</td><td>${esc(local(a.activatedAt))} at ${esc(a.activatedValue)} ${esc(a.unit)}</td><td>${esc(local(a.resolvedAt))}</td><td>${a.acknowledged ? `${esc(a.ackBy)}: ${esc(a.ackNote)}` : ''}</td><td>${!a.acknowledged && role() !== 'viewer' ? `<button class="ghost" data-ack="${esc(a.key)}">Acknowledge…</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No alerts.</td></tr>'}</tbody></table>`;
  $('#main tbody').onclick = async (e) => {
    const b = e.target.closest('[data-ack]');
    if (!b) return;
    const note = prompt('Note (what you saw or did):');
    if (!note) return;
    try {
      await api('POST', S(`/alerts/${encodeURIComponent(b.dataset.ack)}/ack`), { note });
      viewAlerts();
    } catch (err) {
      toast(err.message);
    }
  };
}

// ---------- report and audit ----------

async function viewReport() {
  const r = await api('GET', S('/report'));
  $('#main').innerHTML = `<h2>Report · ${esc(r.site)} as of ${esc(local(r.asOf))}</h2>
    <table><tbody>${Object.entries(r.metrics).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</tbody></table>
    <h3>Definitions</h3><ul>${Object.entries(r.definitions).map(([k, v]) => `<li><b>${esc(k)}</b>: ${esc(v)}</li>`).join('')}</ul>
    <p><a href="${S('/report.csv')}?asOf=${encodeURIComponent(r.asOf)}">Download CSV</a></p>`;
}

async function viewAudit() {
  if (!isManager()) {
    $('#main').innerHTML = '<h2>Audit</h2><p class="muted">Only managers and admins can read the audit log.</p>';
    return;
  }
  const rows = await api('GET', S('/audit'));
  $('#main').innerHTML = `<h2>Audit log</h2><table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Resource</th><th>Version</th><th>Reason</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td class="small">${esc(local(r.at))}</td><td>${esc(r.actor)}</td><td>${esc(r.action)}</td><td class="small">${esc(r.resource)} ${esc(r.resourceId)}</td><td>${esc(r.version ?? '')}</td><td>${esc(r.reason ?? '')}</td></tr>`).join('')}</tbody></table>`;
}

boot();
