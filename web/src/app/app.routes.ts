import { Routes } from '@angular/router';
import { signedIn } from './core/guards';

export const routes: Routes = [
  { path: 'signin', loadComponent: () => import('./pages/signin').then((m) => m.SignIn) },
  {
    path: '',
    canActivate: [signedIn],
    loadComponent: () => import('./shell').then((m) => m.Shell),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'overview' },
      { path: 'overview', loadComponent: () => import('./pages/overview').then((m) => m.Overview) },
      { path: 'assets', loadComponent: () => import('./pages/assets').then((m) => m.Assets) },
      { path: 'maintenance', data: { module: 'maintenance' }, loadComponent: () => import('./pages/orders').then((m) => m.Orders) },
      { path: 'maintenance/orders/:id', data: { module: 'maintenance' }, loadComponent: () => import('./pages/order-detail').then((m) => m.OrderDetail) },
      { path: 'planner', data: { module: 'maintenance' }, loadComponent: () => import('./pages/planner').then((m) => m.Planner) },
      { path: 'telemetry', data: { module: 'telemetry' }, loadComponent: () => import('./pages/telemetry').then((m) => m.Telemetry) },
      { path: 'reports', data: { module: 'reports' }, loadComponent: () => import('./pages/reports').then((m) => m.Reports) },
      { path: 'admin', data: { module: 'admin' }, loadComponent: () => import('./pages/admin').then((m) => m.Admin) },
    ],
  },
  { path: '**', redirectTo: '' },
];
