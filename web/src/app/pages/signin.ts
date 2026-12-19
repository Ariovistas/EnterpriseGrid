import { Component, inject, OnInit, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Api } from '../core/api';
import { Session } from '../core/session';
import { TPipe } from '../core/t.pipe';

@Component({
  selector: 'eg-signin',
  imports: [TPipe],
  template: `
    <div class="signin">
      <section class="card">
        <h1><span class="logo" aria-hidden="true">▦</span> {{ 'signin.title' | t }}</h1>
        <p class="muted">{{ 'app.tagline' | t }}</p>
        <p class="small">{{ 'signin.hint' | t }}</p>
        @if (error()) {
          <p class="banner error" role="alert">{{ error() }}</p>
        }
        <ul class="users">
          @for (u of users(); track u.id) {
            <li>
              <button type="button" (click)="go(u.id)">
                <strong>{{ u.name }}</strong><span class="muted small">{{ u.roles }}</span>
              </button>
            </li>
          }
        </ul>
        <p class="advisory">{{ 'app.advisory' | t }}</p>
      </section>
    </div>
  `,
})
export class SignIn implements OnInit {
  private api = inject(Api);
  private s = inject(Session);
  private router = inject(Router);
  readonly users = signal<{ id: string; name: string; roles: string }[]>([]);
  readonly error = signal('');
  async ngOnInit() {
    try {
      this.users.set(await this.api.get('/users'));
    } catch (e) {
      this.error.set(this.s.error(e));
    }
  }
  async go(id: string) {
    try {
      await this.s.signIn(id);
      this.router.navigateByUrl('/overview');
    } catch (e) {
      this.error.set(this.s.error(e));
    }
  }
}
