import { Component, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SitePage } from './base';
import { TPipe, WhenPipe } from '../core/t.pipe';
import { BarChart } from '../core/chart';

@Component({
  selector: 'eg-reports',
  imports: [TPipe, WhenPipe, FormsModule, BarChart],
  template: `
    <h1>{{ 'reports.title' | t }}</h1>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    <div class="toolbar">
      <label class="field inline"><span>From</span><input type="date" [(ngModel)]="from" (change)="reload()" /></label>
      <label class="field inline"><span>To</span><input type="date" [(ngModel)]="to" (change)="reload()" /></label>
      <span class="spacer"></span>
      @for (k of kinds; track k) { <button type="button" (click)="exportNow(k)">{{ 'reports.export_csv' | t }}: {{ k }}</button> }
    </div>
    <section class="card">
      <h2>{{ 'reports.trend' | t }} <span class="muted small">{{ 'reports.as_of' | t }} {{ trend()?.asOf | when }} · {{ trend()?.definitionsVersion }}</span></h2>
      <eg-bar-chart [values]="bars()" label="On-time compliance per site-local day" />
      <div class="scroll">
        <table class="table small">
          <thead><tr><th>Day ({{ trend()?.zone }})</th><th>Created</th><th>Approved</th><th>Canceled</th><th>Due</th><th>On time</th><th>{{ 'overview.compliance' | t }}</th><th>Open at end</th></tr></thead>
          <tbody>
            @for (d of trend()?.days ?? []; track d.day) {
              <tr><td>{{ d.day }}</td><td>{{ d.created }}</td><td>{{ d.approved }}</td><td>{{ d.canceled }}</td><td>{{ d.due }}</td><td>{{ d.approvedOnTime }}</td><td>{{ d.compliance }}</td><td>{{ d.backlogEnd }}</td></tr>
            }
          </tbody>
        </table>
      </div>
      <details class="small"><summary>{{ 'reports.definitions' | t }}</summary>
        <dl class="kv">@for (d of defs(); track d[0]) { <dt>{{ d[0] }}</dt><dd>{{ d[1] }}</dd> }</dl>
      </details>
    </section>
    <div class="grid2">
      <section class="card">
        <h2>{{ 'reports.coverage' | t }}</h2>
        <p class="small muted">{{ coverage()?.definition }}</p>
        <div class="scroll">
          <table class="table small heat">
            <thead><tr><th></th>@for (d of coverage()?.days ?? []; track d) { <th>{{ d.slice(5) }}</th> }</tr></thead>
            <tbody>
              @for (c of coverage()?.channels ?? []; track c.id) {
                <tr><th>{{ c.name }}</th>@for (d of c.perDay; track d.day) { <td [style.--cov]="d.coverage ?? 0" [title]="d.received + ' readings'">{{ d.coverage === null ? '–' : (d.coverage * 100).toFixed(0) + '%' }}</td> }</tr>
              }
            </tbody>
          </table>
        </div>
      </section>
      <section class="card">
        <h2>{{ 'reports.exports' | t }}</h2>
        <table class="table small">
          <thead><tr><th>Kind</th><th>{{ 'common.status' | t }}</th><th>{{ 'reports.rows' | t }}</th><th>{{ 'reports.expires' | t }}</th><th></th></tr></thead>
          <tbody>
            @for (e of exports(); track e.id) {
              <tr>
                <td>{{ e.kind }} <span class="muted">· {{ e.requestedBy }}</span></td>
                <td><span class="pill">{{ e.status }}</span> @if (e.truncated) { <span class="pill bad">truncated</span> }</td>
                <td>{{ e.rows ?? '—' }}</td>
                <td>{{ e.expiresAt | when }}</td>
                <td>@if (e.status === 'READY') { <a [href]="'/api/v1' + s.path('/exports/' + e.id + '/download')" download>{{ 'reports.download' | t }}</a> <span class="muted mono" [title]="e.sha256">sha256 {{ e.sha256?.slice(0, 10) }}…</span> }</td>
              </tr>
            } @empty { <tr><td colspan="5" class="muted">{{ 'common.empty' | t }}</td></tr> }
          </tbody>
        </table>
      </section>
    </div>
  `,
})
export class Reports extends SitePage {
  readonly kinds = ['orders', 'trend', 'coverage'];
  readonly trend = signal<any>(null);
  readonly coverage = signal<any>(null);
  readonly exports = signal<any[]>([]);
  from = '';
  to = '';
  readonly bars = computed(() => (this.trend()?.days ?? []).map((d: any) => ({ label: d.day, v: d.compliance === 'N/A' ? null : Number(d.compliance), second: d.backlogEnd })));
  readonly defs = computed(() => Object.entries(this.trend()?.definitions ?? {}));
  protected async load() {
    const q = new URLSearchParams();
    if (this.from) q.set('from', this.from);
    if (this.to) q.set('to', this.to);
    const [t, c, e] = await Promise.all([this.api.get<any>(this.s.path(`/trend?${q}`)), this.api.get<any>(this.s.path('/coverage?days=7')), this.api.get<any[]>(this.s.path('/exports'))]);
    this.trend.set(t);
    this.coverage.set(c);
    this.exports.set(e);
    if (!this.from) (this.from = t.from), (this.to = t.to);
  }
  async exportNow(kind: string) {
    await this.act(() => this.api.post(this.s.path('/exports'), { kind, from: kind === 'trend' ? this.from : undefined, to: kind === 'trend' ? this.to : undefined }), 'Export ready');
  }
}
