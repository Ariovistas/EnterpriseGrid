import { Component, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SitePage } from './base';
import { TPipe, WhenPipe } from '../core/t.pipe';
import { LineChart, Pt } from '../core/chart';
import { ApiProblem } from '../core/api';

@Component({
  selector: 'eg-telemetry',
  imports: [TPipe, WhenPipe, FormsModule, LineChart],
  template: `
    <h1>{{ 'tele.title' | t }}</h1>
    <p class="banner info small">{{ 'app.advisory' | t }}</p>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    <div class="toolbar">
      <select [(ngModel)]="channelId" (ngModelChange)="reload()" aria-label="Channel">
        @for (c of channels(); track c.id) { <option [value]="c.id">{{ c.name }} ({{ c.unit }})</option> }
      </select>
      <div class="seg" role="group" [attr.aria-label]="'tele.range' | t">
        @for (r of ranges; track r.h) { <button type="button" [class.on]="hours === r.h" (click)="hours = r.h; reload()">{{ r.label }}</button> }
      </div>
      <label class="check"><input type="checkbox" [(ngModel)]="asTable" /> {{ 'tele.table' | t }}</label>
      <span class="spacer"></span>
      @if (s.canManage() && sim()) {
        <button type="button" [class.danger]="!sim().fault" (click)="toggleFault()">{{ (sim().fault ? 'tele.fault_off' : 'tele.fault_on') | t }}</button>
      }
    </div>
    <section class="card">
      @if (series(); as sr) {
        <h2>{{ sr.channel.name }} @if (sr.channel.simulated) { <span class="pill sim">{{ 'common.simulated' | t }}</span> }&nbsp;<span class="muted small">{{ sr.source }} · {{ sr.bucketSec }} s buckets</span></h2>
        @if (asTable) {
          <div class="scroll"><table class="table small"><thead><tr><th>Bucket</th><th>n</th><th>min</th><th>mean</th><th>max</th></tr></thead>
            <tbody>@for (b of sr.buckets; track b.bucketStart) { <tr><td>{{ b.bucketStart | when }}</td><td>{{ b.count }}</td><td>{{ b.min }}</td><td>{{ b.mean }}</td><td>{{ b.max }}</td></tr> }</tbody></table></div>
        } @else {
          <eg-line-chart [points]="points()" [thresholds]="thresholds()" [gapMs]="sr.bucketSec * 2000" [zone]="s.site()?.tz ?? 'UTC'" [label]="summary()" />
        }
        <p class="small muted">{{ summary() }}</p>
      }
    </section>
    <div class="grid2">
      <section class="card">
        <h2>{{ 'tele.alerts' | t }}</h2>
        <table class="table small">
          <thead><tr><th>{{ 'common.status' | t }}</th><th>Rule</th><th>Activated</th><th>Resolved</th><th>{{ 'common.actions' | t }}</th></tr></thead>
          <tbody>
            @for (a of alerts(); track a.key) {
              <tr>
                <td><span class="pill" [class.bad]="a.status === 'ACTIVE'">{{ a.status }}</span> @if (a.closedReason) { <span class="tag">{{ a.closedReason }}</span> }</td>
                <td>{{ a.rule }} <span class="tag">v{{ a.ruleVersion }}</span><br /><span class="muted">{{ a.activatedValue }} {{ a.unit }}</span></td>
                <td>{{ a.activatedAt | when }}</td>
                <td>{{ a.resolvedAt | when }}</td>
                <td>
                  @if (a.acknowledged) { <span class="muted">{{ 'tele.acknowledged' | t }} · {{ a.ackBy }}</span> }
                  @else if (s.role() !== 'viewer') { <button type="button" class="small-btn" (click)="ack(a)">{{ 'tele.ack' | t }}</button> }
                  @if (a.review) { <div class="muted">✓ {{ a.review.by }}: {{ a.review.note }}</div> }
                  @else if (s.canManage() && a.status === 'RESOLVED') { <button type="button" class="small-btn" (click)="review(a)">{{ 'tele.review' | t }}</button> }
                </td>
              </tr>
            } @empty { <tr><td colspan="5" class="muted">{{ 'common.empty' | t }}</td></tr> }
          </tbody>
        </table>
        <label class="field"><span>{{ 'common.note' | t }}</span><input [(ngModel)]="note" placeholder="Used for acknowledge and review" /></label>
      </section>
      <section class="card">
        <h2>{{ 'tele.rules' | t }}</h2>
        @for (r of rules(); track r.id) {
          <article class="plan">
            <h3>{{ r.name }} <span class="tag">v{{ r.version }}</span> <span class="pill" [class.bad]="r.phase === 'ACTIVE'">{{ r.phase }}</span></h3>
            <p class="small muted">{{ r.direction }} · {{ 'tele.activation' | t }} {{ r.activation }} · {{ 'tele.clear' | t }} {{ r.clear }} · {{ 'tele.dwell' | t }} {{ r.dwellSec }} · {{ 'tele.eval_lag' | t }} {{ r.evaluatedUpTo | when }}</p>
            @if (s.canManage()) {
              <form class="row wrap" (submit)="$event.preventDefault(); saveRule(r)">
                <label class="field"><span>{{ 'tele.activation' | t }}</span><input [(ngModel)]="edits[r.id].activation" [name]="'act' + r.id" /></label>
                <label class="field"><span>{{ 'tele.clear' | t }}</span><input [(ngModel)]="edits[r.id].clear" [name]="'clr' + r.id" /></label>
                <label class="field grow"><span>{{ 'common.reason' | t }}</span><input [(ngModel)]="edits[r.id].reason" [name]="'rsn' + r.id" /></label>
                <button type="submit">{{ 'common.save' | t }}</button>
              </form>
            }
          </article>
        }
      </section>
    </div>
  `,
})
export class Telemetry extends SitePage {
  readonly ranges = [{ h: 1, label: '1 h' }, { h: 6, label: '6 h' }, { h: 24, label: '24 h' }];
  readonly channels = signal<any[]>([]);
  readonly series = signal<any>(null);
  readonly alerts = signal<any[]>([]);
  readonly rules = signal<any[]>([]);
  readonly sim = signal<any>(null);
  edits: Record<string, { activation: string; clear: string; reason: string }> = {};
  channelId = '';
  hours = 6;
  asTable = false;
  note = '';
  readonly points = computed<Pt[]>(() => (this.series()?.buckets ?? []).map((b: any) => ({ t: Date.parse(b.bucketStart), v: b.count ? Number(b.mean) : null, lo: b.count ? Number(b.min) : null, hi: b.count ? Number(b.max) : null })));
  readonly thresholds = computed(() =>
    this.rules()
      .filter((r) => r.channelId === this.channelId)
      .flatMap((r) => [
        { value: Number(r.activation), label: `${r.name}: ${r.activation}`, kind: 'act' as const },
        { value: Number(r.clear), label: `clear ${r.clear}`, kind: 'clear' as const },
      ]),
  );
  readonly summary = computed(() => {
    const sr = this.series();
    if (!sr) return '';
    const vals = sr.buckets.filter((b: any) => b.count);
    if (!vals.length) return this.s.t('tele.no_data');
    const min = Math.min(...vals.map((b: any) => Number(b.min)));
    const max = Math.max(...vals.map((b: any) => Number(b.max)));
    return this.s.t('tele.chart_summary', { name: sr.channel.name, count: sr.buckets.length, min, max, unit: sr.channel.unit });
  });
  protected async load() {
    const p = this.s.path();
    const [ch, al, ru] = await Promise.all([this.api.get<any[]>(`${p}/channels`), this.api.get<any[]>(`${p}/alerts`), this.api.get<any[]>(`${p}/rules`)]);
    this.channels.set(ch);
    this.alerts.set(al);
    this.rules.set(ru);
    for (const r of ru) this.edits[r.id] ??= { activation: r.activation, clear: r.clear, reason: '' };
    if (!ch.some((c) => c.id === this.channelId)) this.channelId = ch.find((c) => c.id.includes('vib'))?.id ?? ch[0]?.id ?? '';
    if (this.channelId) {
      const to = Date.now();
      this.series.set(await this.api.get(`${p}/channels/${this.channelId}/series?resolution=auto&from=${new Date(to - this.hours * 3600_000).toISOString()}&to=${new Date(to).toISOString()}`));
    }
    this.sim.set(await this.api.get(`${p}/simulator`).catch(() => null));
  }
  async toggleFault() {
    await this.act(() => this.api.post(this.s.path('/simulator'), { fault: !this.sim().fault }), 'Simulator updated');
  }
  async ack(a: any) {
    await this.act(() => this.api.post(this.s.path(`/alerts/${encodeURIComponent(a.key)}/ack`), { note: this.note }), this.s.t('tele.acknowledged'));
  }
  async review(a: any) {
    await this.act(() => this.api.post(this.s.path(`/alerts/${encodeURIComponent(a.key)}/review`), { note: this.note }), 'Review closed');
  }
  async saveRule(r: any) {
    const e = this.edits[r.id];
    try {
      await this.api.put(this.s.path(`/rules/${r.id}`), e, { 'If-Match': String(r.version) });
    } catch (err) {
      if (!(err instanceof ApiProblem && err.code === 'active_episode' && confirm('This rule has an active alert. Close it as "rule changed" and save?'))) {
        this.s.notify(this.s.error(err), 'error');
        return;
      }
      await this.api.put(this.s.path(`/rules/${r.id}`), { ...e, closeActive: true }, { 'If-Match': String(r.version) });
    }
    delete this.edits[r.id];
    this.s.notify('Rule saved as a new version');
    await this.reload();
  }
}
