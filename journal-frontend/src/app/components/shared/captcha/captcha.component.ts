import { AfterViewInit, Component, EventEmitter, OnDestroy, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { environment } from '../../../../environments/environment';

/**
 * CAPTCHA widget (Cloudflare Turnstile by default, Google reCAPTCHA supported).
 *
 * Renders nothing when captcha is disabled or no site key is configured, so the
 * forms work unchanged in local dev. Emits the token on success and an empty
 * string when it expires / errors, so the parent form can re-validate.
 *
 * Usage:
 *   <app-captcha (tokenChange)="captchaToken = $event"></app-captcha>
 */
@Component({
  selector: 'app-captcha',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="captcha-wrap" *ngIf="enabled">
      <div [id]="containerId"></div>
      <p class="captcha-error" *ngIf="error">{{ error }}</p>
    </div>
  `,
  styles: [`
    .captcha-wrap { margin: 10px 0 4px; }
    .captcha-error { color: #dc2626; font-size: 0.8rem; margin: 6px 0 0; }
  `],
})
export class CaptchaComponent implements AfterViewInit, OnDestroy {
  /** Emits the captcha token ('' when expired / not solved). */
  @Output() tokenChange = new EventEmitter<string>();

  readonly enabled = !!environment.captchaSiteKey;
  readonly containerId = `captcha-${Math.random().toString(36).slice(2)}`;

  error = '';
  /**
   * True once a token has been RECEIVED at least once. Distinguishes "not solved yet"
   * from "never worked at all" (blocked script / CSP), which need different messages.
   */
  private hasEverHadToken = false;
  private widgetId: any = null;
  private scriptLoaded = false;
  private destroyed = false;
  private renderRetries = 0;

  ngAfterViewInit(): void {
    if (!this.enabled) return;
    this.init();
  }

  private async init(): Promise<void> {
    try {
      await this.loadScript();
      // The API object is exposed slightly AFTER the script's load event fires,
      // so never assume it is ready on load — wait for it.
      const api = await this.waitForApi();
      if (this.destroyed) return;
      this.renderWidget(api);
    } catch (e: any) {
      if (this.destroyed) return;
      // The usual causes are the Content-Security-Policy in index.html not
      // allowing challenges.cloudflare.com (script-src / frame-src / connect-src),
      // or an ad-blocker/privacy extension blocking the request.
      this.error =
        'Could not load CAPTCHA. Check that your browser is not blocking ' +
        'challenges.cloudflare.com and that your CSP allows it.';
      this.tokenChange.emit('');
    }
  }

  /** Resolve once window.turnstile / window.grecaptcha exposes render(). */
  private waitForApi(timeoutMs = 10000): Promise<any> {
    const api = () =>
      environment.captchaProvider === 'recaptcha'
        ? (window as any).grecaptcha
        : (window as any).turnstile;

    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (this.destroyed) return reject(new Error('destroyed'));
        const w = api();
        if (w && typeof w.render === 'function') return resolve(w);
        if (Date.now() - started > timeoutMs) {
          return reject(new Error('timed out waiting for the CAPTCHA API'));
        }
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    try {
      const w: any = window as any;
      if (this.widgetId !== null) {
        if (environment.captchaProvider === 'recaptcha') w.grecaptcha?.reset?.(this.widgetId);
        else w.turnstile?.remove?.(this.widgetId);
      }
    } catch {
      /* best-effort */
    }
  }

  /** Reset the widget (e.g. after a failed submit). */
  /**
   * Why no token is available yet, in user terms.
   *
   * The login form used to say "The security check expired" for every missing token —
   * which is wrong when the challenge never loaded at all (blocked script, offline,
   * strict CSP). On a phone that message sends people looking for a widget they cannot
   * see, when the real problem is that nothing was ever rendered.
   *
   * Returns '' when a token exists (nothing to report).
   */
  get unavailableReason(): string {
    if (!this.enabled) return '';
    if (this.error) return this.error;
    if (this.hasEverHadToken) return 'The security check expired. Please try again.';
    return 'The security check could not load. Check your connection (or an ad-blocker) and reload the page.';
  }

  reset(): void {
    try {
      const w: any = window as any;
      if (this.widgetId === null) return;
      if (environment.captchaProvider === 'recaptcha') w.grecaptcha?.reset?.(this.widgetId);
      else w.turnstile?.reset?.(this.widgetId);
      this.tokenChange.emit('');
    } catch {
      /* best-effort */
    }
  }

  private loadScript(): Promise<void> {
    if (this.scriptLoaded) return Promise.resolve();
    const src = environment.captchaProvider === 'recaptcha'
      ? 'https://www.google.com/recaptcha/api.js?render=explicit'
      : 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

    return new Promise<void>((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) { this.scriptLoaded = true; resolve(); return; }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.defer = true;
      s.onload = () => { this.scriptLoaded = true; resolve(); };
      s.onerror = () => reject(new Error('captcha script failed'));
      document.head.appendChild(s);
    });
  }

  private renderWidget(api: any): void {
    const el = document.getElementById(this.containerId);
    if (!el) {
      // The host element can be missing on the very first tick (e.g. when the
      // widget sits behind an *ngIf). Retry shortly instead of giving up.
      this.renderRetries++;
      if (this.renderRetries <= 5) {
        setTimeout(() => {
          if (!this.destroyed) this.renderWidget(api);
        }, 100);
        return;
      }
      this.error = 'CAPTCHA container not found in the DOM.';
      this.tokenChange.emit('');
      return;
    }

    try {
      this.widgetId = api.render(el, {
        sitekey: environment.captchaSiteKey,
        theme: 'auto',
        callback: (token: string) => {
          this.error = '';
          this.hasEverHadToken = true;
          this.tokenChange.emit(token);
        },
        'expired-callback': () => this.tokenChange.emit(''),
        'timeout-callback': () => this.tokenChange.emit(''),
        'error-callback': (code?: string) => {
          // The most common cause is a Content-Security-Policy that does not
          // allow frame-src/script-src for the CAPTCHA provider — Turnstile
          // renders in an iframe, so a missing frame-src blocks it outright.
          // Surfacing the provider code makes the real cause obvious (browser
          // console shows the CSP violation).
          this.error = code
            ? `CAPTCHA error (${code}). Please retry.`
            : 'CAPTCHA error — please retry.';
          this.tokenChange.emit('');
        },
      });
    } catch (e: any) {
      this.error = `CAPTCHA failed to render: ${e?.message || 'unknown error'}`;
      this.tokenChange.emit('');
    }
  }
}
