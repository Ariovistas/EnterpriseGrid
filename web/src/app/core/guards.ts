import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { Session } from './session';

export const signedIn: CanActivateFn = async () => {
  const s = inject(Session);
  if (s.me() || (await s.restore())) return true;
  return inject(Router).parseUrl('/signin');
};
