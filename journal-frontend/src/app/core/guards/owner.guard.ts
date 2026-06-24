import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';

/**
 * Route guard that only allows the app owner (JOURNAL_USER_EMAIL)
 * to access the protected route.
 * Must be used AFTER the authGuard (user must be logged in first).
 */
export const ownerGuard: CanActivateFn = (route, state) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  if (authService.isOwner()) {
    return true;
  }

  // Non-owner: redirect to home
  router.navigate(['/']);
  return false;
};
