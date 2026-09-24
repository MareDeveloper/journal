import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { throwError } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { AuthService } from '../services/auth.service';

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const authService = inject(AuthService);
  const router = inject(Router);
  const token = authService.getToken();

  const authedReq = token
    ? req.clone({ setHeaders: { Authorization: `Bearer ${token}` } })
    : req;

  return next(authedReq).pipe(
    catchError((error: HttpErrorResponse) => {
      // Auth endpoints must never trigger the refresh/retry loop (it would recurse
      // on /auth-ext/refresh itself). Only a 401 on an authenticated API call
      // counts as "session expired".
      const isAuthCall = req.url.includes('/auth/') || req.url.includes('/auth-ext/');
      if (error.status !== 401 || !token || isAuthCall) {
        return throwError(() => error);
      }

      // Restore the session from the refresh token once, then replay the request.
      return authService.refreshSession().pipe(
        switchMap((restored) => {
          if (!restored) {
            authService.clearSession();
            router.navigate(['/login'], { queryParams: { reason: 'expired' } });
            return throwError(() => error);
          }
          const fresh = authService.getToken();
          return next(req.clone({ setHeaders: { Authorization: `Bearer ${fresh}` } }));
        })
      );
    })
  );
};

