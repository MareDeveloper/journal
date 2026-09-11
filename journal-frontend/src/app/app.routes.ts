import { Routes } from '@angular/router';
import { authGuard } from './core/guards/auth.guard';
import { authRedirectGuard } from './core/guards/auth-redirect.guard';
import { ownerGuard } from './core/guards/owner.guard';
import { aiTraderGuard } from './core/guards/ai-trader.guard';
// learningGuard import removed — Playbook/Backtest routes are disabled.
// (Learning Engine je iskljucen. Kod ostaje, ali bez ruta.)
export const routes: Routes = [
    {
        path: '',
        loadComponent: () => import('./components/dashboard/dashboard').then(m => m.Dashboard),
        canActivate: [authGuard]
    },
    {
        path: 'login',
        loadComponent: () => import('./components/login/login.component').then(m => m.LoginComponent),
    },
    {
        path: 'register',
        loadComponent: () => import('./components/register/register.component').then(m => m.RegisterComponent),
        canActivate: [authRedirectGuard]
    },
    {
        path: 'forgot-password',
        loadComponent: () => import('./components/forgot-password/forgot-password.component').then(m => m.ForgotPasswordComponent),
    },
    {
        path: 'reset-password',
        loadComponent: () => import('./components/reset-password/reset-password.component').then(m => m.ResetPasswordComponent),
    },
    {
        path: 'confirm-email',
        loadComponent: () => import('./components/confirm-email/confirm-email.component').then(m => m.ConfirmEmailComponent),
    },
    {
        path: 'journal',
        loadComponent: () => import('./components/journal/journal').then(m => m.Journal),
        canActivate: [authGuard]
    },
    {
        path: 'journal/trade-detail/:id',
        loadComponent: () => import('./components/journal/trade-detail/trade-detail').then(m => m.TradeDetail),
        canActivate: [authGuard]
    },
    {
        path: 'calendar',
        loadComponent: () => import('./components/journal/calendar/calendar').then(m => m.Calendar),
        canActivate: [authGuard]
    },
    {
        path: 'discipline',
        loadComponent: () => import('./components/discipline/discipline').then(m => m.Discipline),
        canActivate: [authGuard]
    },
    {
        path: 'analytics',
        loadComponent: () => import('./components/analytics/analytics').then(m => m.AnalyticsComponent),
        canActivate: [authGuard]
    },
    {
        path: 'settings',
        loadComponent: () => import('./components/settings/settings').then(m => m.Settings),
        canActivate: [authGuard]
    },
    {
        path: 'ai-trader',
        loadComponent: () => import('./components/ai-trader/ai-trader').then(m => m.AiTrader),
        canActivate: [authGuard, aiTraderGuard]
    },
    {
        path: 'auto-trader',
        loadComponent: () => import('./components/auto-trader-ui/auto-trader-ui').then(m => m.AutoTraderUi),
        canActivate: [authGuard]
    },
    {
        path: 'navbar',
        loadComponent: () => import('./components/navbar/navbar').then(m => m.Navbar)
    },
    {
        path: 'documents',
        loadComponent: () => import('./components/documents/documents').then(m => m.Documents),
        canActivate: [authGuard]
    },
    // playbook i backtest rute su uklonjene — Learning Engine/Backtesting
    // je iskljucen. Kod komponenti ostaje, ali nije dostupan preko ruta.
    /* istorijski (zakomentarisano zbog iskljucivanja Learning Engine-a):
    {
        path: 'playbook',
        loadComponent: () => import('./components/playbook/playbook').then(m => m.Playbook),
        canActivate: [authGuard, learningGuard]
    },
    {
        path: 'backtest',
        loadComponent: () => import('./components/backtest/backtest').then(m => m.Backtest),
        canActivate: [authGuard, learningGuard]
    }
    */
];

