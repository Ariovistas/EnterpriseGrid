import { Component, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SitePage } from './base';
import { TPipe } from '../core/t.pipe';

interface Node {
  a: any;
  depth: number;
}

@Component({
  selector: 'eg-assets',
  imports: [TPipe, FormsModule],
  template: `
    <h1>{{ 'assets.title' | t }} <span class="muted small">{{ 'assets.count' | t: { count: assets().length } }}</span></h1>
    @if (error()) { <p class="banner error" role="alert">{{ error() }}</p> }
    <div class="toolbar">
      <input type="search" [placeholder]="'common.search' | t" [(ngModel)]="q" (ngModelChange)="reload()" aria-label="Search assets" />
      <label class="check"><input type="checkbox" [(ngModel)]="archived" (ngModelChange)="reload()" /> {{ 'assets.show_archived' | t }}</label>
    </div>
    <div class="grid2">
      <section class="card">
        <h2>{{ 'assets.tree' | t }}</h2>
        <ul class="tree" role="tree">
          @for (n of tree(); track n.a.id) {
            <li role="treeitem" [style.padding-left.rem]="n.depth * 1.25" [class.sel]="selected()?.id === n.a.id" [class.archived]="n.a.status !== 'active'">
              <button type="button" class="link" (click)="selected.set(n.a)">
                <span class="tag">{{ 'kind.' + n.a.kind | t }}</span> <strong>{{ n.a.code }}</strong> {{ n.a.name }}
              </button>
              @if (n.a.criticality === 'A') { <span class="pill bad">A</span> }
            </li>
          } @empty {
            <li class="muted">{{ 'common.empty' | t }}</li>
          }
        </ul>
      </section>
      <section class="card">
        @if (selected(); as a) {
          <h2>{{ a.code }} · {{ a.name }}</h2>
          <dl class="kv">
            <dt>{{ 'assets.kind' | t }}</dt><dd>{{ 'kind.' + a.kind | t }}</dd>
            <dt>{{ 'assets.class' | t }}</dt><dd>{{ a.class || '—' }}</dd>
            <dt>{{ 'assets.criticality' | t }}</dt><dd>{{ a.criticality }}</dd>
            <dt>{{ 'common.version' | t }}</dt><dd>{{ a.version }}</dd>
            <dt>{{ 'common.status' | t }}</dt><dd>{{ a.status }}</dd>
          </dl>
          @if (s.canManage() && a.status === 'active') {
            <form class="row" (submit)="$event.preventDefault(); archive(a)">
              <input [(ngModel)]="reason" name="reason" [placeholder]="'common.reason' | t" required minlength="3" />
              <button type="submit" class="danger">{{ 'assets.archive' | t }}</button>
            </form>
          }
        } @else if (s.canManage()) {
          <h2>{{ 'assets.new' | t }}</h2>
          <form class="form" (submit)="$event.preventDefault(); create()">
            <label class="field"><span>{{ 'assets.code' | t }}</span><input [(ngModel)]="draft.code" name="code" required /></label>
            <label class="field"><span>{{ 'assets.name' | t }}</span><input [(ngModel)]="draft.name" name="name" required /></label>
            <label class="field"><span>{{ 'assets.kind' | t }}</span>
              <select [(ngModel)]="draft.kind" name="kind"><option value="area">{{ 'kind.area' | t }}</option><option value="equipment">{{ 'kind.equipment' | t }}</option></select>
            </label>
            <label class="field"><span>{{ 'assets.parent' | t }}</span>
              <select [(ngModel)]="draft.parentId" name="parent">
                @for (n of tree(); track n.a.id) { <option [value]="n.a.id">{{ n.a.code }} · {{ n.a.name }}</option> }
              </select>
            </label>
            <label class="field"><span>{{ 'assets.class' | t }}</span><input [(ngModel)]="draft.class" name="class" /></label>
            <label class="field"><span>{{ 'assets.criticality' | t }}</span>
              <select [(ngModel)]="draft.criticality" name="crit"><option>A</option><option>B</option><option>C</option></select>
            </label>
            <button type="submit" class="primary">{{ 'common.create' | t }}</button>
          </form>
        } @else {
          <p class="muted">Select an asset to see its details.</p>
        }
      </section>
    </div>
  `,
})
export class Assets extends SitePage {
  readonly assets = signal<any[]>([]);
  readonly selected = signal<any>(null);
  q = '';
  archived = false;
  reason = '';
  draft = { code: '', name: '', kind: 'equipment', parentId: '', class: '', criticality: 'B' };
  readonly tree = computed(() => {
    const list = this.assets();
    const ids = new Set(list.map((a) => a.id));
    const kids = new Map<string | null, any[]>();
    for (const a of list) {
      const p = a.parent_id && ids.has(a.parent_id) ? a.parent_id : null;
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p)!.push(a);
    }
    const out: Node[] = [];
    const walk = (p: string | null, depth: number) => {
      for (const a of (kids.get(p) ?? []).sort((x, y) => x.code.localeCompare(y.code))) {
        out.push({ a, depth });
        walk(a.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  });
  protected async load() {
    this.assets.set(await this.api.get(`${this.s.path('/assets')}?q=${encodeURIComponent(this.q)}${this.archived ? '&archived=1' : ''}`));
    const sel = this.selected();
    if (sel) this.selected.set(this.assets().find((a) => a.id === sel.id) ?? null);
  }
  async create() {
    const d = this.draft;
    if (await this.act(() => this.api.post(this.s.path('/assets'), { ...d, parentId: d.parentId || this.tree()[0]?.a.id }), 'Asset created')) this.draft = { ...d, code: '', name: '' };
  }
  async archive(a: any) {
    await this.act(() => this.api.post(this.s.path(`/assets/${a.id}/archive`), { reason: this.reason }, { 'If-Match': String(a.version) }), 'Archived');
    this.reason = '';
  }
}
