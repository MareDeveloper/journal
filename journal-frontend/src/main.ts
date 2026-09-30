import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

/**
 * Recover from a failed lazy chunk load.
 *
 * The production host (LiteSpeed behind Cloudflare/OpenResty) has an anti-burst
 * layer that, when the SPA fires its ~10–15 asset requests at once on a cold
 * load / refresh, answers some of them with an HTTP 200 HTML "One moment,
 * please..." waiting page instead of the .js file. The browser then refuses to
 * execute it ("Failed to load module script ... MIME type of text/html"), so the
 * lazily-loaded route chunk (e.g. `settings`) never arrives and the page — the
 * Configurations/Settings page in particular — cannot open.
 *
 * The waiting page itself reloads after ~5s, at which point the host serves the
 * real files. So the recovery is simply: on a chunk-load failure, hard-reload
 * ONCE. A sessionStorage guard prevents a reload loop if the failure is genuine
 * (e.g. the chunk truly is missing after a bad deploy).
 */
const RELOAD_GUARD = 'app_chunk_reload_attempted';
const CHUNK_ERROR_RE = /Failed to fetch dynamically imported module|Loading chunk [\w-]+ failed|Importing a module script failed|error loading dynamically imported module|MIME type of ["']?text\/html/i;

function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const message =
    (error as any)?.message ||
    (error as any)?.toString?.() ||
    '';
  return CHUNK_ERROR_RE.test(message);
}

function recoverFromChunkError(error: unknown): void {
  if (!isChunkLoadError(error)) return;

  // Only auto-reload once per tab session, so a real failure can't loop forever.
  if (sessionStorage.getItem(RELOAD_GUARD) === '1') {
    console.error(
      '[Bootstrap] Chunk failed to load after a reload — not retrying. ' +
      'The host may be serving the anti-burst "One moment, please..." page for .js requests.',
      error
    );
    return;
  }

  sessionStorage.setItem(RELOAD_GUARD, '1');
  console.warn('[Bootstrap] Chunk failed to load — reloading once to fetch the real asset.', error);
  window.location.reload();
}

// Clear the guard on a successful boot so a LATER deploy/refresh can recover again.
window.addEventListener('load', () => {
  sessionStorage.removeItem(RELOAD_GUARD);
});

bootstrapApplication(App, appConfig).catch((error) => {
  recoverFromChunkError(error);
  console.error('[Bootstrap] Application failed to start:', error);
});

