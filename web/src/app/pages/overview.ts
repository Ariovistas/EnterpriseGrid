import { Component, computed, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { SitePage } from './base';
import { TPipe, WhenPipe } from '../core/t.pipe';
import { BarChart } from '../core/chart';

@Component({
  selector: 'eg-overview',
  imports: [TPipe, WhenPipe, RouterLink, BarChart],
  template: `
    <h1>{{ 'overview.title' | t }} <span class="muted small">{{ s.site()?.name }}</span></h1>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    <div class="kpis">
      <a class="kpi" [class.bad]="(report()?.metrics.overdue ?? 0) > 0" routerLink="/maintenance" [queryParams]="{ overdue: 1 }">
        <span class="label">{{ 'overview.overdue' | t }}</span><span class="value">{{ report()?.metrics.overdue ?? '…' }}</span>
      </a>
      <a class="kpi" routerLink="/maintenance"><span class="label">{{ 'overview.backlog' | t }}</span><span class="value">{{ report()?.metrics.backlog ?? '…' }}</span></a>
      <div class="kpi"><span class="label">{{ 'overview.compliance' | t }}</span><span class="value">{{ pct(report()?.metrics.compliance) }}</span></div>
      <a class="kpi" [class.bad]="activeAlerts() > 0" routerLink="/telemetry"><span class="label">{{ 'overview.active_alerts' | t }}</span><span class="value">{{ activeAlerts() }}</span></a>
      <div class="kpi" [class.bad]="stale() > 0"><span class="label">{{ 'overview.stale_channels' | t }}</span><span class="value">{{ stale() }}</span></div>
    </div>
    <div class="grid2">
      <section class="card">
        <h2>{{ 'reports.trend' | t }}</h2>
        <eg-bar-chart [values]="trendBars()" label="On-time compliance per day, with open backlog as a line" />
        <p class="muted small">{{ 'reports.as_of' | t }} {{ trend()?.asOf | when }} · bars: on-time %, line: open work</p>
      </section>
      <section class="card">
        <h2>{{ 'overview.due_soon' | t }}</h2>
        <ul class="list">
          @for (o of dueSoon(); track o.id) {
            <li>
              <a [routerLink]="['/maintenance/orders', o.id]">{{ o.title }}</a>
              <span class="muted small">{{ o.assetCode }} · {{ o.dueAt | when }}</span>
              <span class="pill" [class]="'pill st-' + o.status">{{ 'status.' + o.status | t }}</span>
            </li>
          } @empty {
            <li class="muted">{{ 'common.empty' | t }}</li>
          }
        </ul>
        <h2>{{ 'overview.freshness' | t }}</h2>
        <ul class="list">
          @for (c of channels(); track c.id) {
            <li>
              <span>{{ c.name }}</span>
              <span class="muted small">{{ c.latest?.value ?? '—' }} {{ c.unit }} · {{ c.latest?.at | when }}</span>
              <span class="pill" [class.bad]="c.freshness !== 'FRESH'">{{ (c.freshness === 'FRESH' ? 'tele.fresh' : c.freshness === 'STALE' ? 'tele.stale' : 'tele.no_data') | t }}</span>
              @if (c.simulated) { <span class="pill sim">{{ 'common.simulated' | t }}</span> }
            </li>
          }
        </ul>
      </section>
    </div>
  `,
})
export class Overview extends SitePage {
  readonly report = signal<any>(null);
  readonly trend = signal<any>(null);
  readonly orders = signal<any[]>([]);
  readonly channels = signal<any[]>([]);
  readonly alerts = signal<any[]>([]);
  readonly activeAlerts = computed(() => this.alerts().filter((a) => a.status === 'ACTIVE').length);
  readonly stale = computed(() => this.channels().filter((c) => c.freshness !== 'FRESH').length);
  readonly dueSoon = computed(() => {
    const now = Date.now();
    return this.orders()
      .filter((o) => !['APPROVED', 'CANCELED'].includes(o.status) && Date.parse(o.dueAt) < now + 7 * 864e5)
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
      .slice(0, 8);
  });
  readonly trendBars = computed(() => (this.trend()?.days ?? []).map((d: any) => ({ label: d.day, v: d.compliance === 'N/A' ? null : Number(d.compliance), second: d.backlogEnd })));
  pct(v: string | undefined) {
    return v === undefined ? '…' : v === 'N/A' ? this.s.t('common.na') : `${Math.round(Number(v) * 100)}%`;
  }
  protected async load() {
    const p = this.s.path();
    const off = this.s.disabled();
    const [report, orders] = await Promise.all([this.api.get<any>(`${p}/report`), this.api.get<any[]>(`${p}/orders`)]);
    this.report.set(report);
    this.orders.set(orders);
    if (!off.includes('reports')) this.trend.set(await this.api.get(`${p}/trend`));
    if (!off.includes('telemetry')) {
      const [ch, al] = await Promise.all([this.api.get<any[]>(`${p}/channels`), this.api.get<any[]>(`${p}/alerts`)]);
      this.channels.set(ch);
      this.alerts.set(al);
    }
  }
}
