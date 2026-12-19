import { Directive, effect, inject, signal, untracked } from '@angular/core';
import { Api } from '../core/api';
import { Session } from '../core/session';

/** Loads page data for the current site, and again whenever the live stream reports a change. */
@Directive()
export abstract class SitePage {
  protected readonly api = inject(Api);
  readonly s = inject(Session);
  readonly loading = signal(true);
  readonly error = signal('');

  constructor() {
    effect(() => {
      const site = this.s.site();
      this.s.changes();
      if (site) untracked(() => this.reload());
    });
  }
  protected abstract load(): Promise<void>;
  async reload() {
    try {
      await this.load();
      this.error.set('');
    } catch (e) {
      this.error.set(this.s.error(e));
    } finally {
      this.loading.set(false);
    }
  }
  /** Run a change, show the outcome, and refresh. */
  async act(fn: () => Promise<unknown>, done = 'OK') {
    try {
      await fn();
      this.s.notify(done);
      await this.reload();
      return true;
    } catch (e) {
      this.s.notify(this.s.error(e), 'error');
      return false;
    }
  }
}
