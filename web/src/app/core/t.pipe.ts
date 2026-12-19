import { inject, Pipe, PipeTransform } from '@angular/core';
import { Session } from './session';

/** {{ 'nav.overview' | t }} — re-evaluated when the language changes. */
@Pipe({ name: 't', pure: false })
export class TPipe implements PipeTransform {
  private s = inject(Session);
  transform(key: string, params?: Record<string, unknown>): string {
    return this.s.t(key, params);
  }
}

/** {{ iso | when }} — a time in the site's zone with its UTC offset. */
@Pipe({ name: 'when', pure: false })
export class WhenPipe implements PipeTransform {
  private s = inject(Session);
  transform(v: string | number | null | undefined): string {
    return this.s.when(v);
  }
}
