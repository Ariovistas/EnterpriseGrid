import { Component, computed, inject } from '@angular/core';
import { ActivatedRoute, NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import { Session } from './core/session';
import { TPipe } from './core/t.pipe';
import { LOCALES } from '../../../src/domain/i18n';

@Component({
  selector: 'eg-shell',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, TPipe],
  template: `
    <a class="skip" href="#main">Skip to content</a>
    <header class="top">
      <div class="brand"><span class="logo" aria-hidden="true">▦</span> {{ 'app.name' | t }}</div>
      <label class="field inline">
        <span>{{ 'top.site' | t }}</span>
        <select (change)="s.selectSite($any($event.target).value)" [attr.aria-label]="'top.site' | t">
          @for (m of s.me()?.sites ?? []; track m.code) {
            <option [value]="m.code" [selected]="m.code === s.site()?.code">{{ m.code }} · {{ m.name }}</option>
          }
        </select>
      </label>
      <span class="muted small">{{ s.site()?.tz }} · {{ 'role.' + s.role() | t }}</span>
      <span class="spacer"></span>
      <span class="pill" [class]="'pill link-' + s.link()" role="status">{{ linkKey() | t }}</span>
      <div class="seg" role="group" [attr.aria-label]="'top.language' | t">
        @for (l of locales; track l) {
          <button type="button" [class.on]="s.locale() === l" (click)="s.setLocale(l)">{{ l === 'en' ? 'EN' : 'हिं' }}</button>
        }
      </div>
      <button type="button" class="ghost" (click)="s.toggleTheme()" [attr.aria-label]="'top.theme' | t">{{ s.theme() === 'dark' ? '☀' : '☾' }}</button>
      <span class="who">{{ s.me()?.name }}</span>
      <button type="button" class="ghost" (click)="s.signOut()">{{ 'top.signout' | t }}</button>
    </header>
    <nav class="side" aria-label="Main">
      @for (n of nav(); track n.path) {
        <a [routerLink]="n.path" routerLinkActive="active" [class.off]="n.off"><span aria-hidden="true">{{ n.icon }}</span> {{ n.key | t }}</a>
      }
      <p class="advisory">{{ 'app.advisory' | t }}</p>
    </nav>
    <main id="main" tabindex="-1">
      @if (unavailable()) {
        <div class="banner warn" role="alert">{{ 'common.module_unavailable' | t: { module: unavailable() } }}</div>
      } @else {
        <router-outlet />
      }
    </main>
    @if (s.toast(); as toast) {
      <div class="toast" [class.error]="toast.tone === 'error'" role="status">{{ toast.text }}</div>
    }
  `,
})
export class Shell {
  readonly s = inject(Session);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  readonly locales = LOCALES;
  private url = toSignal(this.router.events.pipe(filter((e) => e instanceof NavigationEnd), map(() => this.router.url)), { initialValue: this.router.url });

  readonly nav = computed(() => {
    const off = this.s.disabled();
    const items = [
      { path: '/overview', key: 'nav.overview', icon: '◉', module: '' },
      { path: '/assets', key: 'nav.assets', icon: '▤', module: '' },
      { path: '/maintenance', key: 'nav.maintenance', icon: '✓', module: 'maintenance' },
      { path: '/planner', key: 'maint.planner', icon: '↻', module: 'maintenance' },
      { path: '/telemetry', key: 'nav.telemetry', icon: '∿', module: 'telemetry' },
      { path: '/reports', key: 'nav.reports', icon: '▥', module: 'reports' },
    ];
    if (this.s.role() === 'admin') items.push({ path: '/admin', key: 'nav.admin', icon: '⚙', module: 'admin' });
    return items.map((i) => ({ ...i, off: !!i.module && off.includes(i.module) }));
  });
  readonly unavailable = computed(() => {
    this.url();
    let r = this.route.snapshot;
    while (r.firstChild) r = r.firstChild;
    const m = r.data['module'] as string | undefined;
    return m && this.s.disabled().includes(m) ? m : '';
  });
  readonly linkKey = computed(() => ({ live: 'top.live', resync: 'top.resync', offline: 'top.offline' })[this.s.link()]);
}
