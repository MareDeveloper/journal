
import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { map } from 'rxjs/operators';
import { AuthService } from '../services/auth.service';

export const authGuard: CanActivateFn = (route, state) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  if (authService.isLoggedIn()) {
    return true;
  }

  // Access token missing/expired but "Remember me" is on — restore the session
  // from the refresh token before deciding to block the navigation.
  if (authService.hasRefreshToken()) {
    return authService.ensureSession().pipe(
      map((restored) => (restored ? true : router.createUrlTree(['/login'])))
    );
  }

  router.navigate(['/login']);
  return false;
};
