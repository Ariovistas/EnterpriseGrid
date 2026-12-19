import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { SitePage } from './base';
import { TPipe, WhenPipe } from '../core/t.pipe';
import { STATUSES } from '../../../../src/domain/workflow';

@Component({
  selector: 'eg-orders',
  imports: [TPipe, WhenPipe, RouterLink, FormsModule],
  template: `
    <h1>{{ 'maint.orders' | t }}</h1>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    <div class="toolbar">
      <select [(ngModel)]="status" aria-label="Status">
        <option value="">{{ 'maint.all_status' | t }}</option>
        @for (st of statuses; track st) { <option [value]="st">{{ 'status.' + st | t }}</option> }
      </select>
      <label class="check"><input type="checkbox" [(ngModel)]="overdueOnly" /> {{ 'maint.overdue' | t }}</label>
      @if (s.role() === 'technician') { <label class="check"><input type="checkbox" [(ngModel)]="mineOnly" /> {{ 'maint.mine' | t }}</label> }
      <span class="spacer"></span>
      @if (s.canManage()) { <button type="button" class="primary" (click)="showNew.set(!showNew())">{{ 'maint.new_order' | t }}</button> }
    </div>
    @if (showNew()) {
      <form class="card form inline-form" (submit)="$event.preventDefault(); create()">
        <label class="field"><span>{{ 'maint.asset' | t }}</span>
          <select [(ngModel)]="nf.assetId" name="asset" required>
            @for (a of equipment(); track a.id) { <option [value]="a.id">{{ a.code }} · {{ a.name }}</option> }
          </select></label>
        <label class="field"><span>{{ 'maint.templates' | t }}</span>
          <select [(ngModel)]="nf.templateId" name="tpl" required>
            @for (tp of templates(); track tp.id) { <option [value]="tp.id">{{ tp.title }} v{{ tp.version }}</option> }
          </select></label>
        <label class="field grow"><span>Title</span><input [(ngModel)]="nf.title" name="title" required /></label>
        <label class="field"><span>{{ 'maint.due' | t }}</span><input type="datetime-local" [(ngModel)]="nf.due" name="due" required /></label>
        <button type="submit" class="primary">{{ 'common.create' | t }}</button>
      </form>
    }
    <table class="table">
      <thead><tr><th>Title</th><th>{{ 'maint.asset' | t }}</th><th>{{ 'common.status' | t }}</th><th>{{ 'maint.assignee' | t }}</th><th>{{ 'maint.due' | t }}</th></tr></thead>
      <tbody>
        @for (o of shown(); track o.id) {
          <tr [class.overdue]="o.overdue">
            <td><a [routerLink]="['/maintenance/orders', o.id]">{{ o.title }}</a> @if (o.planId) { <span class="tag">plan</span> }</td>
            <td>{{ o.assetCode }}</td>
            <td><span class="pill" [class]="'pill st-' + o.status">{{ 'status.' + o.status | t }}</span> @if (o.overdue) { <span class="pill bad">{{ 'maint.overdue' | t }}</span> }</td>
            <td>{{ o.assignee ?? '—' }}</td>
            <td>{{ o.dueAt | when }}</td>
          </tr>
        } @empty {
          <tr><td colspan="5" class="muted">{{ loading() ? ('common.loading' | t) : ('common.empty' | t) }}</td></tr>
        }
      </tbody>
    </table>
  `,
})
export class Orders extends SitePage {
  readonly statuses = STATUSES;
  readonly orders = signal<any[]>([]);
  readonly templates = signal<any[]>([]);
  readonly assets = signal<any[]>([]);
  readonly showNew = signal(false);
  status = '';
  overdueOnly = !!inject(ActivatedRoute).snapshot.queryParamMap.get('overdue');
  mineOnly = false;
  nf = { assetId: '', templateId: '', title: '', due: '' };
  readonly equipment = computed(() => this.assets().filter((a) => a.kind === 'equipment' && a.status === 'active'));
  shown() {
    return this.orders()
      .filter((o) => (!this.status || o.status === this.status) && (!this.overdueOnly || o.overdue) && (!this.mineOnly || o.mine))
      .sort((a, b) => b.dueAt.localeCompare(a.dueAt));
  }
  protected async load() {
    const [o, t, a] = await Promise.all([this.api.get<any[]>(this.s.path('/orders')), this.api.get<any[]>(this.s.path('/templates')), this.api.get<any[]>(this.s.path('/assets'))]);
    this.orders.set(o);
    this.templates.set(t);
    this.assets.set(a);
  }
  async create() {
    const ok = await this.act(() => this.api.post(this.s.path('/orders'), { assetId: this.nf.assetId, templateId: this.nf.templateId, title: this.nf.title, dueAt: new Date(this.nf.due).toISOString() }), 'Work order created');
    if (ok) this.showNew.set(false);
  }
}
