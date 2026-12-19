import { Component, computed, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { SitePage } from './base';
import { TPipe, WhenPipe } from '../core/t.pipe';
import { ApiProblem } from '../core/api';
import { CompiledTemplate, errorText, evaluate, FieldDef } from '../../../../src/domain/schema';
import { ABSENT, Choice, mergeAnswers, MergeResult, resolveConflicts, scalesOf } from '../../../../src/domain/merge';
import { checkTransition, WorkAction } from '../../../../src/domain/workflow';

interface LocalDraft {
  base: Record<string, unknown>;
  baseVersion: number;
  answers: Record<string, unknown>;
  templateHash: string;
  savedAt: number;
}

@Component({
  selector: 'eg-order',
  imports: [TPipe, WhenPipe, FormsModule, RouterLink],
  template: `
    <p><a routerLink="/maintenance">← {{ 'maint.orders' | t }}</a></p>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    @if (order(); as o) {
      <h1>{{ o.title }} <span class="pill" [class]="'pill st-' + o.status">{{ 'status.' + o.status | t }}</span> @if (o.overdue) { <span class="pill bad">{{ 'maint.overdue' | t }}</span> }</h1>
      <p class="muted">{{ o.asset.code }} · {{ o.asset.name }} · {{ 'maint.due' | t }} {{ o.dueAt | when }} · {{ 'common.version' | t }} {{ o.version }} · {{ o.template.title }} v{{ o.template.version }}</p>
      <div class="grid2">
        <section class="card">
          <h2>{{ 'maint.inspection' | t }}</h2>
          @if (editable()) {
            <label class="check small"><input type="checkbox" [ngModel]="offline()" (ngModelChange)="setOffline($event)" /> {{ 'maint.offline_optin' | t }}</label>
            @if (localState()) { <p class="banner info small">{{ localState() }}</p> }
          }
          <form class="form" (submit)="$event.preventDefault()">
            @for (f of visibleFields(); track f.id) {
              <div class="field" [class.invalid]="errs()[f.id]">
                <label [for]="'f-' + f.id">{{ f.label }} @if (f.required) { <span aria-hidden="true">*</span> } @if (f.unit) { <span class="muted small">({{ f.unit }})</span> }</label>
                @switch (f.type) {
                  @case ('boolean') {
                    <select [id]="'f-' + f.id" [disabled]="!editable()" [ngModel]="answers()[f.id] === undefined ? '' : String(answers()[f.id])" (ngModelChange)="set(f, $event === '' ? undefined : $event === 'true')" [name]="f.id">
                      <option value="">—</option><option value="true">{{ 'common.yes' | t }}</option><option value="false">{{ 'common.no' | t }}</option>
                    </select>
                  }
                  @case ('enum') {
                    <select [id]="'f-' + f.id" [disabled]="!editable()" [ngModel]="answers()[f.id] ?? ''" (ngModelChange)="set(f, $event || undefined)" [name]="f.id">
                      <option value="">—</option>
                      @for (op of f.options ?? []; track op) { <option [value]="op">{{ op }}</option> }
                    </select>
                  }
                  @case ('date') {
                    <input type="date" [id]="'f-' + f.id" [disabled]="!editable()" [ngModel]="answers()[f.id] ?? ''" (ngModelChange)="set(f, $event || undefined)" [name]="f.id" />
                  }
                  @default {
                    <input [id]="'f-' + f.id" [attr.inputmode]="f.type === 'number' ? 'decimal' : null" [disabled]="!editable()" [ngModel]="answers()[f.id] ?? ''" (ngModelChange)="set(f, $event === '' ? undefined : $event)" [name]="f.id" />
                  }
                }
                @if (errs()[f.id]; as m) { <span class="err" role="alert">{{ m }}</span> }
              </div>
            }
          </form>
          @if (merge(); as m) {
            <div class="merge card" role="region" aria-label="Merge">
              <h3>{{ 'maint.merge_title' | t }}</h3>
              <table class="table">
                <thead><tr><th></th><th>{{ 'maint.merge_base' | t }}</th><th>{{ 'maint.merge_local' | t }}</th><th>{{ 'maint.merge_remote' | t }}</th></tr></thead>
                <tbody>
                  @for (c of m.conflicts; track c.field) {
                    <tr>
                      <th>{{ c.field }}</th>
                      @for (side of sides; track side) {
                        <td><label class="check"><input type="radio" [name]="'m-' + c.field" [checked]="choices[c.field] === side" (change)="choices[c.field] = side" /> {{ show(c[side]) }}</label></td>
                      }
                    </tr>
                  }
                </tbody>
              </table>
              <button type="button" class="primary" (click)="applyMerge()">{{ 'maint.merge_apply' | t }}</button>
            </div>
          }
          <div class="row">
            @if (editable()) {
              <button type="button" (click)="saveDraft()">{{ 'maint.save_draft' | t }}</button>
              <button type="button" class="primary" [disabled]="!result().valid" (click)="run('submit')">{{ 'maint.submit' | t }}</button>
            }
          </div>
          @for (sub of o.submissions; track sub.revision) {
            <details class="small"><summary>Submission {{ sub.revision }} · {{ sub.submittedBy }} · {{ sub.submittedAt | when }}</summary><pre>{{ json(sub.answers) }}</pre></details>
          }
        </section>
        <section class="card">
          <h2>{{ 'common.actions' | t }}</h2>
          @if (o.assignment; as a) { <p class="small">{{ 'maint.assignee' | t }}: <strong>{{ a.technician }}</strong> · {{ a.local }}</p> }
          @if (can('assign')) {
            <form class="form" (submit)="$event.preventDefault(); assign()">
              <label class="field"><span>{{ 'maint.assignee' | t }}</span>
                <select [(ngModel)]="tech" name="tech">@for (tc of techs(); track tc.id) { <option [value]="tc.id">{{ tc.name }}</option> }</select></label>
              <label class="field"><span>Start</span><input type="datetime-local" [(ngModel)]="start" name="start" /></label>
              <label class="field"><span>Hours</span><input type="number" min="0.5" step="0.5" [(ngModel)]="hours" name="hours" /></label>
              <div class="row">
                <button type="button" (click)="checkSlot()">{{ 'maint.propose_slot' | t }}</button>
                <button type="submit" class="primary">{{ 'action.assign' | t }}</button>
              </div>
              @if (slot(); as sl) {
                <p class="small" [class.bad-text]="sl.conflicts?.length">{{ sl.conflicts?.length ? ('maint.slot_busy' | t) : ('maint.slot_free' | t) }}</p>
                @if (sl.suggestions?.length) {
                  <p class="small">{{ 'maint.suggestions' | t }}: @for (g of sl.suggestions; track g.start) { <button type="button" class="link" (click)="useSlot(g.start)">{{ g.local }}</button> }</p>
                }
              }
            </form>
          }
          <div class="row wrap">
            @for (a of simple; track a) {
              @if (can(a)) { <button type="button" (click)="run(a)" [class.primary]="a === 'approve' || a === 'start'">{{ 'action.' + a | t }}</button> }
            }
          </div>
          @if (needsReason()) {
            <label class="field"><span>{{ 'common.reason' | t }}</span><input [(ngModel)]="reason" name="reason" placeholder="At least 3 characters" /></label>
            <div class="row wrap">
              @for (a of reasoned; track a) {
                @if (can(a)) { <button type="button" [class.danger]="a === 'cancel'" (click)="run(a)">{{ 'action.' + a | t }}</button> }
              }
            </div>
          }
          <h2>{{ 'maint.history' | t }}</h2>
          <ol class="timeline">
            @for (e of o.events; track e.seq) {
              <li><strong>{{ e.action }}</strong> {{ e.from ?? '·' }} → {{ e.to }} <span class="muted small">{{ e.actor }} · {{ e.at | when }}</span> @if (e.reason) { <em class="small">“{{ e.reason }}”</em> }</li>
            }
          </ol>
        </section>
      </div>
    } @else if (loading()) {
      <p class="muted">{{ 'common.loading' | t }}</p>
    }
  `,
})
export class OrderDetail extends SitePage {
  readonly id = input.required<string>();
  readonly order = signal<any>(null);
  readonly techs = signal<any[]>([]);
  readonly answers = signal<Record<string, unknown>>({});
  readonly serverVersion = signal(0);
  readonly serverAnswers = signal<Record<string, unknown>>({});
  readonly offline = signal(localStorage.getItem('eg.offline') === '1');
  readonly localState = signal('');
  readonly merge = signal<MergeResult | null>(null);
  readonly slot = signal<any>(null);
  readonly simple: WorkAction[] = ['start', 'approve'];
  readonly reasoned: WorkAction[] = ['reopen', 'unassign', 'cancel'];
  readonly sides: Choice[] = ['base', 'local', 'remote'];
  readonly String = String;
  choices: Record<string, Choice> = {};
  remoteForMerge = 0;
  tech = '';
  start = '';
  hours = 1;
  reason = '';

  readonly compiled = computed<CompiledTemplate | null>(() => this.order()?.template?.compiled ?? null);
  readonly result = computed(() => (this.compiled() ? evaluate(this.compiled()!, this.answers()) : { valid: false, visible: [], errors: [], normalized: {} }));
  readonly visibleFields = computed(() => (this.compiled()?.fields ?? []).filter((f) => this.result().visible.includes(f.id)));
  readonly errs = computed(() => Object.fromEntries(this.result().errors.filter((e) => this.answers()[e.fieldId] !== undefined || this.touched()).map((e) => [e.fieldId, errorText(e)])));
  readonly touched = signal(false);
  readonly editable = computed(() => this.order()?.status === 'IN_PROGRESS' && this.order()?.assignee === this.s.me()?.id);
  readonly needsReason = computed(() => this.reasoned.some((a) => this.can(a)));

  can(a: WorkAction) {
    const o = this.order();
    if (!o) return false;
    return checkTransition(o.status, a, { role: this.s.role(), isAssignee: o.assignee === this.s.me()?.id, reason: 'xxx' }).ok;
  }
  json(v: unknown) {
    return JSON.stringify(v, null, 2);
  }
  show(v: unknown) {
    return v === ABSENT ? '(empty)' : JSON.stringify(v);
  }
  private key() {
    return `eg.draft.${this.id()}`;
  }
  setOffline(on: boolean) {
    this.offline.set(on);
    localStorage.setItem('eg.offline', on ? '1' : '0');
    if (!on) localStorage.removeItem(this.key());
  }
  set(f: FieldDef, v: unknown) {
    const next = { ...this.answers() };
    if (v === undefined) delete next[f.id];
    else next[f.id] = v;
    this.answers.set(next);
    this.touched.set(true);
    if (this.offline()) this.keepLocal();
  }
  private keepLocal() {
    const d: LocalDraft = { base: this.serverAnswers(), baseVersion: this.serverVersion(), answers: this.answers(), templateHash: this.order().template.hash, savedAt: Date.now() };
    localStorage.setItem(this.key(), JSON.stringify(d));
    this.localState.set(this.s.t('maint.saved_locally'));
  }

  protected async load() {
    const [o, techs] = await Promise.all([this.api.get<any>(this.s.path(`/orders/${this.id()}`)), this.s.canManage() ? this.api.get<any[]>(this.s.path('/technicians')) : Promise.resolve([])]);
    this.order.set(o);
    this.techs.set(techs);
    if (!this.tech) this.tech = o.assignee ?? techs[0]?.id ?? '';
    if (!this.start) this.start = toLocalInput(Date.parse(o.dueAt) - 3600_000);
    if (o.status === 'IN_PROGRESS' && o.assignee === this.s.me()?.id) await this.loadDraft();
    else this.answers.set(o.submissions?.[o.submissions.length - 1]?.answers ?? {});
  }
  private async loadDraft() {
    const d = await this.api.get<any>(this.s.path(`/orders/${this.id()}/draft`));
    this.serverVersion.set(d.version);
    this.serverAnswers.set(d.answers ?? {});
    const raw = localStorage.getItem(this.key());
    const local: LocalDraft | null = raw ? JSON.parse(raw) : null;
    if (local && this.offline()) {
      this.answers.set(local.answers);
      if (local.baseVersion !== d.version) this.startMerge(local, d);
      else this.localState.set(this.s.t('maint.saved_locally'));
    } else if (!this.touched()) {
      this.answers.set(d.answers ?? {});
    }
  }
  async saveDraft() {
    const o = this.order();
    try {
      const d = await this.api.put<any>(this.s.path(`/orders/${o.id}/draft`), { answers: this.answers(), templateHash: o.template.hash }, { 'If-Match': String(this.serverVersion()) });
      this.serverVersion.set(d.version);
      this.serverAnswers.set(d.answers);
      localStorage.removeItem(this.key());
      this.localState.set(this.s.t('maint.synced'));
      this.s.notify(this.s.t('maint.synced'));
    } catch (e) {
      if (e instanceof ApiProblem && e.status === 412) {
        this.startMerge({ base: this.serverAnswers(), baseVersion: this.serverVersion(), answers: this.answers(), templateHash: o.template.hash, savedAt: Date.now() }, e.body['current']);
      } else if (e instanceof ApiProblem && e.code === 'offline' && this.offline()) {
        this.keepLocal();
        this.s.notify(this.s.t('error.offline'), 'error');
      } else this.s.notify(this.s.error(e), 'error');
    }
  }
  private startMerge(local: LocalDraft, remote: { version: number; answers: Record<string, unknown> }) {
    const r = mergeAnswers(local.base, local.answers, remote.answers ?? {}, scalesOf(this.compiled()!));
    this.remoteForMerge = remote.version;
    this.serverVersion.set(remote.version);
    this.serverAnswers.set(remote.answers ?? {});
    if (!r.conflicts.length) {
      this.answers.set(r.merged);
      this.saveDraft();
      return;
    }
    this.choices = Object.fromEntries(r.conflicts.map((c) => [c.field, 'local' as Choice]));
    this.merge.set(r);
  }
  applyMerge() {
    this.answers.set(resolveConflicts(this.merge()!, this.choices));
    this.merge.set(null);
    this.saveDraft();
  }
  async checkSlot() {
    const st = new Date(this.start).getTime();
    try {
      this.slot.set(await this.api.post(this.s.path('/slots/preview'), { technician: this.tech, start: new Date(st).toISOString(), end: new Date(st + this.hours * 3600_000).toISOString() }));
    } catch (e) {
      this.s.notify(this.s.error(e), 'error');
    }
  }
  useSlot(iso: string) {
    this.start = toLocalInput(Date.parse(iso));
    this.slot.set(null);
  }
  async assign() {
    const st = new Date(this.start).getTime();
    await this.run('assign', { technician: this.tech, start: new Date(st).toISOString(), end: new Date(st + this.hours * 3600_000).toISOString() });
  }
  async run(a: WorkAction, extra: Record<string, unknown> = {}) {
    const o = this.order();
    const body: Record<string, unknown> = { ...extra };
    if (this.reasoned.includes(a)) body['reason'] = this.reason;
    if (a === 'submit') {
      this.touched.set(true);
      if (!this.result().valid) return;
      body['answers'] = this.answers();
    }
    const ok = await this.act(() => this.api.post(this.s.path(`/orders/${o.id}/${a}`), body, { 'If-Match': String(o.version), 'Idempotency-Key': crypto.randomUUID() }), this.s.t('action.' + a));
    if (ok) {
      this.reason = '';
      this.slot.set(null);
      if (a === 'submit') localStorage.removeItem(this.key());
    }
  }
}

function toLocalInput(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
