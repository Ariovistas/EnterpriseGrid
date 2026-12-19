import { Component, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SitePage } from './base';
import { TPipe, WhenPipe } from '../core/t.pipe';

@Component({
  selector: 'eg-admin',
  imports: [TPipe, WhenPipe, FormsModule],
  template: `
    <h1>{{ 'admin.title' | t }}</h1>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    @if (diag(); as d) {
      <h2>{{ 'admin.diagnostics' | t }} <span class="muted small">{{ d.asOf | when }}</span></h2>
      <div class="kpis">
        <div class="kpi"><span class="label">Schema</span><span class="value">v{{ d.schemaVersion }}</span><span class="small muted">expects v{{ d.expectedSchemaVersion }}</span></div>
        <div class="kpi"><span class="label">{{ 'admin.storage' | t }}</span><span class="value">{{ (d.storage.databaseBytes / 1e6).toFixed(1) }} MB</span><span class="small muted">{{ d.storage.rows.sample }} samples</span></div>
        <div class="kpi" [class.bad]="d.jobs.queueDepth > 10"><span class="label">{{ 'admin.queue' | t }}</span><span class="value">{{ d.jobs.queueDepth }}</span><span class="small muted">oldest {{ d.jobs.oldestWaitingSec }} s</span></div>
        <div class="kpi"><span class="label">{{ 'admin.stream_lag' | t }}</span><span class="value">#{{ d.stream.lastSeq }}</span><span class="small muted">floor {{ d.stream.journalFloor }} · {{ d.stream.retainedEvents }} kept</span></div>
        <div class="kpi" [class.bad]="d.rollups.dirtyBuckets > 100"><span class="label">Rollups</span><span class="value">{{ d.rollups.dirtyBuckets }}</span><span class="small muted">dirty buckets</span></div>
        <div class="kpi"><span class="label">{{ 'admin.planner_lag' | t }}</span><span class="value small">{{ d.planner.lastRun | when }}</span><span class="small muted">{{ d.planner.enabledPlans }} plan(s)</span></div>
      </div>
    }
    <div class="grid2">
      <section class="card">
        <h2>{{ 'admin.members' | t }}</h2>
        <table class="table small">
          <tbody>
            @for (m of members(); track m.id) {
              <tr>
                <td>{{ m.name }}</td>
                <td><select [ngModel]="m.role" (ngModelChange)="setRole(m, $event)" [attr.aria-label]="'Role for ' + m.name">
                  @for (r of roles; track r) { <option [value]="r">{{ 'role.' + r | t }}</option> }
                </select></td>
                <td><button type="button" class="small-btn danger" (click)="remove(m)">{{ 'admin.revoke' | t }}</button></td>
              </tr>
            }
          </tbody>
        </table>
        <label class="field"><span>{{ 'common.reason' | t }}</span><input [(ngModel)]="reason" placeholder="Needed for role changes and removals" /></label>
        <h2>{{ 'admin.backups' | t }}</h2>
        <div class="row"><button type="button" class="primary" (click)="backup()">{{ 'admin.backup_now' | t }}</button></div>
        <ul class="list small">
          @for (b of backups(); track b.id) {
            <li><span class="mono">{{ b.id }}</span> · {{ (b.bytes / 1e6).toFixed(1) }} MB · {{ b.createdAt | when }}
              @if (b.verified === true) { <span class="pill ok">verified</span> } @else if (b.verified === false) { <span class="pill bad">problems</span> }
              <button type="button" class="small-btn" (click)="verify(b)">{{ 'admin.verify' | t }}</button></li>
          } @empty { <li class="muted">{{ 'common.empty' | t }}</li> }
        </ul>
      </section>
      <section class="card">
        <h2>{{ 'admin.audit' | t }}</h2>
        <div class="scroll tall">
          <table class="table small">
            <tbody>
              @for (a of audit(); track $index) {
                <tr><td>{{ a.at | when }}</td><td>{{ a.actor }}</td><td><span class="tag">{{ a.action }}</span></td><td>{{ a.resource }} {{ a.resourceId }}</td><td class="muted">{{ a.reason }}</td></tr>
              }
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `,
})
export class Admin extends SitePage {
  readonly roles = ['admin', 'manager', 'technician', 'viewer'];
  readonly diag = signal<any>(null);
  readonly members = signal<any[]>([]);
  readonly backups = signal<any[]>([]);
  readonly audit = signal<any[]>([]);
  reason = '';
  protected async load() {
    const p = this.s.path();
    const [d, m, b, a] = await Promise.all([this.api.get(`${p}/diagnostics`), this.api.get<any[]>(`${p}/members`), this.api.get<any[]>(`${p}/backups`), this.api.get<any[]>(`${p}/audit`)]);
    this.diag.set(d);
    this.members.set(m);
    this.backups.set(b);
    this.audit.set(a.slice(0, 200));
  }
  async setRole(m: any, role: string) {
    await this.act(() => this.api.put(this.s.path(`/members/${m.id}`), { role, reason: this.reason }), 'Role changed');
  }
  async remove(m: any) {
    if (confirm(`Remove ${m.name} from this site? Their open work goes back to the queue.`)) await this.act(() => this.api.del(this.s.path(`/members/${m.id}`), { reason: this.reason }), 'Access removed');
  }
  async backup() {
    await this.act(() => this.api.post(this.s.path('/backups')), 'Backup written');
  }
  async verify(b: any) {
    try {
      const r = await this.api.post<any>(this.s.path(`/backups/${b.id}/verify`));
      this.s.notify(r.ok ? 'Backup verified: hashes, integrity and counts match' : `Problems: ${r.problems.join('; ')}`, r.ok ? 'ok' : 'error');
      await this.reload();
    } catch (e) {
      this.s.notify(this.s.error(e), 'error');
    }
  }
}
