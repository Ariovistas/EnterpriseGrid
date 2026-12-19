import { Component, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { SitePage } from './base';
import { TPipe, WhenPipe } from '../core/t.pipe';

@Component({
  selector: 'eg-planner',
  imports: [TPipe, WhenPipe, FormsModule, RouterLink],
  template: `
    <h1>{{ 'maint.planner' | t }}</h1>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    <div class="toolbar">
      <span class="muted small">Recurring plans make dated work orders. Times follow the plan's zone, so a DST change never moves a 09:00 check to 08:00.</span>
      <span class="spacer"></span>
      @if (s.canManage()) { <button type="button" class="primary" (click)="runPlanner()">{{ 'maint.run_planner' | t }}</button> }
    </div>
    <div class="grid2">
      <section class="card">
        @for (p of plans(); track p.id) {
          <article class="plan" [class.sel]="sel()?.id === p.id">
            <h2><button type="button" class="link" (click)="pick(p)">{{ p.title }}</button> <span class="tag">v{{ p.version }}</span> @if (!p.enabled) { <span class="pill">off</span> }</h2>
            <p class="small muted">{{ p.assetCode }} · every {{ p.interval }} {{ p.unit }}(s) at {{ p.time }} {{ p.zone }} from {{ p.anchorDate }} · {{ p.occurrences }} occurrences so far</p>
            <details class="small"><summary>{{ 'common.version' | t }} history ({{ p.history.length }})</summary>
              <ol>@for (h of p.history; track h.version) { <li>v{{ h.version }} · {{ h.time }} every {{ h.interval }} {{ h.unit }} · {{ h.changedBy }} · “{{ h.reason }}” · {{ h.at | when }}</li> }</ol>
            </details>
          </article>
        } @empty { <p class="muted">{{ 'common.empty' | t }}</p> }
      </section>
      <section class="card">
        @if (sel(); as p) {
          <h2>{{ p.title }}</h2>
          <form class="form" (submit)="$event.preventDefault(); save()">
            <div class="row wrap">
              <label class="field"><span>Time</span><input type="time" [(ngModel)]="edit.time" name="time" (ngModelChange)="preview()" /></label>
              <label class="field"><span>Every</span><input type="number" min="1" max="52" [(ngModel)]="edit.interval" name="interval" (ngModelChange)="preview()" /></label>
              <label class="field"><span>Unit</span><select [(ngModel)]="edit.unit" name="unit" (ngModelChange)="preview()"><option>day</option><option>week</option><option>month</option></select></label>
              <label class="check"><input type="checkbox" [(ngModel)]="edit.enabled" name="enabled" /> {{ 'maint.enabled' | t }}</label>
            </div>
            <h3>{{ 'maint.preview' | t }}</h3>
            <ul class="list small">
              @for (it of next(); track it.localKey) { <li>{{ it.local }} @if (it.resolution !== 'exact') { <span class="pill">{{ it.resolution }}</span> }</li> }
            </ul>
            @if (s.canManage()) {
              <label class="field"><span>{{ 'common.reason' | t }}</span><input [(ngModel)]="edit.reason" name="reason" required minlength="3" /></label>
              <button type="submit" class="primary">{{ 'maint.new_version' | t }}</button>
              <p class="small muted">Saving makes version {{ p.version + 1 }}. Untouched future work from the old version is canceled and planned again; assigned or started work stays.</p>
            }
          </form>
        } @else {
          <p class="muted">Pick a plan to preview its next dates or save a new version.</p>
        }
        <h2>{{ 'maint.calendar' | t }}</h2>
        <ul class="list small">
          @for (c of upcoming(); track c.orderId) {
            <li><a [routerLink]="['/maintenance/orders', c.orderId]">{{ c.title }}</a> <span class="muted">{{ c.technicianName }} · {{ c.local }}</span></li>
          } @empty { <li class="muted">{{ 'common.empty' | t }}</li> }
        </ul>
      </section>
    </div>
  `,
})
export class Planner extends SitePage {
  readonly plans = signal<any[]>([]);
  readonly calendar = signal<any[]>([]);
  readonly sel = signal<any>(null);
  readonly next = signal<any[]>([]);
  edit = { time: '', interval: 1, unit: 'week', enabled: true, reason: '' };
  readonly upcoming = computed(() => this.calendar().filter((c) => Date.parse(c.end) > Date.now() - 864e5 && !['APPROVED', 'CANCELED'].includes(c.status)).slice(0, 12));
  protected async load() {
    const [p, c] = await Promise.all([this.api.get<any[]>(this.s.path('/plans')), this.api.get<any[]>(this.s.path('/calendar'))]);
    this.plans.set(p);
    this.calendar.set(c);
    const cur = this.sel();
    if (cur) this.sel.set(p.find((x) => x.id === cur.id) ?? null);
  }
  pick(p: any) {
    this.sel.set(p);
    this.edit = { time: p.time, interval: p.interval, unit: p.unit, enabled: p.enabled, reason: '' };
    this.preview();
  }
  private change() {
    const { reason: _r, ...rest } = this.edit;
    return { ...rest, interval: Number(rest.interval) };
  }
  async preview() {
    try {
      this.next.set((await this.api.post<any>(this.s.path(`/plans/${this.sel().id}/preview`), { change: this.change(), count: 6 })).items);
    } catch (e) {
      this.next.set([]);
      this.s.notify(this.s.error(e), 'error');
    }
  }
  async save() {
    const p = this.sel();
    await this.act(() => this.api.put(this.s.path(`/plans/${p.id}`), { ...this.change(), reason: this.edit.reason }, { 'If-Match': String(p.version) }), 'New plan version saved');
    this.edit.reason = '';
  }
  async runPlanner() {
    await this.act(() => this.api.post(this.s.path('/planner/run')), 'Planner ran');
  }
}
