import { Injectable } from '@angular/core';

export interface ToastMessage {
  id: string;
  text: string;
  type: 'success' | 'error' | 'info';
  duration: number;
  createdAt: number;
  /** Where the toast should appear on screen */
  position: 'top-right' | 'bottom-center';
}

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
   * @param options Optional: duration (ms), position ('top-right' | 'bottom-center')
   */
  show(
    text: string,
    type: 'success' | 'error' | 'info' = 'info',
    options?: { duration?: number; position?: 'top-right' | 'bottom-center' }
  ) {
    const id = crypto.randomUUID();
    const toast: ToastMessage = {
      id,
      text,
      type,
      duration: options?.duration ?? 5000,
      position: options?.position ?? 'top-right',
      createdAt: Date.now(),
    };

    this.toasts.push(toast);
    this.notify();

    // Auto-remove after duration
    setTimeout(() => {
      this.remove(id);
    }, toast.duration);
  }

  /** Show a success toast (top-right, 5s default) */
  success(text: string, options?: { duration?: number; position?: 'top-right' | 'bottom-center' }) {
    this.show(text, 'success', options);
  }

  /** Show an error toast (top-right, 5s default) */
  error(text: string, options?: { duration?: number; position?: 'top-right' | 'bottom-center' }) {
    this.show(text, 'error', options);
  }

  /** Show an info toast (top-right, 5s default) */
  info(text: string, options?: { duration?: number; position?: 'top-right' | 'bottom-center' }) {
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
