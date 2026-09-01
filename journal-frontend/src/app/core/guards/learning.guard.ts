import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';

/**
 * Route guard for the Learning Engine pages (Playbook/Anti-Patterns, Backtest).
 * Only allows users the owner has granted Learning Engine access to
 * (via AI Settings → User Permissions → Learning Engine toggle).
 * Must be used AFTER the authGuard (user must be logged in first).
 */
export const learningGuard: CanActivateFn = (route, state) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  // The app owner always has access (they administer the feature).
  if (authService.isOwner() || authService.hasLearningAccess()) {
    return true;
  }

  // No access: redirect to journal
  router.navigate(['/journal']);
  return false;
};

