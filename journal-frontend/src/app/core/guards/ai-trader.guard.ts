import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';

/**
 * Route guard that only allows users with AI Trader access
 * (or the app owner) to access the AI Trader page.
 * Must be used AFTER the authGuard (user must be logged in first).
 */
export const aiTraderGuard: CanActivateFn = (route, state) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  if (authService.hasAiTraderAccess()) {
    return true;
  }

  // No access: redirect to journal
  router.navigate(['/journal']);
  return false;
};
