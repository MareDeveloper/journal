import { ApplicationConfig, ErrorHandler } from '@angular/core';
import { provideRouter, withNavigationErrorHandler } from '@angular/router';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { routes } from './app.routes';
import { authInterceptor } from './core/interceptors/auth.interceptor';
import { provideAnimations } from '@angular/platform-browser/animations';

/**
 * Trigger a single hard reload when a lazily-loaded route chunk fails to load.
 *
 * The production host serves an HTTP 200 HTML "One moment, please..." waiting
 * page (instead of the .js file) when the SPA's asset burst trips its anti-DDoS
 * layer. The browser rejects that as a module ("Failed to load module script"),
 * so `loadComponent` for a route like `settings` rejects and the Configurations
 * page never opens. Reloading once re-requests the assets, which the host then
 * serves for real. The sessionStorage guard prevents a reload loop on a genuine
 * failure.
 */
function reloadOnceForChunkError(): void {
  const RELOAD_GUARD = 'app_chunk_reload_attempted';
  if (sessionStorage.getItem(RELOAD_GUARD) === '1') {
    console.error(
      '[Router] Route chunk still failed after a reload — not retrying. ' +
      'The host is likely serving the anti-burst "One moment, please..." page for .js requests.'
    );
    return;
  }
  sessionStorage.setItem(RELOAD_GUARD, '1');
  window.location.reload();
}

export const appConfig: ApplicationConfig = {
  providers: [
    provideAnimations(),
    provideRouter(
      routes,
      withNavigationErrorHandler((event) => {
        // A failed lazy chunk surfaces here as a navigation error.
        reloadOnceForChunkError();
      })
    ),
    provideHttpClient(
      withInterceptors([authInterceptor])
    ),
    {
      // Catch chunk-load failures that are thrown as uncaught errors (rather than
      // navigation errors) — e.g. when the import rejects during initial routing.
      provide: ErrorHandler,
      useValue: {
        handleError: (error: any) => {
          const message = error?.message || error?.toString?.() || '';
          if (/Failed to fetch dynamically imported module|Loading chunk [\w-]+ failed|Importing a module script failed|MIME type of ["']?text\/html/i.test(message)) {
            reloadOnceForChunkError();
            return;
          }
          console.error(error);
        },
      },
    },
  ]
};

