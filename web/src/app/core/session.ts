import { computed, Injectable, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Api, ApiProblem } from './api';
import { CATALOGS, errorMessage, formatInZone, Locale, t as translate } from '../../../../src/domain/i18n';
import { backoffMs, initialStream, onEvent, onReset, onSnapshot, StreamState } from '../../../../src/domain/stream';

export interface SiteMembership {
  id: string;
  code: string;
  name: string;
  tz: string;
  role: 'admin' | 'manager' | 'technician' | 'viewer';
}
export interface Me {
  id: string;
  name: string;
  sites: SiteMembership[];
}
export type LinkState = 'live' | 'resync' | 'offline';

/** App-wide state: who is signed in, which site, language, theme and the live event stream. */
@Injectable({ providedIn: 'root' })
export class Session {
  private api = inject(Api);
  private router = inject(Router);

  readonly me = signal<Me | null>(null);
  readonly siteCode = signal<string>(localStorage.getItem('eg.site') ?? '');
  readonly locale = signal<Locale>((localStorage.getItem('eg.locale') as Locale) || 'en');
  readonly theme = signal<'light' | 'dark'>((localStorage.getItem('eg.theme') as 'light' | 'dark') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  readonly disabled = signal<string[]>([]);
  readonly link = signal<LinkState>('offline');
  /** Bumped whenever the stream says something changed; pages reload when it moves. */
  readonly changes = signal(0);
  readonly toast = signal<{ text: string; tone: 'ok' | 'error' } | null>(null);

  readonly site = computed(() => {
    const me = this.me();
    if (!me) return null;
    return me.sites.find((s) => s.code === this.siteCode()) ?? me.sites[0] ?? null;
  });
  readonly role = computed(() => this.site()?.role ?? 'viewer');
  readonly canManage = computed(() => this.role() === 'admin' || this.role() === 'manager');

  private source: EventSource | null = null;
  private stream: StreamState = initialStream(0);
  private attempt = 0;

  constructor() {
    this.applyTheme();
  }

  t(key: string, params?: Record<string, unknown>): string {
    return translate(this.locale(), key, params);
  }
  has(key: string): boolean {
    return key in CATALOGS.en;
  }
  when(iso: string | number | null | undefined): string {
    if (iso === null || iso === undefined) return '—';
    const ms = typeof iso === 'number' ? iso : Date.parse(iso);
    return formatInZone(ms, this.site()?.tz ?? 'UTC', this.locale());
  }
  error(e: unknown): string {
    if (e instanceof ApiProblem) return this.has(`error.${e.code}`) ? errorMessage(this.locale(), e.code) : e.message || errorMessage(this.locale(), e.code, e.body['requestId']);
    return String(e);
  }
  notify(text: string, tone: 'ok' | 'error' = 'ok') {
    this.toast.set({ text, tone });
    setTimeout(() => this.toast()?.text === text && this.toast.set(null), 4000);
  }
  path(rest = ''): string {
    return `/sites/${encodeURIComponent(this.site()?.code ?? '')}${rest}`;
  }

  async restore(): Promise<boolean> {
    try {
      const [me, feats] = await Promise.all([this.api.get<Me>('/me'), this.api.get<{ modules: { id: string; enabled: boolean }[] }>('/features')]);
      this.disabled.set(feats.modules.filter((m) => !m.enabled).map((m) => m.id));
      this.setMe(me);
      return true;
    } catch {
      return false;
    }
  }
  async signIn(user: string) {
    const me = await this.api.post<Me>('/session', { user });
    const feats = await this.api.get<{ modules: { id: string; enabled: boolean }[] }>('/features');
    this.disabled.set(feats.modules.filter((m) => !m.enabled).map((m) => m.id));
    this.setMe(me);
  }
  async signOut() {
    await this.api.del('/session').catch(() => undefined);
    this.source?.close();
    this.source = null;
    this.me.set(null);
    this.link.set('offline');
    this.router.navigateByUrl('/signin');
  }
  private setMe(me: Me) {
    this.me.set(me);
    if (!me.sites.some((s) => s.code === this.siteCode())) this.siteCode.set(me.sites[0]?.code ?? '');
    this.connect();
  }
  selectSite(code: string) {
    this.siteCode.set(code);
    localStorage.setItem('eg.site', code);
    this.connect();
    this.changes.update((n) => n + 1);
  }
  setLocale(l: Locale) {
    this.locale.set(l);
    localStorage.setItem('eg.locale', l);
    document.documentElement.lang = l;
  }
  toggleTheme() {
    this.theme.set(this.theme() === 'dark' ? 'light' : 'dark');
    localStorage.setItem('eg.theme', this.theme());
    this.applyTheme();
  }
  private applyTheme() {
    document.documentElement.dataset['theme'] = this.theme();
  }

  /** Server-sent events: invalidation hints with a cursor; a gap or reset means "reload". */
  private connect() {
    this.source?.close();
    const site = this.site();
    if (!site || typeof EventSource === 'undefined') return;
    const es = new EventSource(`/api/v1/sites/${encodeURIComponent(site.code)}/stream`);
    this.source = es;
    es.onopen = () => {
      this.attempt = 0;
      this.link.set('live');
    };
    es.addEventListener('invalidate', (ev) => {
      const e = JSON.parse((ev as MessageEvent).data);
      if (this.stream.cursor === 0) this.stream = onSnapshot(this.stream, e.seq - 1);
      const r = onEvent(this.stream, e);
      this.stream = r.state;
      if (r.outcome === 'gap') this.resync();
      else if (r.outcome === 'applied') this.changes.update((n) => n + 1);
    });
    es.addEventListener('reset', () => {
      this.stream = onReset(this.stream);
      this.resync();
    });
    es.onerror = () => {
      es.close();
      this.link.set('offline');
      setTimeout(() => this.source === es && this.connect(), backoffMs(this.attempt++));
    };
  }
  private resync() {
    this.link.set('resync');
    this.stream = onSnapshot(this.stream, 0);
    this.changes.update((n) => n + 1);
    setTimeout(() => this.link() === 'resync' && this.link.set('live'), 800);
  }
}
