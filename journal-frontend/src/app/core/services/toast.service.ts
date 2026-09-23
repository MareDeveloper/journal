import { Injectable } from '@angular/core';

export interface ToastMessage {
  id: string;
  text: string;
  type: 'success' | 'error' | 'info';
  duration: number;
  createdAt: number;
  /**
   * Gde se toast prikazuje.
   *  - 'auto' (default) → prati poziciju korisnika: ako je skrolovao na vrh stranice
   *    toast ide na DNO EKRANA (fixed), a ako je pri dnu ide na vrh ekrana — tako je
   *    uvek vidljiv bez skrolovanja.
   *  - 'top-right' | 'bottom-center' → fiksne pozicije (za eksplicitne slučajeve).
   */
  position: 'auto' | 'top-right' | 'bottom-center';
  /** Opcioni naslov (npr. "Saved" / "Failed"), prikazuje se iznad teksta. */
  title?: string;
}

/** Trajanje: uspesi kratko, greške malo duže da se stignu pročitati. */
const DEFAULT_SUCCESS_DURATION = 2500;
const DEFAULT_ERROR_DURATION = 5000;
const DEFAULT_INFO_DURATION = 3500;

@Injectable({
  providedIn: 'root',
})
export class ToastService {
  private toasts: ToastMessage[] = [];
  private listeners: Array<(toasts: ToastMessage[]) => void> = [];

  /** Get current toasts */
  getToasts(): ToastMessage[] {
    return this.toasts;
  }

  /** Subscribe to toast changes */
  subscribe(callback: (toasts: ToastMessage[]) => void) {
    this.listeners.push(callback);
    return () => {
      this.listeners = this.listeners.filter(l => l !== callback);
    };
  }

  private notify() {
    for (const cb of this.listeners) {
      cb([...this.toasts]);
    }
  }

  /**
   * Show a toast notification.
   * @param text Message text
   * @param type 'success' | 'error' | 'info'
   * @param options Optional: duration (ms), position, title
   */
  show(
    text: string,
    type: 'success' | 'error' | 'info' = 'info',
    options?: { duration?: number; position?: ToastMessage['position']; title?: string }
  ) {
    const id = crypto.randomUUID();
    const defaultDuration = type === 'error'
      ? DEFAULT_ERROR_DURATION
      : type === 'success'
        ? DEFAULT_SUCCESS_DURATION
        : DEFAULT_INFO_DURATION;

    const toast: ToastMessage = {
      id,
      text,
      type,
      duration: options?.duration ?? defaultDuration,
      position: options?.position ?? 'auto',
      title: options?.title,
      createdAt: Date.now(),
    };

    this.toasts.push(toast);
    this.notify();

    // Auto-remove after duration
    setTimeout(() => {
      this.remove(id);
    }, toast.duration);
  }

  /** Show a success toast (auto position, ~2.5s) */
  success(text: string, options?: { duration?: number; position?: ToastMessage['position']; title?: string }) {
    this.show(text, 'success', options);
  }

  /** Show an error toast (auto position, ~5s, red) */
  error(text: string, options?: { duration?: number; position?: ToastMessage['position']; title?: string }) {
    this.show(text, 'error', options);
  }

  /** Show an info toast (auto position, ~3.5s) */
  info(text: string, options?: { duration?: number; position?: ToastMessage['position']; title?: string }) {
    this.show(text, 'info', options);
  }

  /** Remove a toast by ID */
  remove(id: string) {
    this.toasts = this.toasts.filter(t => t.id !== id);
    this.notify();
  }

  /** Clear all toasts */
  clear() {
    this.toasts = [];
    this.notify();
  }
}
